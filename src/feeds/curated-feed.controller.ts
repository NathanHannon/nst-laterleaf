import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    ForbiddenException,
    Get,
    Param,
    Patch,
    Post,
    Query,
    UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppAuthGuard } from '../auth/guards/auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthUserProfile } from '../auth/interfaces/auth-user-profile.interface';
import { isModeratorOrAdminProfile } from '../auth/auth.utils';
import { CuratedFeedsService } from './curated-feeds.service';
import { CuratedFeed } from './entities/curated-feed.entity';
import { assertSafeUrl } from '../common/safe-url';

/**
 * Admin-only CRUD for managing the RSS feed sources used to populate the
 * public Discover page.
 *
 * NOTE: the original LoopBack controller also exposed `GET /count`,
 * `PATCH /` (bulk updateAll) and `PUT /:id` (full replace). These are
 * LoopBack CRUD-scaffolding idioms with no frontend consumer (verified —
 * no references in rct-laterleaf) and are not reproduced here; the
 * create/find/findById/updateById/deleteById endpoints below cover every
 * actual admin operation.
 */
@UseGuards(AppAuthGuard)
@Controller('curated-feeds')
export class CuratedFeedController {
    constructor(
        private readonly curatedFeedsService: CuratedFeedsService,
        private readonly configService: ConfigService,
    ) { }

    private requireAdmin(currentUser: AuthUserProfile): void {
        const adminIds = this.configService.get<string>('ADMIN_USER_IDS');
        if (!isModeratorOrAdminProfile(currentUser, adminIds)) {
            throw new ForbiddenException('Admin access required');
        }
    }

    @Post()
    async create(
        @CurrentUser() currentUser: AuthUserProfile,
        @Body() body: Omit<CuratedFeed, 'id'>,
    ): Promise<CuratedFeed> {
        this.requireAdmin(currentUser);
        if (!body?.url?.trim()) {
            throw new BadRequestException('Feed URL is required.');
        }
        try {
            await assertSafeUrl(body.url.trim());
        } catch (err) {
            throw new BadRequestException(err instanceof Error ? err.message : 'Blocked feed URL.');
        }
        return this.curatedFeedsService.create({ ...body, url: body.url.trim() });
    }

    @Get()
    async find(
        @CurrentUser() currentUser: AuthUserProfile,
        @Query('isActive') isActive?: string,
    ): Promise<CuratedFeed[]> {
        this.requireAdmin(currentUser);
        if (isActive === undefined) {
            return this.curatedFeedsService.find();
        }
        return this.curatedFeedsService.find({ isActive: isActive === 'true' });
    }

    @Get(':id')
    async findById(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('id') id: string,
    ): Promise<CuratedFeed> {
        this.requireAdmin(currentUser);
        return this.curatedFeedsService.findById(id);
    }

    @Patch(':id')
    async updateById(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('id') id: string,
        @Body() body: Partial<CuratedFeed>,
    ): Promise<void> {
        this.requireAdmin(currentUser);
        if (body?.url !== undefined) {
            if (!body.url.trim()) {
                throw new BadRequestException('Feed URL cannot be empty.');
            }
            try {
                await assertSafeUrl(body.url.trim());
            } catch (err) {
                throw new BadRequestException(err instanceof Error ? err.message : 'Blocked feed URL.');
            }
            body = { ...body, url: body.url.trim() };
        }
        await this.curatedFeedsService.updateById(id, body);
    }

    @Delete(':id')
    async deleteById(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('id') id: string,
    ): Promise<void> {
        this.requireAdmin(currentUser);
        await this.curatedFeedsService.deleteById(id);
    }
}
