import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Optional, Param, Post, Put, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AppAuthGuard } from '../auth/guards/auth.guard';
import type { AuthUserProfile } from '../auth/interfaces/auth-user-profile.interface';
import { isAdminProfile, isModeratorOrAdminProfile } from '../auth/auth.utils';
import { ArticlesService } from '../articles/articles.service';
import { BlockedDomainsService } from '../content-moderation/blocked-domains.service';
import type { BlockedDomain } from '../content-moderation/entities/blocked-domain.entity';
import { JobQueueService } from '../jobs/job-queue.service';
import { UsersService } from '../users/users.service';
import { FEATURE_FLAG_KEYS, FeatureFlagsService } from '../common/feature-flags/feature-flags.service';
import { CreateBlockedDomainDto } from './dto/create-blocked-domain.dto';

@UseGuards(AppAuthGuard)
@Controller('admin')
export class AdminController {
    constructor(
        private readonly configService: ConfigService,
        private readonly usersService: UsersService,
        private readonly articlesService: ArticlesService,
        private readonly blockedDomainsService: BlockedDomainsService,
        private readonly jobQueueService: JobQueueService,
        @Optional() private readonly featureFlagsService?: FeatureFlagsService,
    ) { }

    private isAdmin(currentUser: AuthUserProfile): boolean {
        const adminIds = this.configService.get<string>('ADMIN_USER_IDS');
        return isModeratorOrAdminProfile(currentUser, adminIds);
    }

    private canSelectAiProvider(currentUser: AuthUserProfile): boolean {
        const adminIds = this.configService.get<string>('ADMIN_USER_IDS');
        return isAdminProfile(currentUser, adminIds);
    }

    private requireAdmin(currentUser: AuthUserProfile): void {
        if (!this.isAdmin(currentUser)) {
            throw new ForbiddenException('Admin access required');
        }
    }

    @Get('check-access')
    checkAccess(@CurrentUser() currentUser: AuthUserProfile) {
        return {
            isAdmin: this.isAdmin(currentUser),
            canSelectAiProvider: this.canSelectAiProvider(currentUser),
            authId: currentUser.authId,
            role: currentUser.role,
        };
    }

    @Get('feature-flags')
    async getFeatureFlags(@CurrentUser() currentUser: AuthUserProfile) {
        this.requireAdmin(currentUser);
        if (!this.featureFlagsService) return [];
        return this.featureFlagsService.listAll();
    }

    @Put('feature-flags/:key')
    async updateFeatureFlag(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('key') key: string,
        @Body() body: { value?: string },
    ) {
        if (!this.canSelectAiProvider(currentUser)) {
            throw new ForbiddenException('Admin access required to update feature flags.');
        }
        if (!this.featureFlagsService) {
            throw new BadRequestException('Feature flags service unavailable.');
        }
        const value = body?.value?.trim().toLowerCase();
        if (!value) {
            throw new BadRequestException('Flag value is required.');
        }
        if (key === FEATURE_FLAG_KEYS.GENERATION_PROVIDER && value !== 'gemini' && value !== 'openai') {
            throw new BadRequestException('generation_provider must be "gemini" or "openai".');
        }
        if (key === FEATURE_FLAG_KEYS.NEWSLETTER_INBOX && value !== 'true' && value !== 'false') {
            throw new BadRequestException('newsletter_inbox must be "true" or "false".');
        }
        return this.featureFlagsService.setFlag(key, value);
    }

    @Get('blocked-domains')
    getBlockedDomains(@CurrentUser() currentUser: AuthUserProfile): Promise<BlockedDomain[]> {
        this.requireAdmin(currentUser);
        return this.blockedDomainsService.findAll();
    }

    @Post('blocked-domains')
    createBlockedDomain(
        @CurrentUser() currentUser: AuthUserProfile,
        @Body() body: CreateBlockedDomainDto,
    ): Promise<BlockedDomain> {
        this.requireAdmin(currentUser);
        return this.blockedDomainsService.create({
            domain: body.domain.trim().toLowerCase(),
            reason: body.reason,
            notes: body.notes?.trim() || undefined,
        });
    }

    @Delete('blocked-domains/:domain')
    async deleteBlockedDomain(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('domain') domain: string,
    ): Promise<void> {
        this.requireAdmin(currentUser);
        await this.blockedDomainsService.deleteByDomain(domain);
    }

    @Get('users')
    async getUsers(@CurrentUser() currentUser: AuthUserProfile) {
        this.requireAdmin(currentUser);
        const users = await this.usersService.find({ order: { createdAt: 'DESC' } });
        return users.map((user) => ({
            id: user.id,
            authId: user.authId,
            hasProAccess: user.isPro,
            createdAt: user.createdAt,
        }));
    }

    @Get('stats')
    async getStats(@CurrentUser() currentUser: AuthUserProfile) {
        this.requireAdmin(currentUser);

        const [blockedDomains, totalUsers, proUsers, totalArticles, queues] = await Promise.all([
            this.blockedDomainsService.findAll(),
            this.usersService.count(),
            this.usersService.count({ isPro: true }),
            this.articlesService.count(),
            this.jobQueueService.getQueueStats(),
        ]);

        const blockedByReason = Object.entries(
            blockedDomains.reduce<Record<string, number>>((counts, blockedDomain) => {
                counts[blockedDomain.reason] = (counts[blockedDomain.reason] || 0) + 1;
                return counts;
            }, {}),
        ).map(([reason, count]) => ({ reason, count }));

        return {
            blockedDomains: blockedDomains.length,
            blockedByReason,
            users: { total: totalUsers, pro: proUsers },
            articles: { total: totalArticles },
            queues,
        };
    }
}