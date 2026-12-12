import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
    FindOptionsWhere,
    FindManyOptions,
    Repository,
} from 'typeorm';
import { User } from './entities/user.entity';
import { Collection } from '../collections/entities/collection.entity';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdatePreferencesDto } from './dto/update-preferences.dto';

@Injectable()
export class UsersService {
    private readonly inFlightProvisions = new Map<string, Promise<User>>();

    constructor(
        @InjectRepository(User)
        private readonly usersRepository: Repository<User>,
        @Optional()
        @InjectRepository(Collection)
        private readonly collectionsRepository?: Repository<Collection>,
    ) { }

    findByClerkId(clerkId: string): Promise<User | null> {
        return this.usersRepository.findOne({ where: { clerkId } });
    }

    findById(id: string): Promise<User | null> {
        return this.usersRepository.findOne({ where: { id } });
    }

    async updateById(id: string, partial: Partial<User>): Promise<void> {
        await this.usersRepository.update({ id }, partial);
    }

    async findByClerkIdOrThrow(clerkId: string): Promise<User> {
        const user = await this.findByClerkId(clerkId);
        if (!user) {
            throw new NotFoundException('User not found');
        }
        return user;
    }

    /**
     * Returns the local user record for `clerkId`, provisioning it (along with
     * the default `Archive` collection) on first sight so local dev without a
     * webhook tunnel — and brand-new production sign-ups before Clerk's
     * `user.created` webhook arrives — never fail with 404.
     */
    async findOrProvisionByClerkId(clerkId: string): Promise<User> {
        const existing = await this.findByClerkId(clerkId);
        if (existing) {
            return existing;
        }

        const inFlight = this.inFlightProvisions.get(clerkId);
        if (inFlight) {
            return inFlight;
        }

        const provisionPromise = (async () => {
            try {
                const rechecked = await this.findByClerkId(clerkId);
                if (rechecked) {
                    return rechecked;
                }

                const created = await this.create({ clerkId, isPro: false });
                if (created?.id && this.collectionsRepository) {
                    const existingArchive = await this.collectionsRepository.findOne({
                        where: { userId: created.id, name: 'Archive' },
                    });
                    if (!existingArchive) {
                        await this.collectionsRepository.save(
                            this.collectionsRepository.create({
                                name: 'Archive',
                                description: 'A collection for your archived articles.',
                                userId: created.id,
                            }),
                        );
                    }
                }
                return created;
            } catch (err) {
                const raced = await this.findByClerkId(clerkId);
                if (raced) {
                    return raced;
                }
                throw err;
            } finally {
                this.inFlightProvisions.delete(clerkId);
            }
        })();

        this.inFlightProvisions.set(clerkId, provisionPromise);
        return provisionPromise;
    }

    create(dto: CreateUserDto): Promise<User> {
        const user = this.usersRepository.create(dto);
        return this.usersRepository.save(user);
    }

    save(user: User): Promise<User> {
        return this.usersRepository.save(user);
    }

    count(where?: FindOptionsWhere<User>): Promise<number> {
        return this.usersRepository.count({ where });
    }

    find(options?: FindManyOptions<User>): Promise<User[]> {
        return this.usersRepository.find(options);
    }

    async updateAll(
        partial: Partial<User>,
        where: FindOptionsWhere<User>,
    ): Promise<{ count: number }> {
        const result = await this.usersRepository.update(where, partial);
        return { count: result.affected ?? 0 };
    }

    async updatePreferences(
        clerkId: string,
        dto: UpdatePreferencesDto,
    ): Promise<void> {
        const updateData: Partial<User> = {};
        if (dto.appearance) updateData.preferredAppearance = dto.appearance;
        if (dto.theme) updateData.preferredTheme = dto.theme;
        if (typeof dto.aiEnabled === 'boolean') updateData.aiEnabled = dto.aiEnabled;

        if (Object.keys(updateData).length === 0) return;

        await this.usersRepository.update({ clerkId }, updateData);
    }

    async demote(clerkId: string): Promise<void> {
        const user = await this.findByClerkId(clerkId);
        if (user) {
            await this.usersRepository.update(
                { id: user.id },
                { isPro: false, subscriptionStatus: 'inactive' },
            );
            console.log(`📉 Dev Tool: Demoted user ${user.id} to free tier`);
        }
    }

    async deleteById(id: string): Promise<void> {
        await this.usersRepository.delete({ id });
    }

    findByIdWithMcpTokenHash(id: string): Promise<User | null> {
        return this.usersRepository
            .createQueryBuilder('user')
            .addSelect('user.mcpTokenHash')
            .where('user.id = :id', { id })
            .getOne();
    }

    async setMcpTokenHash(id: string, hash: string | null): Promise<void> {
        await this.usersRepository.update({ id }, { mcpTokenHash: hash });
    }
}
