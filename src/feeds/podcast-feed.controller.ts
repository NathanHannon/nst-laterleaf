import {
    Controller,
    ForbiddenException,
    Get,
    Header,
    NotFoundException,
    Param,
    Req,
    UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import type { Request } from 'express';
import { ClerkAuthGuard } from '../auth/guards/clerk-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { ClerkUserProfile } from '../auth/interfaces/clerk-user-profile.interface';
import { UsersService } from '../users/users.service';
import { UserArticle } from '../articles/entities/user-article.entity';
import { Article } from '../articles/entities/article.entity';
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
    ) {}

    private getSigningSecret(): string {
        return (
            process.env.PODCAST_FEED_SECRET ||
            process.env.CLERK_WEBHOOK_SECRET ||
            process.env.DATABASE_PASSWORD ||
            'laterleaf-dev-podcast-secret'
        );
    }

    private hasProEntitlement(user: { isPro?: boolean }, profile?: ClerkUserProfile): boolean {
        if (user.isPro) return true;
        const meta = profile?.publicMetadata as { role?: string; features?: string[] } | undefined;
        if (meta?.role === 'admin') return true;
        if (meta?.features?.includes('research_grade_ai')) return true;
        const pla = String(profile?.rawToken?.pla ?? '');
        return pla.includes('pro') || pla.includes('max') || pla.includes('premium');
    }

    private resolveBaseUrl(req: Request): string {
        const configured = process.env.PUBLIC_API_URL?.replace(/\/+$/, '');
        if (configured) return configured;
        const proto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim() || req.protocol || 'https';
        const host = req.get('host') || 'localhost:3000';
        return `${proto}://${host}`;
    }

    /**
     * Authenticated endpoint for Pro users to retrieve their private Podcast RSS URL
     * and current episode count.
     */
    @Get('me/feed')
    @UseGuards(ClerkAuthGuard)
    async getMyPodcastFeed(
        @CurrentUser() currentUser: ClerkUserProfile,
        @Req() req: Request,
    ): Promise<{ feedUrl: string; episodeCount: number }> {
        const user = await this.usersService.findByClerkId(currentUser.clerkId);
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
        if (!user || !user.isPro) {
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
        const siteUrl = process.env.FRONTEND_URL || 'https://laterleaf.com';

        return buildPodcastRssXml({
            feedUrl: `${baseUrl}/api/v1/podcasts/${cleanToken}.xml`,
            siteUrl,
            artworkUrl: `${siteUrl.replace(/\/+$/, '')}/assets/social-avatar-dark.png`,
            episodes,
        });
    }
}
