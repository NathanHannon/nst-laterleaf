import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { WorkosWebhookController } from './workos-webhook.controller';

describe('WorkosWebhookController', () => {
    const originalEnv = process.env;

    let usersService: {
        findByAuthId: jest.Mock;
        create: jest.Mock;
        deleteById: jest.Mock;
    };
    let collectionsService: {
        create: jest.Mock;
        find: jest.Mock;
        deleteAllForUser: jest.Mock;
    };
    let articleCollectionsService: { deleteByCollectionIds: jest.Mock };
    let userArticlesService: { findAllForUser: jest.Mock; deleteAllForUser: jest.Mock };
    let userArticleTagsService: { deleteByUserArticleIds: jest.Mock };
    let extensionAuthService: { deleteAllForUser: jest.Mock };
    let controller: WorkosWebhookController;

    const createRequest = (payload: { event: string; data: unknown }) => ({
        rawBody: Buffer.from(JSON.stringify(payload)),
        headers: {
            'workos-signature': 't=1700000000000, v1=testsignature',
        },
    });

    beforeEach(() => {
        process.env = {
            ...originalEnv,
            WORKOS_WEBHOOK_SECRET: 'whsec_test_workos_secret',
        };

        usersService = {
            findByAuthId: jest.fn().mockResolvedValue(null),
            create: jest.fn().mockResolvedValue({ id: 'db-user-1', authId: 'user_01WORKOS' }),
            deleteById: jest.fn().mockResolvedValue(undefined),
        };
        collectionsService = {
            create: jest.fn().mockResolvedValue({ id: 'col-archive' }),
            find: jest.fn().mockResolvedValue([{ id: 'col-1' }]),
            deleteAllForUser: jest.fn().mockResolvedValue(undefined),
        };
        articleCollectionsService = {
            deleteByCollectionIds: jest.fn().mockResolvedValue(undefined),
        };
        userArticlesService = {
            findAllForUser: jest.fn().mockResolvedValue([{ id: 'ua-1' }]),
            deleteAllForUser: jest.fn().mockResolvedValue(undefined),
        };
        userArticleTagsService = {
            deleteByUserArticleIds: jest.fn().mockResolvedValue(undefined),
        };
        extensionAuthService = {
            deleteAllForUser: jest.fn().mockResolvedValue(undefined),
        };

        controller = new WorkosWebhookController(
            usersService as never,
            collectionsService as never,
            articleCollectionsService as never,
            userArticlesService as never,
            userArticleTagsService as never,
            extensionAuthService as never,
        );
    });

    afterEach(() => {
        process.env = originalEnv;
        jest.restoreAllMocks();
    });

    const invokeWithEvent = async (payload: { event: string; data: unknown }) => {
        jest.spyOn((controller as any).workos.webhooks, 'constructEvent').mockResolvedValue(payload);
        return controller.handleWorkosWebhooks(createRequest(payload) as never);
    };

    it('creates a local user and default Archive collection on user.created', async () => {
        await invokeWithEvent({
            event: 'user.created',
            data: { id: 'user_01WORKOS', email: 'reader@laterleaf.com' },
        });

        expect(usersService.findByAuthId).toHaveBeenCalledWith('user_01WORKOS');
        expect(usersService.create).toHaveBeenCalledWith({
            authId: 'user_01WORKOS',
            isPro: false,
        });
        expect(collectionsService.create).toHaveBeenCalledWith({
            name: 'Archive',
            description: 'A collection for your archived articles.',
            userId: 'db-user-1',
        });
    });

    it('skips duplicate user.created events', async () => {
        usersService.findByAuthId.mockResolvedValue({ id: 'db-user-1', authId: 'user_01WORKOS' });

        await invokeWithEvent({
            event: 'user.created',
            data: { id: 'user_01WORKOS' },
        });

        expect(usersService.create).not.toHaveBeenCalled();
        expect(collectionsService.create).not.toHaveBeenCalled();
    });

    it('cascades user data cleanup on user.deleted', async () => {
        usersService.findByAuthId.mockResolvedValue({ id: 'db-user-1', authId: 'user_01WORKOS' });

        await invokeWithEvent({
            event: 'user.deleted',
            data: { id: 'user_01WORKOS' },
        });

        expect(userArticleTagsService.deleteByUserArticleIds).toHaveBeenCalledWith(['ua-1']);
        expect(userArticlesService.deleteAllForUser).toHaveBeenCalledWith('db-user-1');
        expect(articleCollectionsService.deleteByCollectionIds).toHaveBeenCalledWith(['col-1']);
        expect(collectionsService.deleteAllForUser).toHaveBeenCalledWith('db-user-1');
        expect(extensionAuthService.deleteAllForUser).toHaveBeenCalledWith('db-user-1');
        expect(usersService.deleteById).toHaveBeenCalledWith('db-user-1');
    });

    it('rejects requests missing the WorkOS-Signature header', async () => {
        await expect(
            controller.handleWorkosWebhooks({
                rawBody: Buffer.from('{}'),
                headers: {},
            } as never),
        ).rejects.toThrow(BadRequestException);
    });

    it('rejects requests when signature verification fails', async () => {
        jest
            .spyOn((controller as any).workos.webhooks, 'constructEvent')
            .mockRejectedValue(new Error('Invalid signature'));

        await expect(
            controller.handleWorkosWebhooks(
                createRequest({ event: 'user.created', data: { id: 'user_1' } }) as never,
            ),
        ).rejects.toThrow(UnauthorizedException);
    });
});
