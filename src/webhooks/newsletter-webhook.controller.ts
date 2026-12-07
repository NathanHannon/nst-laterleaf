import {
    BadRequestException,
    Body,
    Controller,
    ForbiddenException,
    Get,
    Headers,
    HttpCode,
    HttpException,
    HttpStatus,
    Logger,
    NotFoundException,
    Post,
    Query,
    ServiceUnavailableException,
    UnauthorizedException,
    UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Like, MoreThan, Repository } from 'typeorm';
import { timingSafeEqual } from 'crypto';
import { ClerkAuthGuard } from '../auth/guards/clerk-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { ClerkUserProfile } from '../auth/interfaces/clerk-user-profile.interface';
import { UsersService } from '../users/users.service';
import { UserArticle } from '../articles/entities/user-article.entity';
import { ContentExtractionService } from '../content-extraction/content-extraction.service';
import {
    buildNewsletterAddress,
    extractUserIdFromNewsletterRecipient,
    stripHtmlToPlainText,
} from './newsletter-inbox.utils';

const FREE_WEEKLY_NEWSLETTER_LIMIT = 10;
const DEFAULT_PRO_DAILY_NEWSLETTER_CAP = 100;

interface InboundNewsletterPayload {
    to?: string;
    from?: string;
    subject?: string;
    html?: string;
    text?: string;
    To?: string;
    OriginalRecipient?: string;
    From?: string;
    Subject?: string;
    HtmlBody?: string;
    TextBody?: string;
}

@Controller('webhooks/newsletter')
export class NewsletterWebhookController {
    private readonly logger = new Logger(NewsletterWebhookController.name);

    constructor(
        private readonly usersService: UsersService,
        private readonly contentExtractionService: ContentExtractionService,
        @InjectRepository(UserArticle)
        private readonly userArticlesRepository: Repository<UserArticle>,
    ) {}

    private isEnabled(): boolean {
        return process.env.NEWSLETTER_INBOX_ENABLED === 'true';
    }

    private getSigningSecret(): string {
        return (
            process.env.NEWSLETTER_WEBHOOK_SECRET ||
            process.env.PODCAST_FEED_SECRET ||
            process.env.CLERK_WEBHOOK_SECRET ||
            'laterleaf-dev-newsletter-secret'
        );
    }

    private getInboundDomain(): string {
        return process.env.NEWSLETTER_INBOUND_DOMAIN || 'in.laterleaf.com';
    }

    private verifyWebhookSecret(received: string | undefined): boolean {
        const expected = process.env.NEWSLETTER_WEBHOOK_SECRET;
        if (!expected || !received) return false;
        const a = Buffer.from(received);
        const b = Buffer.from(expected);
        return a.length === b.length && timingSafeEqual(a, b);
    }

