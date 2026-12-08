import {
    BadRequestException,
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
import { assertAiEnabled } from '../users/ai-access.util';
import { UserArticlesService } from './user-articles.service';
import { ArticlesService } from './articles.service';
import { GenerationService } from '../genai/generation.service';
import { RateLimitService } from '../common/rate-limit/rate-limit.service';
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
        private readonly generationService: GenerationService,
        private readonly rateLimitService: RateLimitService,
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

    @Post(':id/explain')
    async explainSelection(
        @Param('id') id: string,
        @Body() body: { text?: string },
        @CurrentUser() currentUser: ClerkUserProfile,
    ): Promise<{ explanation: string }> {
        const selection = body?.text?.trim();
        if (!selection || selection.length < 2) {
            throw new BadRequestException('Select a word, phrase, or paragraph to explain.');
        }
        if (selection.length > 1500) {
            throw new BadRequestException('Please select 1,500 characters or fewer to explain.');
        }

        const user = await this.usersService.findByClerkId(currentUser.clerkId);
        if (!user?.id) {
            throw new UnauthorizedException('User not found.');
        }
        assertAiEnabled(user);

        const ua = await this.getUserArticle(currentUser, id);
        await this.rateLimitService.enforce(ua.userId, 'explain-selection', [
            { limit: 15, windowSeconds: 60, label: '15 per minute' },
            { limit: 100, windowSeconds: 3600, label: '100 per hour' },
        ]);

        let title = ua.pastedTitle || 'Saved Document';
        let contextExcerpt = (ua.pastedContent || '').slice(0, 1200);
        if (ua.articleId) {
            const article = await this.articlesService.findById(ua.articleId);
            if (article) {
                title = article.title || title;
                contextExcerpt = (article.excerpt || article.content || '').slice(0, 1200);
            }
        }

        const result = await this.generationService.generateText({
            model: 'free',
            systemInstruction:
                'You are a concise inline reading assistant inside LaterLeaf. Explain the selected passage, term, or concept in 2–3 clear, plain-English sentences using the article context. No preamble, no markdown headings, just the direct explanation.',
            prompt: `Article: "${title}"\nContext: ${contextExcerpt}\n\nSelected text to explain:\n"${selection}"`,
        });

        return { explanation: result.text.trim() };
    }

    private async getUserArticle(currentUser: ClerkUserProfile, articleId: string) {
        const user = await this.usersService.findByClerkId(currentUser.clerkId);
        if (!user?.id) {
            throw new UnauthorizedException('User not found.');
        }
        if (articleId.startsWith('pasted-')) {
            const ua = await this.userArticlesService.findById(articleId.slice('pasted-'.length));
            if (!ua || ua.userId !== user.id) {
                throw new NotFoundException('Article not found');
            }
            return ua;
        }
        const ua = await this.userArticlesService.findByUserAndArticle(user.id, articleId);
        if (!ua) throw new NotFoundException('Article not found');
        return ua;
    }
}
