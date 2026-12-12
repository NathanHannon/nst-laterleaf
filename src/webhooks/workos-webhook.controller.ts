import {
    BadRequestException,
    Controller,
    HttpCode,
    HttpStatus,
    Logger,
    Optional,
    Post,
    Req,
    ServiceUnavailableException,
    UnauthorizedException,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { WorkOS } from '@workos-inc/node';
import { UsersService } from '../users/users.service';
import { CollectionsService } from '../collections/collections.service';
import { ArticleCollectionsService } from '../collections/article-collections.service';
import { UserArticlesService } from '../articles/user-articles.service';
import { UserArticleTagsService } from '../tags/user-article-tags.service';
import { ExtensionAuthService } from '../auth/extension-auth.service';

/**
 * WorkOS AuthKit user-lifecycle webhooks (`POST /api/v1/webhooks/workos`).
 * Not gated by AppAuthGuard — WorkOS webhook requests carry a
 * `WorkOS-Signature` HMAC header verified against `req.rawBody`.
 */
@Controller('webhooks')
export class WorkosWebhookController {
    private readonly logger = new Logger(WorkosWebhookController.name);
    private readonly workos: WorkOS;
    private readonly webhookSecret: string;

    constructor(
        private readonly usersService: UsersService,
        private readonly collectionsService: CollectionsService,
        private readonly articleCollectionsService: ArticleCollectionsService,
        private readonly userArticlesService: UserArticlesService,
        private readonly userArticleTagsService: UserArticleTagsService,
        @Optional()
        private readonly extensionAuthService?: ExtensionAuthService,
    ) {
        this.webhookSecret = process.env.WORKOS_WEBHOOK_SECRET ?? '';
        const apiKey = process.env.WORKOS_API_KEY?.trim();
        const clientId = process.env.WORKOS_CLIENT_ID?.trim();
        this.workos = apiKey
            ? new WorkOS(apiKey)
            : new WorkOS({ clientId: clientId || 'client_webhook_only' });

        if (!this.webhookSecret) {
            this.logger.warn(
                'WORKOS_WEBHOOK_SECRET is not set; WorkOS webhook endpoint will reject requests until configured.',
            );
        }
    }

    private async handleUserCreated(workosUser: { id: string }): Promise<void> {
        const existingUser = await this.usersService.findByAuthId(workosUser.id);

        if (existingUser) {
            this.logger.log(`Duplicate user.created event for Auth ID: ${workosUser.id}. Skipping.`);
            return;
        }

        const newUser = await this.usersService.create({ authId: workosUser.id, isPro: false });
        this.logger.log(`User created in local DB with Auth ID: ${workosUser.id}`);

        if (newUser?.id) {
            await this.collectionsService.create({
                name: 'Archive',
                description: 'A collection for your archived articles.',
                userId: newUser.id,
            });
        }
    }

    private async handleUserDeleted(deletedUser: { id: string }): Promise<void> {
        const user = await this.usersService.findByAuthId(deletedUser.id);
        if (!user?.id) {
            this.logger.log(`User not found for deletion with Auth ID: ${deletedUser.id}`);
            return;
        }

        this.logger.log(`Starting data cleanup for user ${user.id} (Auth ID: ${deletedUser.id})`);

        // 1. Clean up UserArticles and their Tags.
        const userArticles = await this.userArticlesService.findAllForUser(user.id);
        const userArticleIds = userArticles.map((ua) => ua.id).filter(Boolean);

        if (userArticleIds.length > 0) {
            await this.userArticleTagsService.deleteByUserArticleIds(userArticleIds);
            await this.userArticlesService.deleteAllForUser(user.id);
            this.logger.log(`Deleted ${userArticles.length} user articles.`);
        }

        // 2. Clean up Collections and their Article links.
        const collections = await this.collectionsService.find({ where: { userId: user.id } });
        const collectionIds = collections.map((c) => c.id).filter(Boolean);

        if (collectionIds.length > 0) {
            await this.articleCollectionsService.deleteByCollectionIds(collectionIds);
            await this.collectionsService.deleteAllForUser(user.id);
            this.logger.log(`Deleted ${collections.length} collections.`);
        }

        // 3. Clean up browser extension tokens.
        if (this.extensionAuthService) {
            await this.extensionAuthService.deleteAllForUser(user.id);
        }

        // 4. Delete the User.
        await this.usersService.deleteById(user.id);
        this.logger.log(`User deleted from local DB with Auth ID: ${deletedUser.id}`);
    }

    @Post('workos')
    @HttpCode(HttpStatus.OK)
    async handleWorkosWebhooks(@Req() req: RawBodyRequest<Request>): Promise<string> {
        if (!this.webhookSecret) {
            throw new ServiceUnavailableException('WorkOS webhook secret is not configured.');
        }

        const rawBody = req.rawBody;
        if (!rawBody) {
            throw new BadRequestException('Missing raw request body.');
        }

        const sigHeader = req.headers['workos-signature'] as string | undefined;
        if (!sigHeader) {
            throw new BadRequestException('Missing WorkOS-Signature header.');
        }

        let event: { event: string; data: unknown };
        try {
            event = (await this.workos.webhooks.constructEvent({
                payload: rawBody,
                sigHeader,
                secret: this.webhookSecret,
            })) as { event: string; data: unknown };
        } catch (err) {
            const error = err as Error;
            this.logger.error(`Error verifying WorkOS webhook: ${error.message}`);
            throw new UnauthorizedException(`Webhook verification failed: ${error.message}`);
        }

        this.logger.log(`Received and verified WorkOS event: ${event.event}`);

        switch (event.event) {
            case 'user.created':
                await this.handleUserCreated(event.data as { id: string });
                break;

            case 'user.updated':
                this.logger.log(
                    `User updated event received for Auth ID: ${(event.data as { id?: string })?.id ?? 'unknown'}`,
                );
                break;

            case 'user.deleted':
                await this.handleUserDeleted(event.data as { id: string });
                break;

            default:
                this.logger.log(`Unhandled WorkOS event type: ${event.event}`);
                break;
        }

        return 'Webhook processed successfully.';
    }
}
