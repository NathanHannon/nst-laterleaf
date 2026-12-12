import {
    Body,
    Controller,
    Delete,
    ForbiddenException,
    Get,
    Param,
    Patch,
    Post,
    Put,
    Query,
    UnauthorizedException,
    UseGuards,
} from '@nestjs/common';
import { FindOptionsWhere } from 'typeorm';
import { AppAuthGuard } from '../auth/guards/auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthUserProfile } from '../auth/interfaces/auth-user-profile.interface';
import { UsersService } from '../users/users.service';
import { CollectionsService } from './collections.service';
import { Collection } from './entities/collection.entity';

/**
 */
@UseGuards(AppAuthGuard)
@Controller('collections')
export class CollectionsController {
    constructor(
        private readonly collectionsService: CollectionsService,
        private readonly usersService: UsersService,
    ) { }

    private async getUserId(currentUser: AuthUserProfile): Promise<string> {
        const user = await this.usersService.findByAuthId(currentUser.authId);
        if (!user?.id) {
            throw new UnauthorizedException('USER_NOT_FOUND');
        }
        return user.id;
    }

    private async getOwnedCollectionOrThrow(id: string, userId: string): Promise<Collection> {
        const collection = await this.collectionsService.findById(id);
        if (!collection) {
            throw new ForbiddenException('ACCESS_DENIED');
        }
        if (collection.userId !== userId) {
            throw new ForbiddenException('ACCESS_DENIED');
        }
        return collection;
    }

    @Post()
    async create(
        @CurrentUser() currentUser: AuthUserProfile,
        @Body() collection: Partial<Collection>,
    ): Promise<Collection> {
        const userId = await this.getUserId(currentUser);
        return this.collectionsService.create({ ...collection, userId });
    }

    @Get('count')
    async count(
        @CurrentUser() currentUser: AuthUserProfile,
        @Query('where') where?: string,
    ): Promise<{ count: number }> {
        const userId = await this.getUserId(currentUser);
        const parsedWhere = where ? JSON.parse(where) : {};
        return {
            count: await this.collectionsService.count({ ...parsedWhere, userId }),
        };
    }

    @Get()
    async find(
        @CurrentUser() currentUser: AuthUserProfile,
        @Query('filter') filter?: string,
    ): Promise<Collection[]> {
        const userId = await this.getUserId(currentUser);
        const parsedFilter = filter ? JSON.parse(filter) : {};
        return this.collectionsService.find({
            ...parsedFilter,
            where: { ...parsedFilter?.where, userId },
        });
    }

    @Patch()
    async updateAll(
        @CurrentUser() currentUser: AuthUserProfile,
        @Body() collection: Partial<Collection>,
        @Query('where') where?: string,
    ): Promise<{ count: number }> {
        const userId = await this.getUserId(currentUser);
        const parsedWhere = where ? (JSON.parse(where) as FindOptionsWhere<Collection>) : {};
        return this.collectionsService.updateAll(collection, { ...parsedWhere, userId });
    }

    @Get(':id')
    async findById(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('id') id: string,
    ): Promise<Collection> {
        const userId = await this.getUserId(currentUser);
        return this.getOwnedCollectionOrThrow(id, userId);
    }

    @Patch(':id')
    async updateById(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('id') id: string,
        @Body() collection: Partial<Collection>,
    ): Promise<void> {
        const userId = await this.getUserId(currentUser);
        await this.getOwnedCollectionOrThrow(id, userId);
        await this.collectionsService.updateById(id, collection);
    }

    @Put(':id')
    async replaceById(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('id') id: string,
        @Body() collection: Partial<Collection>,
    ): Promise<void> {
        const userId = await this.getUserId(currentUser);
        await this.getOwnedCollectionOrThrow(id, userId);
        await this.collectionsService.updateById(id, { ...collection, userId });
    }

    @Delete(':id')
    async deleteById(
        @CurrentUser() currentUser: AuthUserProfile,
        @Param('id') id: string,
    ): Promise<void> {
        const userId = await this.getUserId(currentUser);
        await this.getOwnedCollectionOrThrow(id, userId);
        await this.collectionsService.deleteById(id);
    }
}
