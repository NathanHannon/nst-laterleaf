import { timingSafeEqual } from 'crypto';
import {
    BadRequestException,
    Controller,
    Get,
    HttpCode,
    HttpStatus,
    Logger,
    NotFoundException,
    Post,
    Req,
    ServiceUnavailableException,
    UnauthorizedException,
    UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { ClerkAuthGuard } from '../auth/guards/clerk-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { ClerkUserProfile } from '../auth/interfaces/clerk-user-profile.interface';
import { UsersService } from '../users/users.service';
import type { SubscriptionStatus } from '../users/entities/user.entity';

const UUID_REGEX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RevenueCatEvent {
    environment: 'SANDBOX' | 'PRODUCTION';
    event: {
        app_user_id: string;
        type: string;
        subscriber?: RevenueCatV1Subscriber;
    };
}

interface RevenueCatV1Entitlement {
    expires_date?: string | null;
    product_identifier?: string;
    unsubscribe_detected_at?: string | null;
}

interface RevenueCatV1Subscription {
    expires_date?: string | null;
    unsubscribe_detected_at?: string | null;
}

interface RevenueCatV1Subscriber {
    management_url?: string | null;
    entitlements?: Record<string, RevenueCatV1Entitlement>;
    subscriptions?: Record<string, RevenueCatV1Subscription>;
}

interface RevenueCatV2ActiveEntitlement {
    entitlement_id: string;
    expires_at: number | null;
}

interface RevenueCatV2Subscription {
    id: string;
    status?: string;
    auto_renewal_status?: string;
    current_period_ends_at?: number | null;
    management_url?: string | null;
}

interface ComputedSubscriptionState {
    isPro: boolean;
    subscriptionStatus: SubscriptionStatus;
    subscriptionExpiration?: Date;
}

/**
 * RevenueCat subscription webhook (`POST /webhooks/revenuecat`, verified via a
 * shared-secret Authorization header) plus the authenticated customer-portal
 * endpoint (`GET /portal`).
 *
 * Uses RevenueCat REST API v2 natively (auto-discovering project_id and
 * entitlement lookup_key if needed) with fallback support for legacy v1 keys.
 *
 * Subscribers are keyed by LaterLeaf's internal `users.id` UUID so billing
 * remains completely independent of the authentication provider, with an
 * automatic fallback to `users.clerk_id` for legacy mobile app user IDs.
 */
@Controller()
export class RevenuecatWebhookController {
    private readonly logger = new Logger(RevenuecatWebhookController.name);
    private readonly expectedAuthHeader: string;
    private readonly rcApiSecret: string;
    private cachedProjectId: string | null = null;
    private cachedProEntitlementInternalId: string | null = null;

    constructor(private readonly usersService: UsersService) {
        this.expectedAuthHeader =
            process.env.REVENUECAT_WEBHOOK_AUTH_HEADER ??
            process.env.REVENUECAT_WEBHOOK_AUTH ??
            '';
        this.rcApiSecret =
            process.env.REVENUECAT_SECRET_API_KEY ??
            process.env.REVENUECAT_API_KEY ??
            '';
        if (!this.expectedAuthHeader || !this.rcApiSecret) {
            this.logger.warn(
                'RevenueCat secrets are not set; RevenueCat webhook and portal endpoints are disabled.',
            );
        }
    }

    private isValidAuthHeader(received: string | undefined): boolean {
        if (!this.expectedAuthHeader || !received) return false;
        const a = Buffer.from(received);
        const b = Buffer.from(this.expectedAuthHeader);
        return a.length === b.length && timingSafeEqual(a, b);
    }

    private rcHeaders(): Record<string, string> {
        return {
            Authorization: `Bearer ${this.rcApiSecret}`,
            'Content-Type': 'application/json',
        };
    }

    private async resolveV2ProjectId(): Promise<string> {
        const configured = process.env.REVENUECAT_PROJECT_ID?.trim();
        if (configured) return configured;
        if (this.cachedProjectId) return this.cachedProjectId;

        const response = await fetch('https://api.revenuecat.com/v2/projects', {
            headers: this.rcHeaders(),
        });

        if (!response.ok) {
            const errorBody = await response.text();
            throw new Error(`RevenueCat v2 projects error ${response.status}: ${errorBody}`);
        }

        const data = (await response.json()) as { items?: Array<{ id: string }> };
        const projectId = data.items?.[0]?.id;
        if (!projectId) {
            throw new Error(
                'No RevenueCat projects found for this API key. Set REVENUECAT_PROJECT_ID explicitly.',
            );
        }

        this.cachedProjectId = projectId;
        return projectId;
    }

    private async resolveV2ProEntitlementInternalId(projectId: string): Promise<string> {
        const configuredKey = (process.env.REVENUECAT_PRO_ENTITLEMENT_ID ?? 'pro_access').trim();
        if (configuredKey.startsWith('entl')) {
            return configuredKey;
        }
        if (this.cachedProEntitlementInternalId) {
            return this.cachedProEntitlementInternalId;
        }

        const response = await fetch(
            `https://api.revenuecat.com/v2/projects/${encodeURIComponent(projectId)}/entitlements`,
            { headers: this.rcHeaders() },
        );

        if (!response.ok) {
            const errorBody = await response.text();
            throw new Error(`RevenueCat v2 entitlements error ${response.status}: ${errorBody}`);
        }

        const data = (await response.json()) as {
            items?: Array<{ id: string; lookup_key: string }>;
        };
        const match = data.items?.find(
            (item) => item.lookup_key === configuredKey || item.id === configuredKey,
        );
        if (!match) {
            throw new Error(
                `RevenueCat entitlement '${configuredKey}' was not found in project '${projectId}'.`,
            );
        }

        this.cachedProEntitlementInternalId = match.id;
        return match.id;
    }

    private computeStateFromV1Subscriber(subscriber: RevenueCatV1Subscriber): ComputedSubscriptionState {
        const proEntitlementId = process.env.REVENUECAT_PRO_ENTITLEMENT_ID ?? 'pro_access';
        const proEntitlement = subscriber.entitlements?.[proEntitlementId];
        const productId = proEntitlement?.product_identifier;
        const underlyingSubscription = productId
            ? subscriber.subscriptions?.[productId]
            : undefined;

        const subscriptionExpiration = proEntitlement?.expires_date
            ? new Date(proEntitlement.expires_date)
            : undefined;
        const isPro = Boolean(
            proEntitlement &&
                (proEntitlement.expires_date === null ||
                    (subscriptionExpiration && subscriptionExpiration.getTime() > Date.now())),
        );
        const isCanceled = Boolean(
            proEntitlement?.unsubscribe_detected_at ||
                underlyingSubscription?.unsubscribe_detected_at,
        );
        const subscriptionStatus: SubscriptionStatus = isPro
            ? isCanceled
                ? 'canceled'
                : 'active'
            : 'inactive';

        return { isPro, subscriptionStatus, subscriptionExpiration };
    }

    private async fetchSubscriptionStateV2(
        appUserId: string,
    ): Promise<ComputedSubscriptionState | null> {
        const projectId = await this.resolveV2ProjectId();
        const proEntitlementInternalId = await this.resolveV2ProEntitlementInternalId(projectId);
        const encodedProject = encodeURIComponent(projectId);
        const encodedCustomer = encodeURIComponent(appUserId);

        const [entitlementsRes, subscriptionsRes] = await Promise.all([
            fetch(
                `https://api.revenuecat.com/v2/projects/${encodedProject}/customers/${encodedCustomer}/active_entitlements`,
                { headers: this.rcHeaders() },
            ),
            fetch(
                `https://api.revenuecat.com/v2/projects/${encodedProject}/customers/${encodedCustomer}/subscriptions`,
                { headers: this.rcHeaders() },
            ),
        ]);

        if (entitlementsRes.status === 404) {
            return null;
        }
        if (!entitlementsRes.ok) {
            const errorBody = await entitlementsRes.text();
            throw new Error(`RevenueCat v2 active_entitlements error ${entitlementsRes.status}: ${errorBody}`);
        }

        const entitlementsData = (await entitlementsRes.json()) as {
            items?: RevenueCatV2ActiveEntitlement[];
        };
        const proEntitlement = entitlementsData.items?.find(
            (e) => e.entitlement_id === proEntitlementInternalId,
        );

        const subscriptionExpiration =
            proEntitlement?.expires_at != null ? new Date(proEntitlement.expires_at) : undefined;
        const isPro = Boolean(
            proEntitlement &&
                (proEntitlement.expires_at === null ||
                    (subscriptionExpiration && subscriptionExpiration.getTime() > Date.now())),
        );

        let isCanceled = false;
        if (isPro && subscriptionsRes.ok) {
            const subsData = (await subscriptionsRes.json()) as {
                items?: RevenueCatV2Subscription[];
            };
            const activeSubs = (subsData.items ?? []).filter(
                (s) => s.status === 'active' || s.status === 'trialing',
            );
            isCanceled =
                activeSubs.length > 0 &&
                activeSubs.every((s) => s.auto_renewal_status === 'will_not_renew');
        }

        const subscriptionStatus: SubscriptionStatus = isPro
            ? isCanceled
                ? 'canceled'
                : 'active'
            : 'inactive';

        return { isPro, subscriptionStatus, subscriptionExpiration };
    }

    private async fetchV1Subscriber(appUserId: string): Promise<RevenueCatV1Subscriber | null> {
        const rcResponse = await fetch(
            `https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(appUserId)}`,
            { headers: this.rcHeaders() },
        );

        if (!rcResponse.ok) {
            if (rcResponse.status === 404) {
                return null;
            }
            const errorBody = await rcResponse.text();
            throw new Error(`RevenueCat v1 API Error ${rcResponse.status}: ${errorBody}`);
        }

        const data = (await rcResponse.json()) as { subscriber?: RevenueCatV1Subscriber };
        return data.subscriber ?? null;
    }

    private async fetchManagementUrlV2(appUserId: string): Promise<string | null> {
        const projectId = await this.resolveV2ProjectId();
        const encodedProject = encodeURIComponent(projectId);
        const encodedCustomer = encodeURIComponent(appUserId);

        const subsRes = await fetch(
            `https://api.revenuecat.com/v2/projects/${encodedProject}/customers/${encodedCustomer}/subscriptions`,
            { headers: this.rcHeaders() },
        );

        if (subsRes.status === 404) {
            return null;
        }
        if (!subsRes.ok) {
            const errorBody = await subsRes.text();
            throw new Error(`RevenueCat v2 subscriptions error ${subsRes.status}: ${errorBody}`);
        }

        const subsData = (await subsRes.json()) as { items?: RevenueCatV2Subscription[] };
        const items = subsData.items ?? [];
        if (items.length === 0) {
            return null;
        }

        const preferredSub =
            items.find((s) => s.status === 'active' || s.status === 'trialing') ?? items[0];

        // Prefer v2 authenticated management URL (gives one-click Web Billing portal access)
        const authUrlRes = await fetch(
            `https://api.revenuecat.com/v2/projects/${encodedProject}/subscriptions/${encodeURIComponent(preferredSub.id)}/authenticated_management_url`,
            { headers: this.rcHeaders() },
        );

        if (authUrlRes.ok) {
            const authUrlData = (await authUrlRes.json()) as { management_url?: string | null };
            if (authUrlData.management_url) {
                return authUrlData.management_url;
            }
        }

        return preferredSub.management_url ?? null;
    }

    private async updateUserSubscription(
        appUserId: string,
        update: ComputedSubscriptionState,
    ): Promise<number> {
        if (UUID_REGEX.test(appUserId)) {
            const byId = await this.usersService.updateAll(update, { id: appUserId });
            if (byId.count > 0) {
                return byId.count;
            }
        }

        const byClerkId = await this.usersService.updateAll(update, { clerkId: appUserId });
        return byClerkId.count;
    }

    @Post('webhooks/revenuecat')
    @HttpCode(HttpStatus.OK)
    async handleRevenueCatWebhooks(@Req() req: Request): Promise<string> {
        const receivedAuthHeader = req.headers['authorization'];
        if (!this.isValidAuthHeader(receivedAuthHeader)) {
            this.logger.warn('Rejected unauthorized RevenueCat webhook request.');
            throw new UnauthorizedException('Unauthorized webhook request.');
        }

        const payload = req.body as RevenueCatEvent | undefined;
        if (!payload?.event?.app_user_id) {
            throw new BadRequestException('Invalid RevenueCat webhook payload.');
        }

        const startTime = Date.now();
        this.logger.log(`Webhook received: ${payload.event.type} (${payload.environment})`);

        try {
            const appUserId = payload.event.app_user_id;
            let state: ComputedSubscriptionState | null = null;

            if (payload.event.subscriber) {
                state = this.computeStateFromV1Subscriber(payload.event.subscriber);
            } else {
                try {
                    state = await this.fetchSubscriptionStateV2(appUserId);
                } catch (v2Error) {
                    const msg = (v2Error as Error).message || '';
                    // Fallback to v1 only if the configured key is a legacy v1 secret key
                    if (msg.includes('401') || msg.includes('403')) {
                        const v1Subscriber = await this.fetchV1Subscriber(appUserId);
                        state = v1Subscriber ? this.computeStateFromV1Subscriber(v1Subscriber) : null;
                    } else {
                        throw v2Error;
                    }
                }
            }

            if (!state) {
                this.logger.warn(
                    `Subscriber with app_user_id '${appUserId}' not found in RevenueCat (${payload.environment}). Ignoring event.`,
                );
                return 'Subscriber not found, ignoring.';
            }

            const count = await this.updateUserSubscription(appUserId, state);

            if (count === 0) {
                this.logger.warn(
                    `RevenueCat webhook matched 0 local users for app_user_id '${appUserId}'.`,
                );
            } else {
                this.logger.log(
                    `Synced RevenueCat subscription for '${appUserId}' (isPro=${state.isPro}, status=${state.subscriptionStatus}) in ${Date.now() - startTime}ms.`,
                );
            }

            return 'Webhook processed successfully.';
        } catch (err) {
            const error = err as Error;
            this.logger.error(
                `RevenueCat webhook failed after ${Date.now() - startTime}ms: ${error.message}`,
            );
            throw new BadRequestException(`Webhook processing failed: ${error.message}`);
        }
    }

    @UseGuards(ClerkAuthGuard)
    @Get('portal')
    async createPortalSession(@CurrentUser() user: ClerkUserProfile): Promise<{ url: string }> {
        if (!this.rcApiSecret) {
            throw new ServiceUnavailableException('RevenueCat portal is not configured.');
        }

        const dbUser = await this.usersService.findByClerkId(user.clerkId);
        const candidateIds = [dbUser?.id, user.clerkId].filter((id): id is string => Boolean(id));

        for (const candidateId of candidateIds) {
            try {
                const v2Url = await this.fetchManagementUrlV2(candidateId);
                if (v2Url) {
                    return { url: v2Url };
                }
            } catch (v2Error) {
                const msg = (v2Error as Error).message || '';
                if (msg.includes('401') || msg.includes('403')) {
                    const v1Subscriber = await this.fetchV1Subscriber(candidateId);
                    if (v1Subscriber?.management_url) {
                        return { url: v1Subscriber.management_url };
                    }
                } else {
                    throw v2Error;
                }
            }
        }

        throw new NotFoundException('No active subscription management URL found for this account.');
    }
}
