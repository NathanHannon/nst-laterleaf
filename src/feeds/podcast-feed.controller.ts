import {
    BadRequestException,
    Controller,
    ForbiddenException,
    Get,
    Header,
    NotFoundException,
    Param,
    Post,
    Req,
    UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import type { Request } from 'express';
import { AppAuthGuard } from '../auth/guards/auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthUserProfile } from '../auth/interfaces/auth-user-profile.interface';
import { hasProOrAdminAccess, isAdminUserId } from '../auth/auth.utils';
import { UsersService } from '../users/users.service';
import { assertAiEnabled } from '../users/ai-access.util';
import { UserArticle } from '../articles/entities/user-article.entity';
import { Article } from '../articles/entities/article.entity';
import { GenerationService } from '../genai/generation.service';
import { GenAiService } from '../genai/gen-ai.service';
import { StorageService } from '../storage/storage.service';
import {
    buildPodcastRssXml,
    PodcastEpisodeItem,
    signPodcastToken,
    verifyPodcastToken,
} from './podcast-feed.utils';

@Controller('podcasts')
export class PodcastFeedController {
    constructor(
        private readonly usersService: UsersService,
        @InjectRepository(UserArticle)
        private readonly userArticlesRepository: Repository<UserArticle>,
        @InjectRepository(Article)
        private readonly articlesRepository: Repository<Article>,
        private readonly generationService: GenerationService,
        private readonly genAiService: GenAiService,
        private readonly storageService: StorageService,
    ) {}

    private getSigningSecret(): string {
        return (
            process.env.PODCAST_FEED_SECRET ||
            process.env.WORKOS_WEBHOOK_SECRET ||
            process.env.DATABASE_PASSWORD ||
            'laterleaf-dev-podcast-secret'
        );
    }

    private hasProEntitlement(user: { isPro?: boolean; authId?: string }, profile?: AuthUserProfile): boolean {
        return hasProOrAdminAccess(user.isPro, profile) || isAdminUserId(user.authId);
    }

    private resolveBaseUrl(req: Request): string {
        const configured = process.env.PUBLIC_API_URL?.replace(/\/+$/, '');
        if (configured) return configured;
        const proto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim() || req.protocol || 'https';
        const host = (req.headers['x-forwarded-host'] as string)?.split(',')[0]?.trim() || req.get('host') || 'localhost:3000';
        return `${proto}://${host}`;
    }

    /**
     * Authenticated endpoint for Pro users to retrieve their private Podcast RSS URL
     * and current episode count.
     */
    @Get('me/feed')
    @UseGuards(AppAuthGuard)
    async getMyPodcastFeed(
        @CurrentUser() currentUser: AuthUserProfile,
        @Req() req: Request,
    ): Promise<{ feedUrl: string; episodeCount: number }> {
        const user = await this.usersService.findByAuthId(currentUser.authId);
        if (!user) {
            throw new NotFoundException('User not found.');
        }
        if (!this.hasProEntitlement(user, currentUser)) {
            throw new ForbiddenException('Private Podcast RSS Feed is a LaterLeaf Pro feature.');
        }

        const token = signPodcastToken(user.id, this.getSigningSecret());
        const baseUrl = this.resolveBaseUrl(req);
        const feedUrl = `${baseUrl}/api/v1/podcasts/${token}.xml`;

        const episodeCount = await this.userArticlesRepository.count({
            where: {
                userId: user.id,
                audioLocation: Not(IsNull()),
            },
        });

        return { feedUrl, episodeCount };
    }

    /**
     * Pro feature: Generates a personal "Morning Briefing" audio episode stitching
     * together the user's 3-5 newest unread articles and publishes it into both
     * their library and their Private Podcast RSS Feed.
     */
    @Post('me/briefing')
    @UseGuards(AppAuthGuard)
    async generateMorningBriefing(
        @CurrentUser() currentUser: AuthUserProfile,
    ): Promise<{
        id: string;
        title: string;
        audioUrl: string;
        script: string;
        articleCount: number;
    }> {
        const user = await this.usersService.findByAuthId(currentUser.authId);
        if (!user) {
            throw new NotFoundException('User not found.');
        }
        assertAiEnabled(user);
        if (!this.hasProEntitlement(user, currentUser)) {
            throw new ForbiddenException('Personal Morning Briefing is a LaterLeaf Pro feature.');
        }

        const recentUnread = await this.userArticlesRepository.find({
            where: {
                userId: user.id,
                isArchived: false,
                articleId: Not(IsNull()),
            },
            order: { createdAt: 'DESC' },
            take: 10,
        });

        const articleIds = recentUnread
            .map((ua) => ua.articleId)
            .filter((id): id is string => Boolean(id));
        const articles = articleIds.length
            ? await this.articlesRepository.find({ where: { id: In(articleIds) } })
            : [];
        const articleMap = new Map(articles.map((a) => [a.id, a]));

        const selected = recentUnread
            .map((ua) => ({ ua, article: ua.articleId ? articleMap.get(ua.articleId) : undefined }))
            .filter(({ ua, article }) => Boolean(article && (ua.summary || article.excerpt || article.content)))
            .slice(0, 5);

        if (selected.length === 0) {
            throw new BadRequestException('Save at least 1 readable article to generate your Morning Briefing.');
        }

        const storiesContext = selected
            .map(({ ua, article }, idx) => {
                const body = (ua.summary || article?.excerpt || article?.content || '')
                    .replace(/\s+/g, ' ')
                    .trim()
                    .slice(0, 1400);
                return `Story ${idx + 1}: ${article?.title}\nSource: ${article?.siteName || article?.url || 'LaterLeaf'}\nDetails: ${body}`;
            })
            .join('\n\n');

        const dateLabel = new Date().toLocaleDateString('en-US', {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
        });

        const scriptResult = await this.generationService.generateText({
            model: 'pro',
            systemInstruction:
                'You are the calm, engaging host of LaterLeaf Morning Briefing. Write a natural spoken-word audio script (350-550 words) covering the user\'s saved stories with smooth transitions. Do not use Markdown, bullet points, or stage directions—write pure spoken prose ready for text-to-speech.',
            prompt: `Date: ${dateLabel}\nStories (${selected.length}):\n\n${storiesContext}\n\nWrite today's LaterLeaf Morning Briefing script.`,
        });

        const script = scriptResult.text.trim();
        const speech = await this.genAiService.generateSpeech(script, true, {
            voice: 'Puck',
            speed: 1.0,
            format: 'm4a',
        });

        const briefingKeyId = `briefing-${randomUUID().slice(0, 8)}`;
        const mimeType = speech.format === 'wav' ? 'audio/wav' : 'audio/mp4';
        const audioUrl = await this.storageService.uploadAudio(
            briefingKeyId,
            speech.audioBuffer,
            user.id,
            'podcast',
            { format: speech.format, mimeType },
        );

        const title = `Morning Briefing — ${dateLabel}`;
        const savedBriefing = await this.userArticlesRepository.save(
            this.userArticlesRepository.create({
                userId: user.id,
                pastedTitle: title,
                pastedContent: script,
                summary: script,
                audioLocation: audioUrl,
                audioStatus: 'completed',
                hasContent: true,
                status: 'unread',
                isBookmarked: false,
                isLiked: false,
                isArchived: false,
                updatedAt: new Date(),
                createdAt: new Date(),
            }),
        );

        return {
            id: savedBriefing.id,
            title,
            audioUrl,
            script,
            articleCount: selected.length,
        };
    }

    /**
     * Public tokenized RSS 2.0 + iTunes Podcast XML endpoint for Apple Podcasts,
     * Pocket Casts, Overcast, and other podcast clients.
     */
    @Get(':token.xml')
    @Header('Content-Type', 'application/rss+xml; charset=utf-8')
    @Header('Cache-Control', 'private, max-age=300')
    async getPrivatePodcastXml(
        @Param('token') rawToken: string,
        @Req() req: Request,
    ): Promise<string> {
        const cleanToken = rawToken.replace(/\.xml$/i, '');
        const userId = verifyPodcastToken(cleanToken, this.getSigningSecret());
        if (!userId) {
            throw new NotFoundException('Invalid podcast feed token.');
        }

        const user = await this.usersService.findById(userId);
        if (!user || (!user.isPro && !isAdminUserId(user.authId))) {
            throw new ForbiddenException('This private podcast feed requires an active LaterLeaf Pro subscription.');
        }

        const audioUserArticles = await this.userArticlesRepository.find({
            where: {
                userId: user.id,
                audioLocation: Not(IsNull()),
            },
            order: { updatedAt: 'DESC' },
            take: 50,
        });

        const articleIds = audioUserArticles
            .map((ua) => ua.articleId)
            .filter((id): id is string => Boolean(id));
        const articles = articleIds.length
            ? await this.articlesRepository.find({ where: { id: In(articleIds) } })
            : [];
        const articleMap = new Map(articles.map((a) => [a.id, a]));

        const episodes: PodcastEpisodeItem[] = audioUserArticles
            .filter((ua) => Boolean(ua.audioLocation))
            .map((ua) => {
                const art = ua.articleId ? articleMap.get(ua.articleId) : undefined;
                return {
                    guid: ua.id,
                    title: ua.pastedTitle || art?.title || 'LaterLeaf Audio Overview',
                    description: ua.summary || art?.excerpt || 'Generated with LaterLeaf.',
                    audioUrl: ua.audioLocation!,
                    link: art?.url || ua.originalUrl,
                    pubDate: ua.updatedAt || ua.createdAt || new Date(),
                    imageUrl: art?.imageUrl || art?.ogImage,
                };
            });

        const baseUrl = this.resolveBaseUrl(req);
        const siteUrl = (process.env.FRONTEND_URL || 'https://laterleaf.com').replace(/\/+$/, '');

        return buildPodcastRssXml({
            feedUrl: `${baseUrl}/api/v1/podcasts/${cleanToken}.xml`,
            siteUrl,
            artworkUrl: `${siteUrl.replace(/\/+$/, '')}/assets/social-avatar-dark.png`,
            episodes,
        });
    }
}
