import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, LessThan, Repository } from 'typeorm';
import { ExtensionAuthToken } from './entities/extension-auth-token.entity';
import { UsersService } from '../users/users.service';
import type { AuthUserProfile } from './interfaces/auth-user-profile.interface';
import type { User } from '../users/entities/user.entity';

export const EXTENSION_TOKEN_PREFIX = 'll_ext_';
const EXTENSION_CODE_PREFIX = 'll_ext_code_';
const EXCHANGE_CODE_TTL_MS = 2 * 60 * 1000; // 2 minutes
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function hashSecret(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

export function verifyHash(rawValue: string, storedHash: string | null | undefined): boolean {
    if (!rawValue || !storedHash) return false;
    const computed = Buffer.from(hashSecret(rawValue), 'utf8');
    const stored = Buffer.from(storedHash, 'utf8');
    if (computed.length !== stored.length) return false;
    return timingSafeEqual(computed, stored);
}

export function parseExtensionToken(rawToken: string): { tokenId: string } | null {
    if (!rawToken || !rawToken.startsWith(EXTENSION_TOKEN_PREFIX)) return null;
    const body = rawToken.slice(EXTENSION_TOKEN_PREFIX.length);
    const dotIdx = body.indexOf('.');
    if (dotIdx <= 0 || dotIdx === body.length - 1) return null;
    const tokenId = body.slice(0, dotIdx);
    if (!UUID_REGEX.test(tokenId)) return null;
    return { tokenId };
}

@Injectable()
export class ExtensionAuthService {
    constructor(
        @InjectRepository(ExtensionAuthToken)
        private readonly tokensRepository: Repository<ExtensionAuthToken>,
        private readonly usersService: UsersService,
    ) { }

    async createExchangeCode(
        authId: string,
        label = 'Browser Extension',
    ): Promise<{ code: string; expiresAt: string }> {
        const user = await this.usersService.findOrProvisionByAuthId(authId);

        // Opportunistically clean up expired, unredeemed codes for this user.
        await this.tokensRepository
            .delete({
                userId: user.id,
                tokenHash: IsNull(),
                codeExpiresAt: LessThan(new Date()),
            })
            .catch(() => undefined);

        const code = `${EXTENSION_CODE_PREFIX}${randomBytes(32).toString('hex')}`;
        const codeHash = hashSecret(code);
        const expiresAt = new Date(Date.now() + EXCHANGE_CODE_TTL_MS);

        const record = this.tokensRepository.create({
            userId: user.id,
            codeHash,
            codeExpiresAt: expiresAt,
            tokenHash: null,
            label: label.slice(0, 120),
            revokedAt: null,
        });
        await this.tokensRepository.save(record);

        return { code, expiresAt: expiresAt.toISOString() };
    }

    async exchangeCodeForToken(code: string): Promise<{
        token: string;
        user: {
            id: string;
            authId: string;
            preferredAppearance?: string;
            preferredTheme?: string;
        };
    }> {
        const trimmed = code?.trim();
        if (!trimmed || !trimmed.startsWith(EXTENSION_CODE_PREFIX)) {
            throw new UnauthorizedException('Invalid extension authorization code.');
        }

        const codeHash = hashSecret(trimmed);
        const pending = await this.tokensRepository.findOne({
            where: {
                codeHash,
                tokenHash: IsNull(),
                revokedAt: IsNull(),
            },
        });

        if (!pending || !pending.codeExpiresAt || pending.codeExpiresAt.getTime() <= Date.now()) {
            throw new UnauthorizedException('Extension authorization code is invalid or expired.');
        }

        const rawToken = `${EXTENSION_TOKEN_PREFIX}${pending.id}.${randomBytes(32).toString('hex')}`;
        const tokenHash = hashSecret(rawToken);
        const now = new Date();

        // Atomic single-use redemption: only succeeds if the code hasn't been consumed yet.
        const updateResult = await this.tokensRepository
            .createQueryBuilder()
            .update(ExtensionAuthToken)
            .set({
                tokenHash,
                codeHash: null,
                codeExpiresAt: null,
                lastUsedAt: now,
            })
            .where('id = :id', { id: pending.id })
            .andWhere('code_hash = :codeHash', { codeHash })
            .andWhere('token_hash IS NULL')
            .andWhere('revoked_at IS NULL')
            .andWhere('code_expires_at > :now', { now })
            .execute();

        if (!updateResult.affected) {
            throw new UnauthorizedException('Extension authorization code has already been used or expired.');
        }

        const user = await this.usersService.findById(pending.userId);
        if (!user) {
            throw new UnauthorizedException('User account not found.');
        }

        return {
            token: rawToken,
            user: {
                id: user.id,
                authId: user.authId,
                preferredAppearance: user.preferredAppearance,
                preferredTheme: user.preferredTheme,
            },
        };
    }

    async verifyExtensionToken(rawToken: string): Promise<{
        profile: AuthUserProfile;
        user: User;
    } | null> {
        const parsed = parseExtensionToken(rawToken);
        if (!parsed) return null;

        const session = await this.tokensRepository.findOne({
            where: {
                id: parsed.tokenId,
                revokedAt: IsNull(),
            },
        });

        if (!session || !verifyHash(rawToken, session.tokenHash)) {
            return null;
        }

        const user = await this.usersService.findById(session.userId);
        if (!user) {
            return null;
        }

        // Best-effort last-used timestamp update (non-blocking).
        void this.tokensRepository
            .update({ id: session.id }, { lastUsedAt: new Date() })
            .catch(() => undefined);

        const profile: AuthUserProfile = {
            id: user.authId,
            authId: user.authId,
            isExtensionToken: true,
            extensionTokenId: session.id,
            rawToken: {
                sub: user.authId,
                tokenType: 'extension',
                tokenId: session.id,
            },
        };

        return { profile, user };
    }

    async revokeTokenById(tokenId: string): Promise<void> {
        await this.tokensRepository.update(
            { id: tokenId, revokedAt: IsNull() },
            { revokedAt: new Date() },
        );
    }

    async revokeAllForAuthId(authId: string): Promise<number> {
        const user = await this.usersService.findByAuthId(authId);
        if (!user) return 0;
        const result = await this.tokensRepository.update(
            { userId: user.id, revokedAt: IsNull() },
            { revokedAt: new Date() },
        );
        return result.affected ?? 0;
    }

    async deleteAllForUser(userId: string): Promise<void> {
        await this.tokensRepository.delete({ userId });
    }
}
