import { ClerkWebhookController } from './clerk-webhook.controller';

describe('ClerkWebhookController user lifecycle', () => {
    const originalEnv = process.env;

    let usersService: {
        updateAll: jest.Mock;
        findByClerkId: jest.Mock;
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
    let controller: ClerkWebhookController;

    const createRequest = (payload: { type: string; data: unknown }) => ({
        rawBody: Buffer.from(JSON.stringify(payload)),
        headers: {
            'svix-id': 'msg_123',
            'svix-timestamp': '1700000000',
            'svix-signature': 'v1,test',
        },
    });

    beforeEach(() => {
        process.env = {
            ...originalEnv,
            CLERK_WEBHOOK_SECRET: 'whsec_dGVzdHNlY3JldGtleTEyMzQ1Njc4OTA=',
        };

        usersService = {
            updateAll: jest.fn().mockResolvedValue({ count: 1 }),
            findByClerkId: jest.fn().mockResolvedValue(null),
            create: jest.fn().mockResolvedValue({ id: 'db-user-1', clerkId: 'user_abc123' }),
            deleteById: jest.fn().mockResolvedValue(undefined),
        };
        collectionsService = {
            create: jest.fn().mockResolvedValue({ id: 'archive-col' }),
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

        controller = new ClerkWebhookController(
            usersService as never,
            collectionsService as never,
            articleCollectionsService as never,
            userArticlesService as never,
            userArticleTagsService as never,
        );
    });

    afterEach(() => {
        process.env = originalEnv;
        jest.restoreAllMocks();
    });

    const invokeWithPayload = async (payload: { type: string; data: unknown }) => {
        jest.spyOn((controller as any).webhook, 'verify').mockReturnValue(payload);
        return controller.handleClerkWebhooks(createRequest(payload) as never);
    };

    it('provisions a local user and default Archive collection on user.created', async () => {
        await invokeWithPayload({
            type: 'user.created',
            data: { id: 'user_abc123' },
        });

        expect(usersService.create).toHaveBeenCalledWith({
            clerkId: 'user_abc123',
            isPro: false,
        });
        expect(collectionsService.create).toHaveBeenCalledWith({
            name: 'Archive',
            description: 'A collection for your archived articles.',
            userId: 'db-user-1',
        });
    });

    it('cascades cleanup on user.deleted', async () => {
        usersService.findByClerkId.mockResolvedValue({ id: 'db-user-1', clerkId: 'user_abc123' });

        await invokeWithPayload({
            type: 'user.deleted',
            data: { id: 'user_abc123', deleted: true },
        });

        expect(userArticleTagsService.deleteByUserArticleIds).toHaveBeenCalledWith(['ua-1']);
        expect(userArticlesService.deleteAllForUser).toHaveBeenCalledWith('db-user-1');
        expect(articleCollectionsService.deleteByCollectionIds).toHaveBeenCalledWith(['col-1']);
        expect(collectionsService.deleteAllForUser).toHaveBeenCalledWith('db-user-1');
        expect(usersService.deleteById).toHaveBeenCalledWith('db-user-1');
    });

    it('ignores Clerk billing events because RevenueCat is the sole billing source of truth', async () => {
        await invokeWithPayload({
            type: 'subscriptionItem.active',
            data: {
                payer: { user_id: 'user_abc123' },
                status: 'active',
                plan: { id: 'cplan_1', slug: 'pro', name: 'Pro' },
            },
        });

        expect(usersService.updateAll).not.toHaveBeenCalled();
    });
});
