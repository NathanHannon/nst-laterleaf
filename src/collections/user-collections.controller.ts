import { Controller, Get, UnauthorizedException, UseGuards } from '@nestjs/common';
import { AppAuthGuard } from '../auth/guards/auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthUserProfile } from '../auth/interfaces/auth-user-profile.interface';
import { UsersService } from '../users/users.service';
import { CollectionsService } from './collections.service';
import { Collection } from './entities/collection.entity';

/**
 */
@UseGuards(AppAuthGuard)
@Controller('users/me')
export class UserCollectionsController {
    constructor(
        private readonly usersService: UsersService,
        private readonly collectionsService: CollectionsService,
    ) { }

    @Get('collections')
    async findMyCollections(@CurrentUser() currentUser: AuthUserProfile): Promise<Collection[]> {
        const user = await this.usersService.findByAuthId(currentUser.authId);
        if (!user?.id) {
            throw new UnauthorizedException('User not found.');
        }
        return this.collectionsService.find({ where: { userId: user.id } });
    }
}
