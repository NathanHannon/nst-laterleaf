import { Body, Controller, ForbiddenException, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppAuthGuard } from '../auth/guards/auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthUserProfile } from '../auth/interfaces/auth-user-profile.interface';
import { isModeratorOrAdminProfile } from '../auth/auth.utils';
import { CuratedArticlesService } from './curated-articles.service';
import { CuratedArticle } from './entities/curated-article.entity';

/**
 * (the LoopBack `hasMany` nested-resource controller). Admin-only listing
 * and creation of `CuratedArticle`s scoped to a specific `CuratedFeed`.
 *
 * NOTE: the original also exposed bulk `PATCH`/`DELETE` with an arbitrary
 * `where` filter scoped within the feed's articles. No frontend consumer
 * uses these (curated articles are populated by the fetch cron, not
 * manually edited in bulk), so they are not reproduced here.
 */
@UseGuards(AppAuthGuard)
@Controller('curated-feeds/:id/curated-articles')
export class CuratedFeedCuratedArticleController {
    constructor(
        private readonly curatedArticlesService: CuratedArticlesService,
        private readonly configService: ConfigService,
    ) { }

    private requireAdmin(currentUser: AuthUserProfile): void {
        const adminIds = this.configService.get<string>('ADMIN_USER_IDS');
        if (!isModeratorOrAdminProfile(currentUser, adminIds)) {
            throw new ForbiddenException('Admin access required');
        }
    }

    @Get()
    async find(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('id') feedId: string,
    ): Promise<CuratedArticle[]> {
        this.requireAdmin(currentUser);
        return this.curatedArticlesService.findByFeedId(feedId);
    }

    @Post()
    async create(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('id') feedId: string,
        @Body() body: Omit<CuratedArticle, 'id' | 'feedId'>,
    ): Promise<CuratedArticle> {
        this.requireAdmin(currentUser);
        return this.curatedArticlesService.create({ ...body, feedId });
    }
}
