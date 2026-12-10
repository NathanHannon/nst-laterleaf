import { RevenuecatWebhookController } from './revenuecat-webhook.controller';

describe('RevenuecatWebhookController', () => {
    const originalEnv = process.env;
    let usersService: { updateAll: jest.Mock };

    beforeEach(() => {
        process.env = {
            ...originalEnv,
            REVENUECAT_WEBHOOK_AUTH: 'Bearer test-secret',
            REVENUECAT_API_KEY: 'sk_test_rc',
        };
        delete process.env.REVENUECAT_WEBHOOK_AUTH_HEADER;
        delete process.env.REVENUECAT_SECRET_API_KEY;

        usersService = {
            updateAll: jest.fn().mockResolvedValue({ count: 1 }),
        };
    });

    afterEach(() => {
        process.env = originalEnv;
        jest.restoreAllMocks();
    });

    it('updates isPro, subscriptionStatus, and subscriptionExpiration for an active entitlement using REVENUECAT_WEBHOOK_AUTH fallback', async () => {
        const controller = new RevenuecatWebhookController(usersService as never);
        const futureIso = new Date(Date.now() + 86_400_000).toISOString();

        await controller.handleRevenueCatWebhooks({
            headers: { authorization: 'Bearer test-secret' },
            body: {
                environment: 'PRODUCTION',
                event: {
                    app_user_id: 'user_rc_1',
                    type: 'RENEWAL',
                    subscriber: {
                        entitlements: {
                            pro_access: {
                                expires_date: futureIso,
                                unsubscribe_detected_at: null,
                            },
                        },
                    },
                },
            },
        } as never);

        expect(usersService.updateAll).toHaveBeenCalledWith(
            {
                isPro: true,
                subscriptionStatus: 'active',
                subscriptionExpiration: new Date(futureIso),
            },
            { clerkId: 'user_rc_1' },
        );
    });

    it('sets isPro to boolean false and subscriptionStatus to inactive when entitlement is missing', async () => {
        const controller = new RevenuecatWebhookController(usersService as never);

        await controller.handleRevenueCatWebhooks({
            headers: { authorization: 'Bearer test-secret' },
            body: {
                environment: 'PRODUCTION',
                event: {
                    app_user_id: 'user_rc_2',
                    type: 'EXPIRATION',
                    subscriber: {
                        entitlements: {},
                    },
                },
            },
        } as never);

        expect(usersService.updateAll).toHaveBeenCalledWith(
            {
                isPro: false,
                subscriptionStatus: 'inactive',
                subscriptionExpiration: undefined,
            },
            { clerkId: 'user_rc_2' },
        );
    });

    it('marks canceled while still unexpired when unsubscribe_detected_at is present', async () => {
        const controller = new RevenuecatWebhookController(usersService as never);
        const futureIso = new Date(Date.now() + 86_400_000).toISOString();

        await controller.handleRevenueCatWebhooks({
            headers: { authorization: 'Bearer test-secret' },
            body: {
                environment: 'PRODUCTION',
                event: {
                    app_user_id: 'user_rc_3',
                    type: 'CANCELLATION',
                    subscriber: {
                        entitlements: {
                            pro_access: {
                                expires_date: futureIso,
                                unsubscribe_detected_at: new Date().toISOString(),
                            },
                        },
                    },
                },
            },
        } as never);

        expect(usersService.updateAll).toHaveBeenCalledWith(
            {
                isPro: true,
                subscriptionStatus: 'canceled',
                subscriptionExpiration: new Date(futureIso),
            },
            { clerkId: 'user_rc_3' },
        );
    });
});
