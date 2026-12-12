import { BadRequestException, Controller, HttpCode, HttpStatus, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Webhook } from 'svix';
import { UsersService } from '../users/users.service';
import { CollectionsService } from '../collections/collections.service';
import { ArticleCollectionsService } from '../collections/article-collections.service';
import { UserArticlesService } from '../articles/user-articles.service';
import { UserArticleTagsService } from '../tags/user-article-tags.service';

/**
 * Clerk user-lifecycle webhooks (`POST /api/v1/webhooks/clerk`).
 * Not gated by ClerkAuthGuard — Clerk webhook requests carry svix-* signature
 * headers verified against `req.rawBody`.
 *
 * Subscription billing is managed exclusively via RevenueCat Webhooks
 * (`POST /api/v1/webhooks/revenuecat`), so Clerk billing events are ignored here
 * to keep a single source of truth for `users.is_pro`.
 */
@Controller('webhooks')
export class ClerkWebhookController {
    private readonly webhook: Webhook;

    constructor(
        private readonly usersService: UsersService,
        private readonly collectionsService: CollectionsService,
        private readonly articleCollectionsService: ArticleCollectionsService,
        private readonly userArticlesService: UserArticlesService,
        private readonly userArticleTagsService: UserArticleTagsService,
    ) {
        const webhookSecret = process.env.CLERK_WEBHOOK_SECRET ?? '';
        if (!webhookSecret) {
            throw new Error('CLERK_WEBHOOK_SECRET is not set in environment variables.');
        }
        this.webhook = new Webhook(webhookSecret);
    }

    private async handleUserCreated(clerkUser: { id: string }): Promise<void> {
        const existingUser = await this.usersService.findByClerkId(clerkUser.id);

        if (existingUser) {
            console.log(`Duplicate user.created event for Clerk ID: ${clerkUser.id}. Skipping.`);
            return;
        }

        console.log('--> CREATING USER with mapped object:', { clerkId: clerkUser.id });
        const newUser = await this.usersService.create({ clerkId: clerkUser.id, isPro: false });
        console.log(`User created in local DB with Clerk ID: ${clerkUser.id}`);

        if (newUser?.id) {
            await this.collectionsService.create({
                name: 'Archive',
                description: 'A collection for your archived articles.',
                userId: newUser.id,
            });
        }
    }

    private async handleUserDeleted(deletedUser: { id: string; deleted?: boolean }): Promise<void> {
        if (!deletedUser.deleted) return;

        const user = await this.usersService.findByClerkId(deletedUser.id);
        if (!user?.id) {
            console.log(`User not found for deletion with Clerk ID: ${deletedUser.id}`);
            return;
        }

        console.log(`Starting data cleanup for user ${user.id} (Clerk: ${deletedUser.id})`);

        // 1. Clean up UserArticles and their Tags.
        const userArticles = await this.userArticlesService.findAllForUser(user.id);
        const userArticleIds = userArticles.map((ua) => ua.id).filter(Boolean);

        if (userArticleIds.length > 0) {
            await this.userArticleTagsService.deleteByUserArticleIds(userArticleIds);
            await this.userArticlesService.deleteAllForUser(user.id);
            console.log(`Deleted ${userArticles.length} user articles.`);
        }

        // 2. Clean up Collections and their Article links.
        const collections = await this.collectionsService.find({ where: { userId: user.id } });
        const collectionIds = collections.map((c) => c.id).filter(Boolean);

        if (collectionIds.length > 0) {
            await this.articleCollectionsService.deleteByCollectionIds(collectionIds);
            await this.collectionsService.deleteAllForUser(user.id);
            console.log(`Deleted ${collections.length} collections.`);
        }

        // 3. Delete the User.
        await this.usersService.deleteById(user.id);
        console.log(`User deleted from local DB with Clerk ID: ${deletedUser.id}`);
    }

    @Post('clerk')
    @HttpCode(HttpStatus.OK)
    async handleClerkWebhooks(@Req() req: RawBodyRequest<Request>): Promise<string> {
        const rawBody = req.rawBody;
        if (!rawBody) {
            throw new BadRequestException('Missing raw request body.');
        }

        const svixId = req.headers['svix-id'] as string;
        const svixTimestamp = req.headers['svix-timestamp'] as string;
        const svixSignature = req.headers['svix-signature'] as string;

        if (!svixId || !svixTimestamp || !svixSignature) {
            throw new BadRequestException('Missing Svix headers');
        }

        try {
            const verifiedPayload = this.webhook.verify(rawBody.toString('utf-8'), {
                'svix-id': svixId,
                'svix-timestamp': svixTimestamp,
                'svix-signature': svixSignature,
            }) as { type: string; data: any };

            const eventType = verifiedPayload.type;
            console.log(`Received and verified Clerk event: ${eventType}`);

            switch (eventType) {
                case 'user.created':
                    await this.handleUserCreated(verifiedPayload.data);
                    break;

                case 'user.updated':
                    console.log(`User updated event received for Clerk ID: ${verifiedPayload.data.id}`);
                    break;

                case 'user.deleted':
                    await this.handleUserDeleted(verifiedPayload.data);
                    break;

                default:
                    console.log(`Ignoring Clerk event type (billing is handled by RevenueCat): ${eventType}`);
                    break;
            }

            return 'Webhook processed successfully.';
        } catch (err) {
            const error = err as Error;
            console.error('Error verifying webhook:', error.message);
            throw new UnauthorizedException(`Webhook verification failed: ${error.message}`);
        }
    }
}
