import {
    BadRequestException,
    Body,
    ConflictException,
    Controller,
    Delete,
    ForbiddenException,
    Get,
    NotFoundException,
    Param,
    Post,
    UnauthorizedException,
    UseGuards,
} from '@nestjs/common';
import { AppAuthGuard } from '../auth/guards/auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthUserProfile } from '../auth/interfaces/auth-user-profile.interface';
import { hasProOrAdminAccess } from '../auth/auth.utils';
import { UsersService } from '../users/users.service';
import { assertAiEnabled } from '../users/ai-access.util';
import { ArticlesService } from '../articles/articles.service';
import { Article } from '../articles/entities/article.entity';
import { GenerationService } from '../genai/generation.service';
import { CollectionsService } from './collections.service';
import { ArticleCollectionsService } from './article-collections.service';
import { ArticleCollection } from './entities/article-collection.entity';

/**
 * (endpoints actually used by the frontend: list, link, unlink). The
 * `POST /collections/:id/articles` (create brand-new Article from the
 * collection side) and `PATCH`/`DELETE /collections/:id/articles`
 * (bulk operations on linked articles) are not called by the frontend and
 * are intentionally not exposed here.
 */
@UseGuards(AppAuthGuard)
@Controller('collections')
export class CollectionArticlesController {
    constructor(
        private readonly collectionsService: CollectionsService,
        private readonly articleCollectionsService: ArticleCollectionsService,
        private readonly articlesService: ArticlesService,
        private readonly usersService: UsersService,
        private readonly generationService: GenerationService,
    ) { }

    private hasProEntitlement(user: { isPro?: boolean }, profile: AuthUserProfile): boolean {
        return hasProOrAdminAccess(user.isPro, profile);
    }

    private async getOwnedCollection(collectionId: string, currentUser: AuthUserProfile) {
        const user = await this.usersService.findByAuthId(currentUser.authId);
        if (!user?.id) {
            throw new UnauthorizedException('USER_NOT_FOUND');
        }
        const collection = await this.collectionsService.findById(collectionId);
        if (!collection || collection.userId !== user.id) {
            throw new ForbiddenException('ACCESS_DENIED');
        }
        return { collection, user };
    }

    @Get(':id/articles')
    async find(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('id') id: string,
    ): Promise<Article[]> {
        await this.getOwnedCollection(id, currentUser);
        const links = await this.articleCollectionsService.findByCollectionId(id);
        const articleIds = links
            .map((link) => link.articleId)
            .filter((articleId): articleId is string => Boolean(articleId));
        return this.articlesService.findByIds(articleIds);
    }

    /**
     * Pro feature: synthesizes up to 12 articles in a collection into a structured
     * research brief (Shared Themes, Key Takeaways, Contrasting Viewpoints, Next Questions).
     */
    @Post(':id/synthesize')
    async synthesize(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('id') id: string,
    ): Promise<{
        collectionName: string;
        articleCount: number;
        synthesis: string;
        sources: Array<{ id: string; title: string; url?: string }>;
    }> {
        const { collection, user } = await this.getOwnedCollection(id, currentUser);
        assertAiEnabled(user);
        if (!this.hasProEntitlement(user, currentUser)) {
            throw new ForbiddenException('Collection Synthesis is a LaterLeaf Pro feature.');
        }

        const links = await this.articleCollectionsService.findByCollectionId(id);
        const articleIds = links
            .map((link) => link.articleId)
            .filter((articleId): articleId is string => Boolean(articleId));
        const articles = (await this.articlesService.findByIds(articleIds))
            .filter((a) => Boolean(a.content || a.excerpt))
            .slice(0, 12);

        if (articles.length < 2) {
            throw new BadRequestException('Add at least 2 readable articles to this collection to synthesize a brief.');
        }

        const corpus = articles
            .map((a, idx) => {
                const snippet = (a.content || a.excerpt || '').replace(/\s+/g, ' ').trim().slice(0, 2200);
                return `[${idx + 1}] Title: ${a.title}\nSource: ${a.siteName || a.url || 'Saved Article'}\nContent: ${snippet}`;
            })
            .join('\n\n---\n\n');

        const result = await this.generationService.generateText({
            model: 'pro',
            systemInstruction:
                'You are an editorial research analyst for LaterLeaf. Synthesize a curated collection of saved articles into a crisp, scannable Markdown brief. Cite articles inline by title or [1], [2] number. Be concrete and avoid generic filler.',
            prompt: `Collection: "${collection.name}"${collection.description ? `\nDescription: ${collection.description}` : ''}\n\nArticles (${articles.length}):\n\n${corpus}\n\nWrite a concise Markdown research brief with exactly these four headings:\n## Shared Themes\n## Key Takeaways\n## Where Authors Disagree (or Nuances)\n## Questions Worth Exploring Next`,
        });

        return {
            collectionName: collection.name,
            articleCount: articles.length,
            synthesis: result.text.trim(),
            sources: articles.map((a) => ({ id: a.id, title: a.title || 'Saved Article', url: a.url })),
        };
    }

    @Post(':id/link-article')
    async linkArticle(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('id') collectionId: string,
        @Body() body: { articleId: string },
    ): Promise<ArticleCollection> {
        await this.getOwnedCollection(collectionId, currentUser);

        const existingLink = await this.articleCollectionsService.findLink(
            collectionId,
            body.articleId,
        );
        if (existingLink) {
            throw new ConflictException('Article already in collection');
        }

        return this.articleCollectionsService.create({
            collectionId,
            articleId: body.articleId,
            addedAt: new Date(),
        });
    }

    @Delete(':collectionId/unlink-article/:articleId')
    async unlinkArticle(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('collectionId') collectionId: string,
        @Param('articleId') articleId: string,
    ): Promise<void> {
        await this.getOwnedCollection(collectionId, currentUser);

        const link = await this.articleCollectionsService.findLink(collectionId, articleId);
        if (!link) {
            throw new NotFoundException('Article not found in collection');
        }

        await this.articleCollectionsService.deleteById(link.id);
    }
}