    private isProOrAdmin(clerkId: string, isPro: boolean, role?: unknown): boolean {
        if (isPro || role === 'admin') return true;
        const adminClerkIds = (process.env.ADMIN_CLERK_IDS || '')
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean);
        return adminClerkIds.includes(clerkId);
    }

    private async countWeeklyNewsletters(userId: string): Promise<number> {
        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        return this.userArticlesRepository.count({
            where: {
                userId,
                originalUrl: Like('newsletter:%'),
                createdAt: MoreThan(sevenDaysAgo),
            },
        });
    }

    private async countDailyNewsletters(userId: string): Promise<number> {
        const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        return this.userArticlesRepository.count({
            where: {
                userId,
                originalUrl: Like('newsletter:%'),
                createdAt: MoreThan(oneDayAgo),
            },
        });
    }

    private getProDailyCap(): number {
        const parsed = Number(process.env.NEWSLETTER_PRO_DAILY_LIMIT);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_PRO_DAILY_NEWSLETTER_CAP;
    }

    @Get('address')
    @UseGuards(ClerkAuthGuard)
    async getMyNewsletterAddress(
        @CurrentUser() currentUser: ClerkUserProfile,
    ): Promise<{
        address: string;
        weeklyUsed: number;
        weeklyLimit: number | null;
        isPro: boolean;
    }> {
        if (!this.isEnabled()) {
            throw new ServiceUnavailableException('Newsletter inbox is currently disabled.');
        }

        const user = await this.usersService.findByClerkId(currentUser.clerkId);
        if (!user) {
            throw new NotFoundException('User not found.');
        }

        const address = buildNewsletterAddress(user.id, this.getInboundDomain(), this.getSigningSecret());
        const weeklyUsed = await this.countWeeklyNewsletters(user.id);
        const hasPro = this.isProOrAdmin(
            user.clerkId,
            Boolean(user.isPro),
            currentUser.publicMetadata?.role,
        );

        return {
            address,
            weeklyUsed,
            weeklyLimit: hasPro ? null : FREE_WEEKLY_NEWSLETTER_LIMIT,
            isPro: hasPro,
        };
    }

    @Post('inbound')
    @HttpCode(HttpStatus.OK)
    async handleInboundNewsletter(
        @Headers('x-newsletter-secret') secretHeader: string | undefined,
        @Query('secret') secretQuery: string | undefined,
        @Body() body: InboundNewsletterPayload,
    ): Promise<{ success: boolean; id: string; title: string }> {
        if (!this.isEnabled()) {
            throw new ServiceUnavailableException('Newsletter inbox is currently disabled.');
        }

        if (!this.verifyWebhookSecret(secretHeader || secretQuery)) {
            this.logger.warn('Rejected unauthorized inbound newsletter webhook.');
            throw new UnauthorizedException('Invalid newsletter webhook secret.');
        }

        const recipient = body?.to || body?.OriginalRecipient || body?.To;
        if (!recipient) {
            throw new BadRequestException('Missing recipient "to" address.');
        }

        const userId = extractUserIdFromNewsletterRecipient(recipient, this.getSigningSecret());
        if (!userId) {
            throw new NotFoundException('Unknown newsletter inbox address.');
        }

        const user = await this.usersService.findById(userId);
        if (!user) {
            throw new NotFoundException('User not found.');
        }

        const hasPro = this.isProOrAdmin(user.clerkId, Boolean(user.isPro));
        if (!hasPro) {
            const weeklyUsed = await this.countWeeklyNewsletters(user.id);
            if (weeklyUsed >= FREE_WEEKLY_NEWSLETTER_LIMIT) {
                throw new ForbiddenException(
                    `Weekly free newsletter limit (${FREE_WEEKLY_NEWSLETTER_LIMIT}/week) reached. Upgrade to LaterLeaf Pro for unlimited newsletters.`,
                );
            }
        } else {
            const dailyCap = this.getProDailyCap();
            const dailyUsed = await this.countDailyNewsletters(user.id);
            if (dailyUsed >= dailyCap) {
                this.logger.warn(
                    `Pro fair-use daily newsletter cap (${dailyCap}/day) reached for user ${user.id}`,
                );
                throw new HttpException(
                    `Daily fair-use newsletter limit (${dailyCap}/day) reached. Please try again tomorrow.`,
                    HttpStatus.TOO_MANY_REQUESTS,
                );
            }
        }

        const rawHtml = body.html || body.HtmlBody || '';
        const rawText = body.text || body.TextBody || '';
        const cleanedHtml = rawHtml
            ? this.contentExtractionService.processFeedHtml(rawHtml).cleanHtml
            : '';
        const plainContent =
            rawText.trim() ||
            (cleanedHtml ? stripHtmlToPlainText(cleanedHtml) : '');

        if (!plainContent) {
            throw new BadRequestException('Email contained no readable text or HTML content.');
        }

        const rawSubject = body.subject || body.Subject;
        const rawFrom = body.from || body.From;
        const title = (rawSubject?.trim() || `Newsletter from ${rawFrom || 'Inbox'}`).slice(0, 120);
        const senderTag = (rawFrom || 'unknown').replace(/\s+/g, ' ').trim().slice(0, 180);

        const saved = await this.userArticlesRepository.save(
            this.userArticlesRepository.create({
                userId: user.id,
                pastedTitle: title,
                pastedContent: plainContent,
                originalUrl: `newsletter:${senderTag}`,
                sourceType: 'newsletter',
                hasContent: true,
                status: 'unread',
                isBookmarked: false,
                isLiked: false,
                isArchived: false,
                createdAt: new Date(),
                updatedAt: new Date(),
            }),
        );

        this.logger.log(`Saved inbound newsletter "${title}" for user ${user.id}`);
        return { success: true, id: saved.id, title };
    }
}
