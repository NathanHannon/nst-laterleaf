import { Controller, Get, Post, UnauthorizedException, UseGuards } from '@nestjs/common';
import { AppAuthGuard } from '../auth/guards/auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthUserProfile } from '../auth/interfaces/auth-user-profile.interface';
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
@UseGuards(AppAuthGuard)
@Controller('users/me')
export class UserMeArticlesController {
    constructor(
        private readonly usersService: UsersService,
        private readonly userArticlesService: UserArticlesService,
        private readonly articlesService: ArticlesService,
        private readonly jobQueueService: JobQueueService,
    ) { }

    @Get('articles')
    async findMyArticles(@CurrentUser() currentUser: AuthUserProfile): Promise<Article[]> {
        const user = await this.usersService.findByAuthId(currentUser.authId);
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
    async getAiIndexingStatus(@CurrentUser() currentUser: AuthUserProfile): Promise<{
        aiEnabled: boolean;
        unindexedCount: number;
        unindexedArticles: number;
        unindexedDocuments: number;
    }> {
        const user = await this.usersService.findByAuthId(currentUser.authId);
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
    async triggerAiIndexBackfill(@CurrentUser() currentUser: AuthUserProfile): Promise<{
        queued: boolean;
        unindexedCount: number;
    }> {
        const user = await this.usersService.findByAuthId(currentUser.authId);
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
