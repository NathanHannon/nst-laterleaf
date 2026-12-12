import { NotFoundException } from '@nestjs/common';
import { RevenuecatWebhookController } from './revenuecat-webhook.controller';

describe('RevenuecatWebhookController', () => {
    const originalEnv = process.env;
    const internalUserId = '11111111-2222-4333-8444-555555555555';
    let usersService: { updateAll: jest.Mock; findByClerkId: jest.Mock };

    beforeEach(() => {
        process.env = {
            ...originalEnv,
            REVENUECAT_WEBHOOK_AUTH: 'Bearer test-secret',
            REVENUECAT_API_KEY: 'sk_test_rc_v2',
            REVENUECAT_PROJECT_ID: 'proj_test_123',
            REVENUECAT_PRO_ENTITLEMENT_ID: 'pro_access',
        };
        delete process.env.REVENUECAT_WEBHOOK_AUTH_HEADER;
        delete process.env.REVENUECAT_SECRET_API_KEY;

        usersService = {
            updateAll: jest.fn().mockResolvedValue({ count: 1 }),
            findByClerkId: jest.fn().mockResolvedValue({ id: internalUserId, clerkId: 'user_clerk_1' }),
        };
    });

    afterEach(() => {
        process.env = originalEnv;
        jest.restoreAllMocks();
    });

    it('updates by internal users.id UUID when app_user_id is a UUID (inline subscriber payload)', async () => {
        const controller = new RevenuecatWebhookController(usersService as never);
        const futureIso = new Date(Date.now() + 86_400_000).toISOString();

        await controller.handleRevenueCatWebhooks({
            headers: { authorization: 'Bearer test-secret' },
            body: {
                environment: 'PRODUCTION',
                event: {
                    app_user_id: internalUserId,
                    type: 'INITIAL_PURCHASE',
                    subscriber: {
                        entitlements: {
                            pro_access: {
                                expires_date: futureIso,
                                product_identifier: 'laterleaf_pro_monthly',
                            },
                        },
                        subscriptions: {
                            laterleaf_pro_monthly: {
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
            { id: internalUserId },
        );
    });

    it('falls back to clerkId for legacy non-UUID app_user_ids', async () => {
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

    it('uses RevenueCat REST API v2 to resolve entitlements and detect canceled auto-renewal', async () => {
        const controller = new RevenuecatWebhookController(usersService as never);
        const futureMs = Date.now() + 86_400_000;

        jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
            const url = String(input);
            if (url.endsWith('/entitlements')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        items: [{ id: 'entl_pro_123', lookup_key: 'pro_access' }],
                    }),
                } as Response;
            }
            if (url.endsWith('/active_entitlements')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        items: [{ entitlement_id: 'entl_pro_123', expires_at: futureMs }],
                    }),
                } as Response;
            }
            if (url.endsWith('/subscriptions')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        items: [
                            {
                                id: 'sub_123',
                                status: 'active',
                                auto_renewal_status: 'will_not_renew',
                            },
                        ],
                    }),
                } as Response;
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        await controller.handleRevenueCatWebhooks({
            headers: { authorization: 'Bearer test-secret' },
            body: {
                environment: 'SANDBOX',
                event: {
                    app_user_id: internalUserId,
                    type: 'CANCELLATION',
                },
            },
        } as never);

        expect(usersService.updateAll).toHaveBeenCalledWith(
            {
                isPro: true,
                subscriptionStatus: 'canceled',
                subscriptionExpiration: new Date(futureMs),
            },
            { id: internalUserId },
        );
    });

    it('sets isPro to false and subscriptionStatus to inactive when entitlement is missing', async () => {
        const controller = new RevenuecatWebhookController(usersService as never);

        await controller.handleRevenueCatWebhooks({
            headers: { authorization: 'Bearer test-secret' },
            body: {
                environment: 'PRODUCTION',
                event: {
                    app_user_id: internalUserId,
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
            { id: internalUserId },
        );
    });

    it('returns authenticated management_url from RevenueCat v2 for GET /portal', async () => {
        const controller = new RevenuecatWebhookController(usersService as never);
        jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
            const url = String(input);
            if (url.endsWith(`/customers/${encodeURIComponent(internalUserId)}/subscriptions`)) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        items: [
                            {
                                id: 'sub_abc',
                                status: 'active',
                                management_url: 'https://billing.revenuecat.com/fallback',
                            },
                        ],
                    }),
                } as Response;
            }
            if (url.endsWith('/subscriptions/sub_abc/authenticated_management_url')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        management_url: 'https://billing.revenuecat.com/manage/sub_abc?token=xyz',
                    }),
                } as Response;
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const result = await controller.createPortalSession({
            id: 'user_clerk_1',
            clerkId: 'user_clerk_1',
            rawToken: {},
        });

        expect(result).toEqual({
            url: 'https://billing.revenuecat.com/manage/sub_abc?token=xyz',
        });
    });

    it('throws NotFoundException from GET /portal when user has no active RevenueCat subscriptions', async () => {
        const controller = new RevenuecatWebhookController(usersService as never);
        jest.spyOn(global, 'fetch').mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ items: [] }),
        } as Response);

        await expect(
            controller.createPortalSession({
                id: 'user_clerk_1',
                clerkId: 'user_clerk_1',
                rawToken: {},
            }),
        ).rejects.toThrow(NotFoundException);
    });
});
