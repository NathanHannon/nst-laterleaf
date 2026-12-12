import { UnauthorizedException } from '@nestjs/common';
import {
    EXTENSION_TOKEN_PREFIX,
    ExtensionAuthService,
    hashSecret,
    parseExtensionToken,
} from './extension-auth.service';

describe('ExtensionAuthService', () => {
    const tokenRowId = '11111111-2222-4333-8444-555555555555';
    const dbUser = {
        id: 'db-user-1',
        authId: 'user_01WORKOS',
        preferredAppearance: 'dark',
        preferredTheme: 'sepia',
    };

    let tokensRepository: {
        delete: jest.Mock;
        create: jest.Mock;
        save: jest.Mock;
        findOne: jest.Mock;
        update: jest.Mock;
        createQueryBuilder: jest.Mock;
    };
    let usersService: {
        findOrProvisionByAuthId: jest.Mock;
        findById: jest.Mock;
        findByAuthId: jest.Mock;
    };
    let service: ExtensionAuthService;

    beforeEach(() => {
        tokensRepository = {
            delete: jest.fn().mockResolvedValue({ affected: 0 }),
            create: jest.fn((data) => ({ id: tokenRowId, ...data })),
            save: jest.fn(async (data) => data),
            findOne: jest.fn(),
            update: jest.fn().mockResolvedValue({ affected: 1 }),
            createQueryBuilder: jest.fn(),
        };
        usersService = {
            findOrProvisionByAuthId: jest.fn().mockResolvedValue(dbUser),
            findById: jest.fn().mockResolvedValue(dbUser),
            findByAuthId: jest.fn().mockResolvedValue(dbUser),
        };

        service = new ExtensionAuthService(tokensRepository as never, usersService as never);
    });

    it('creates a short-lived hashed exchange code for a provisioned user', async () => {
        const result = await service.createExchangeCode('user_01WORKOS', 'Chrome Extension');

        expect(usersService.findOrProvisionByAuthId).toHaveBeenCalledWith('user_01WORKOS');
        expect(result.code).toMatch(/^ll_ext_code_[a-f0-9]{64}$/);
        expect(new Date(result.expiresAt).getTime()).toBeGreaterThan(Date.now());
        expect(tokensRepository.save).toHaveBeenCalledWith(
            expect.objectContaining({
                userId: 'db-user-1',
                codeHash: hashSecret(result.code),
                tokenHash: null,
                label: 'Chrome Extension',
            }),
        );
    });

    it('exchanges a valid one-time code atomically for a revocable extension token', async () => {
        const validCode = 'll_ext_code_' + 'a'.repeat(64);
        tokensRepository.findOne.mockResolvedValue({
            id: tokenRowId,
            userId: 'db-user-1',
            codeHash: hashSecret(validCode),
            codeExpiresAt: new Date(Date.now() + 60_000),
            tokenHash: null,
            revokedAt: null,
        });

        const execute = jest.fn().mockResolvedValue({ affected: 1 });
        const qb = {
            update: jest.fn().mockReturnThis(),
            set: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            andWhere: jest.fn().mockReturnThis(),
            execute,
        };
        tokensRepository.createQueryBuilder.mockReturnValue(qb);

        const exchanged = await service.exchangeCodeForToken(validCode);

        expect(exchanged.token.startsWith(`${EXTENSION_TOKEN_PREFIX}${tokenRowId}.`)).toBe(true);
        expect(parseExtensionToken(exchanged.token)).toEqual({ tokenId: tokenRowId });
        expect(exchanged.user).toEqual(dbUser);
        expect(qb.set).toHaveBeenCalledWith(
            expect.objectContaining({
                tokenHash: hashSecret(exchanged.token),
                codeHash: null,
                codeExpiresAt: null,
            }),
        );
    });

    it('rejects expired or already-redeemed exchange codes', async () => {
        const expiredCode = 'll_ext_code_' + 'b'.repeat(64);
        tokensRepository.findOne.mockResolvedValue({
            id: tokenRowId,
            userId: 'db-user-1',
            codeHash: hashSecret(expiredCode),
            codeExpiresAt: new Date(Date.now() - 1_000),
            tokenHash: null,
            revokedAt: null,
        });

        await expect(service.exchangeCodeForToken(expiredCode)).rejects.toThrow(
            UnauthorizedException,
        );
    });

    it('verifies a valid extension token and returns an AuthUserProfile', async () => {
        const rawToken = `${EXTENSION_TOKEN_PREFIX}${tokenRowId}.${'c'.repeat(64)}`;
        tokensRepository.findOne.mockResolvedValue({
            id: tokenRowId,
            userId: 'db-user-1',
            tokenHash: hashSecret(rawToken),
            revokedAt: null,
        });

        const verified = await service.verifyExtensionToken(rawToken);

        expect(verified).not.toBeNull();
        expect(verified?.profile).toEqual(
            expect.objectContaining({
                id: 'user_01WORKOS',
                authId: 'user_01WORKOS',
                isExtensionToken: true,
                extensionTokenId: tokenRowId,
            }),
        );
    });

    it('rejects tokens with mismatched secret hashes', async () => {
        const realToken = `${EXTENSION_TOKEN_PREFIX}${tokenRowId}.${'c'.repeat(64)}`;
        const wrongToken = `${EXTENSION_TOKEN_PREFIX}${tokenRowId}.${'d'.repeat(64)}`;
        tokensRepository.findOne.mockResolvedValue({
            id: tokenRowId,
            userId: 'db-user-1',
            tokenHash: hashSecret(realToken),
            revokedAt: null,
        });

        await expect(service.verifyExtensionToken(wrongToken)).resolves.toBeNull();
    });
});
