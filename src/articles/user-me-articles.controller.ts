import { Controller, Get, Post, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ClerkAuthGuard } from '../auth/guards/clerk-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { ClerkUserProfile } from '../auth/interfaces/clerk-user-profile.interface';
import { UsersService } from '../users/users.service';
import { assertAiEnabled } from '../users/ai-access.util';
import { JobQueueService } from '../jobs/job-queue.service';
import { ArticlesService } from './articles.service';
import { UserArticlesService } from './user-articles.service';
import { Article } from './entities/article.entity';

/**
 * (`GET /users/me/articles`). Unlike `GET /articles`, this returns bare
 * Article rows (no bookmark/archive/summary status merged in), matching
 * the original hasMany-through relation behavior.
 */
@UseGuards(ClerkAuthGuard)
@Controller('users/me')
export class UserMeArticlesController {
    constructor(
        private readonly usersService: UsersService,
        private readonly userArticlesService: UserArticlesService,
        private readonly articlesService: ArticlesService,
        private readonly jobQueueService: JobQueueService,
    ) { }

    @Get('articles')
    async findMyArticles(@CurrentUser() currentUser: ClerkUserProfile): Promise<Article[]> {
        const user = await this.usersService.findByClerkId(currentUser.clerkId);
        if (!user?.id) {
            throw new UnauthorizedException('User not found.');
        }

        const links = await this.userArticlesService.findAllForUser(user.id);
        const articleIds = links
            .map((link) => link.articleId)
            .filter((id): id is string => Boolean(id));

        return this.articlesService.findByIds(articleIds);
    }

    @Get('ai-indexing-status')
    async getAiIndexingStatus(@CurrentUser() currentUser: ClerkUserProfile): Promise<{
        aiEnabled: boolean;
        unindexedCount: number;
        unindexedArticles: number;
        unindexedDocuments: number;
    }> {
        const user = await this.usersService.findByClerkId(currentUser.clerkId);
        if (!user?.id) {
            throw new UnauthorizedException('User not found.');
        }

        const counts = await this.userArticlesService.countUnindexedForUser(user.id);
        return {
            aiEnabled: user.aiEnabled !== false,
            ...counts,
        };
    }

    @Post('ai-index-backfill')
    async triggerAiIndexBackfill(@CurrentUser() currentUser: ClerkUserProfile): Promise<{
        queued: boolean;
        unindexedCount: number;
    }> {
        const user = await this.usersService.findByClerkId(currentUser.clerkId);
        if (!user?.id) {
            throw new UnauthorizedException('User not found.');
        }
        assertAiEnabled(user);

        const counts = await this.userArticlesService.countUnindexedForUser(user.id);
        if (counts.unindexedCount === 0) {
            return { queued: false, unindexedCount: 0 };
        }

        const queued = await this.jobQueueService.addEmbeddingBackfillJob({ userId: user.id });
        return { queued, unindexedCount: counts.unindexedCount };
    }
}
