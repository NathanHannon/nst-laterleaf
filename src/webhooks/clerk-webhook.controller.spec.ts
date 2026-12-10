import { ClerkWebhookController } from './clerk-webhook.controller';

describe('ClerkWebhookController billing sync', () => {
    const originalEnv = process.env;

    let usersService: { updateAll: jest.Mock; findByClerkId: jest.Mock; create: jest.Mock; deleteById: jest.Mock };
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
            CLERK_PRO_PLAN_SLUG: 'pro',
        };

        usersService = {
            updateAll: jest.fn().mockResolvedValue({ count: 1 }),
            findByClerkId: jest.fn(),
            create: jest.fn(),
            deleteById: jest.fn(),
        };

        controller = new ClerkWebhookController(
            usersService as never,
            {} as never,
            {} as never,
            {} as never,
            {} as never,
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

    it('activates Pro and writes subscription status and expiration on subscriptionItem.active', async () => {
        const periodEndMs = Date.now() + 30 * 24 * 60 * 60 * 1000;

        await invokeWithPayload({
            type: 'subscriptionItem.active',
            data: {
                payer: { user_id: 'user_abc123' },
                status: 'active',
                period_end: periodEndMs,
                plan: { id: 'cplan_1', slug: 'pro', name: 'Pro' },
            },
        });

        expect(usersService.updateAll).toHaveBeenCalledWith(
            {
                isPro: true,
                subscriptionStatus: 'active',
                subscriptionExpiration: new Date(periodEndMs),
            },
            { clerkId: 'user_abc123' },
        );
    });

    it('deactivates Pro on subscriptionItem.expired', async () => {
        const periodEndMs = Date.now() - 60_000;

        await invokeWithPayload({
            type: 'subscriptionItem.expired',
            data: {
                payer: { user_id: 'user_abc123' },
                status: 'expired',
                period_end: periodEndMs,
                plan: { id: 'cplan_1', slug: 'pro', name: 'Pro' },
            },
        });

        expect(usersService.updateAll).toHaveBeenCalledWith(
            {
                isPro: false,
                subscriptionStatus: 'inactive',
                subscriptionExpiration: new Date(periodEndMs),
            },
            { clerkId: 'user_abc123' },
        );
    });

    it('keeps Pro access until period_end on subscriptionItem.canceled', async () => {
        const periodEndMs = Date.now() + 7 * 24 * 60 * 60 * 1000;

        await invokeWithPayload({
            type: 'subscriptionItem.canceled',
            data: {
                payer: { user_id: 'user_abc123' },
                status: 'canceled',
                period_end: periodEndMs,
                plan: { id: 'cplan_1', slug: 'pro', name: 'Pro' },
            },
        });

        expect(usersService.updateAll).toHaveBeenCalledWith(
            {
                isPro: true,
                subscriptionStatus: 'canceled',
                subscriptionExpiration: new Date(periodEndMs),
            },
            { clerkId: 'user_abc123' },
        );
    });

    it('does not update DB when payer.user_id is missing and payer_id is a cpayer_ ID', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

        await invokeWithPayload({
            type: 'subscriptionItem.active',
            data: {
                payer_id: 'cpayer_999',
                status: 'active',
                plan: { slug: 'pro' },
            },
        });

        expect(usersService.updateAll).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalled();
    });

    it('warns when updateAll matches 0 local users', async () => {
        usersService.updateAll.mockResolvedValueOnce({ count: 0 });
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

        await invokeWithPayload({
            type: 'subscriptionItem.active',
            data: {
                payer: { user_id: 'user_missing' },
                status: 'active',
                plan: { slug: 'pro' },
            },
        });

        expect(usersService.updateAll).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
            'Clerk billing webhook matched 0 local users; subscription status not updated.',
            expect.objectContaining({ clerkUserId: 'user_missing' }),
        );
    });
});
