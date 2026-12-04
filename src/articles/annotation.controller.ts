import {
    Body,
    Controller,
    Delete,
    Get,
    NotFoundException,
    Param,
    Patch,
    Post,
    UnauthorizedException,
    UseGuards,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ClerkAuthGuard } from '../auth/guards/clerk-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { ClerkUserProfile } from '../auth/interfaces/clerk-user-profile.interface';
import { UsersService } from '../users/users.service';
import { UserArticlesService } from './user-articles.service';
import { ArticlesService } from './articles.service';
import type { Highlight } from './entities/user-article.entity';

export interface ResurfacedHighlight {
    articleId: string;
    articleTitle: string;
    articleUrl?: string;
    highlight: Highlight;
}

/**
 * directly on the `UserArticle.highlights` jsonb array.
 */
@UseGuards(ClerkAuthGuard)
@Controller('articles')
export class AnnotationController {
    constructor(
        private readonly usersService: UsersService,
        private readonly userArticlesService: UserArticlesService,
        private readonly articlesService: ArticlesService,
    ) { }

    @Get('highlights/resurface')
    async resurfaceHighlights(
        @CurrentUser() currentUser: ClerkUserProfile,
    ): Promise<{ highlights: ResurfacedHighlight[] }> {
        const user = await this.usersService.findByClerkId(currentUser.clerkId);
        if (!user?.id) {
            throw new UnauthorizedException('User not found.');
        }

        const userArticles = await this.userArticlesService.findAllForUser(user.id);

        const withHighlights = userArticles.filter(
            (ua) => Array.isArray(ua.highlights) && ua.highlights.length > 0 && ua.articleId,
        );
        if (withHighlights.length === 0) {
            return { highlights: [] };
        }

        const articleIds = [...new Set(withHighlights.map((ua) => ua.articleId!))];
        const articles = await this.articlesService.findByIds(articleIds);
        const articleMap = new Map(articles.map((a) => [a.id, a]));

        const flattened: ResurfacedHighlight[] = [];
        for (const ua of withHighlights) {
            const art = articleMap.get(ua.articleId!);
            for (const h of ua.highlights || []) {
                if (!h?.text?.trim()) continue;
                flattened.push({
                    articleId: ua.articleId!,
                    articleTitle: ua.pastedTitle || art?.title || 'Saved Article',
                    articleUrl: art?.url || ua.originalUrl,
                    highlight: h,
                });
            }
        }

        // Prefer older highlights (older than 7 days first), then deterministic daily shuffle
        const now = Date.now();
        const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
        const daySeed = Math.floor(now / (24 * 60 * 60 * 1000));
        const score = (item: ResurfacedHighlight) => {
            const ts = item.highlight.createdAt ? new Date(item.highlight.createdAt).getTime() : 0;
            const isMature = ts > 0 && now - ts >= sevenDaysMs ? 0 : 1;
            let hash = daySeed;
            for (const ch of item.highlight.id) {
                hash = (hash * 31 + ch.charCodeAt(0)) % 1000003;
            }
            return isMature * 1000003 + hash;
        };

        flattened.sort((a, b) => score(a) - score(b));
        return { highlights: flattened.slice(0, 3) };
    }

    @Get(':id/highlights')
    async getHighlights(
        @Param('id') id: string,
        @CurrentUser() currentUser: ClerkUserProfile,
    ): Promise<{ highlights: Highlight[] }> {
        const ua = await this.getUserArticle(currentUser, id);
        return { highlights: ua.highlights || [] };
    }

    @Post(':id/highlights')
    async createHighlight(
        @Param('id') id: string,
        @Body() body: { text: string; note?: string; color?: string },
        @CurrentUser() currentUser: ClerkUserProfile,
    ): Promise<{ highlight: Highlight }> {
        const ua = await this.getUserArticle(currentUser, id);

        const highlight: Highlight = {
            id: randomUUID(),
            text: body.text,
            note: body.note,
            color: body.color || 'yellow',
            createdAt: new Date().toISOString(),
        };

        const existing = ua.highlights || [];
        await this.userArticlesService.updateById(ua.id, {
            highlights: [...existing, highlight],
        });

        return { highlight };
    }

    @Patch(':id/highlights/:highlightId')
    async updateHighlight(
        @Param('id') id: string,
        @Param('highlightId') highlightId: string,
        @Body() body: { note?: string; color?: string },
        @CurrentUser() currentUser: ClerkUserProfile,
    ): Promise<{ highlight: Highlight }> {
        const ua = await this.getUserArticle(currentUser, id);

        const highlights = ua.highlights || [];
        const idx = highlights.findIndex((h) => h.id === highlightId);
        if (idx === -1) throw new NotFoundException('Highlight not found');

        if (body.note !== undefined) highlights[idx].note = body.note;
        if (body.color !== undefined) highlights[idx].color = body.color;

        await this.userArticlesService.updateById(ua.id, { highlights });
        return { highlight: highlights[idx] };
    }

    @Delete(':id/highlights/:highlightId')
    async deleteHighlight(
        @Param('id') id: string,
        @Param('highlightId') highlightId: string,
        @CurrentUser() currentUser: ClerkUserProfile,
    ): Promise<{ success: boolean }> {
        const ua = await this.getUserArticle(currentUser, id);

        const highlights = ua.highlights || [];
        const filtered = highlights.filter((h) => h.id !== highlightId);

        if (filtered.length === highlights.length) {
            throw new NotFoundException('Highlight not found');
        }

        await this.userArticlesService.updateById(ua.id, { highlights: filtered });
        return { success: true };
    }

    private async getUserArticle(currentUser: ClerkUserProfile, articleId: string) {
        const user = await this.usersService.findByClerkId(currentUser.clerkId);
        if (!user?.id) {
            throw new UnauthorizedException('User not found.');
        }
        const ua = await this.userArticlesService.findByUserAndArticle(user.id, articleId);
        if (!ua) throw new NotFoundException('Article not found');
        return ua;
    }
}
