import { createHash, verify as cryptoVerify } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import jwksRsa from 'jwks-rsa';

export interface ProtectedResourceMetadata {
    resource: string;
    authorization_servers: string[];
    bearer_methods_supported: string[];
    scopes_supported: string[];
    resource_name: string;
    resource_documentation: string;
}

export interface VerifiedOAuthToken {
    authId: string;
    scopes: string[];
}

interface CachedOpaqueToken {
    authId: string;
    scopes: string[];
    expiresAtMs: number;
}

const OPAQUE_CACHE_TTL_MS = 60_000;
const OPAQUE_CACHE_MAX_ENTRIES = 1_000;
const AUTH_SERVER_METADATA_TTL_MS = 5 * 60_000;
const DEFAULT_SCOPES = ['openid', 'profile', 'email'];

function normalizeOrigin(raw: string | undefined): string | null {
    const trimmed = raw?.trim();
    if (!trimmed) return null;
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    return withProto.replace(/\/+$/, '');
}

@Injectable()
export class McpOAuthService {
    private readonly logger = new Logger(McpOAuthService.name);
    private readonly authkitIssuer: string | null;
    private readonly jwksClients: jwksRsa.JwksClient[];
    private readonly opaqueTokenCache = new Map<string, CachedOpaqueToken>();
    private cachedAuthServerMetadata: {
        data: Record<string, unknown>;
        expiresAtMs: number;
    } | null = null;

    constructor(private readonly configService: ConfigService) {
        // Prefer explicit WORKOS_AUTHKIT_DOMAIN, falling back to WORKOS_ISSUER
        // (e.g. https://auth.laterleaf.com or https://<project>.authkit.app).
        this.authkitIssuer =
            normalizeOrigin(this.configService.get<string>('WORKOS_AUTHKIT_DOMAIN')) ||
            normalizeOrigin(this.configService.get<string>('WORKOS_ISSUER'));

        const jwksUris = new Set<string>();
        const oauthJwksOverride = this.configService.get<string>('WORKOS_OAUTH_JWKS_URL')?.trim();
        if (oauthJwksOverride) {
            jwksUris.add(oauthJwksOverride);
        } else if (this.authkitIssuer) {
            // WorkOS AuthKit OAuth 2.1 / MCP tokens are signed by <authkitDomain>/oauth2/jwks.
            jwksUris.add(`${this.authkitIssuer}/oauth2/jwks`);
        }

        // Also include the standard WorkOS SSO JWKS URI as a fallback for WorkOS AuthKit JWTs.
        const configuredJwks = this.configService.get<string>('WORKOS_JWKS_URL')?.trim();
        const clientId = this.configService.get<string>('WORKOS_CLIENT_ID')?.trim();
        const ssoJwksUri =
            configuredJwks || (clientId ? `https://api.workos.com/sso/jwks/${clientId}` : null);
        if (ssoJwksUri) {
            jwksUris.add(ssoJwksUri);
        }

        this.jwksClients = Array.from(jwksUris).map((jwksUri) =>
            jwksRsa({
                jwksUri,
                cache: true,
                cacheMaxAge: 10 * 60_000,
                rateLimit: true,
                jwksRequestsPerMinute: 10,
            }),
        );
    }

    isOAuthConfigured(): boolean {
        return Boolean(this.authkitIssuer);
    }

    getAuthKitIssuer(): string | null {
        return this.authkitIssuer;
    }

    /**
     * Builds the RFC 9728 Protected Resource Metadata document for LaterLeaf's MCP endpoint.
     */
    buildProtectedResourceMetadata(endpointUrl: string): ProtectedResourceMetadata {
        return {
            resource: endpointUrl,
            authorization_servers: this.authkitIssuer ? [this.authkitIssuer] : [],
            bearer_methods_supported: ['header'],
            scopes_supported: DEFAULT_SCOPES,
            resource_name: 'LaterLeaf MCP Server',
            resource_documentation: `${endpointUrl}/skill.md`,
        };
    }

    /**
     * Builds the RFC 9728 / RFC 6750 WWW-Authenticate challenge header for 401 responses.
     */
    buildWwwAuthenticateHeader(
        originUrl: string,
        error?: { code: 'invalid_token' | 'insufficient_scope'; description: string },
    ): string {
        const cleanOrigin = originUrl.replace(/\/+$/, '');
        const metadataUrl = `${cleanOrigin}/.well-known/oauth-protected-resource/api/v1/mcp`;
        const parts = [
            `Bearer realm="LaterLeaf MCP"`,
            `resource_metadata="${metadataUrl}"`,
            `scope="${DEFAULT_SCOPES.join(' ')}"`,
        ];
        if (error) {
            const safeDesc = error.description.replace(/"/g, "'");
            parts.push(`error="${error.code}"`);
            parts.push(`error_description="${safeDesc}"`);
        }
        return parts.join(', ');
    }

    /**
     * Proxies and caches WorkOS AuthKit's RFC 8414 Authorization Server Metadata for MCP
     * clients that probe `/.well-known/oauth-authorization-server` on the MCP server's origin.
     */
    async getAuthorizationServerMetadata(): Promise<Record<string, unknown> | null> {
        if (!this.authkitIssuer) {
            return null;
        }

        const now = Date.now();
        if (this.cachedAuthServerMetadata && this.cachedAuthServerMetadata.expiresAtMs > now) {
            return this.cachedAuthServerMetadata.data;
        }

        const url = `${this.authkitIssuer}/.well-known/oauth-authorization-server`;
        try {
            const response = await axios.get<Record<string, unknown>>(url, { timeout: 5_000 });
            if (response.data && typeof response.data === 'object') {
                this.cachedAuthServerMetadata = {
                    data: response.data,
                    expiresAtMs: now + AUTH_SERVER_METADATA_TTL_MS,
                };
                return response.data;
            }
        } catch (err) {
            this.logger.warn(
                `Failed to fetch WorkOS AuthKit OAuth metadata from ${url}: ${
                    err instanceof Error ? err.message : String(err)
                }`,
            );
        }

        return this.cachedAuthServerMetadata?.data ?? null;
    }

    /**
     * Verifies a WorkOS AuthKit OAuth 2.1 Bearer token (RS256 JWT or opaque token)
     * and returns the associated WorkOS user ID (`user_...`).
     */
    async verifyAccessToken(rawToken: string): Promise<VerifiedOAuthToken | null> {
        if (!rawToken || !this.authkitIssuer) {
            return null;
        }

        if (this.looksLikeJwt(rawToken)) {
            const jwtResult = await this.verifyJwtAccessToken(rawToken);
            if (jwtResult) {
                return jwtResult;
            }
        }

        return this.verifyOpaqueAccessToken(rawToken);
    }

    private looksLikeJwt(token: string): boolean {
        const parts = token.split('.');
        return parts.length === 3 && parts.every((p) => p.length > 0);
    }

    private async verifyJwtAccessToken(token: string): Promise<VerifiedOAuthToken | null> {
        if (this.jwksClients.length === 0) {
            return null;
        }

        const parts = token.split('.');
        if (parts.length !== 3) return null;

        let header: { alg?: string; kid?: string };
        let payload: Record<string, unknown>;
        try {
            header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
            payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        } catch {
            return null;
        }

        if (header.alg !== 'RS256' || !header.kid) {
            return null;
        }

        const publicKeyPem = await this.resolvePublicKey(header.kid);
        if (!publicKeyPem) {
            return null;
        }

        try {
            const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
            const signature = Buffer.from(parts[2], 'base64url');
            const valid = cryptoVerify('RSA-SHA256', signingInput, publicKeyPem, signature);
            if (!valid) {
                return null;
            }
        } catch (err) {
            this.logger.debug(
                `WorkOS JWT signature verification failed: ${
                    err instanceof Error ? err.message : String(err)
                }`,
            );
            return null;
        }

        const nowSeconds = Math.floor(Date.now() / 1000);
        if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) {
            return null;
        }
        if (typeof payload.nbf === 'number' && payload.nbf > nowSeconds + 30) {
            return null;
        }

        const iss = typeof payload.iss === 'string' ? payload.iss.replace(/\/+$/, '') : '';
        if (this.authkitIssuer && iss !== this.authkitIssuer) {
            return null;
        }

        const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
        if (!sub) {
            return null;
        }

        const scopes = this.extractScopes(payload.scope ?? payload.scopes);
        return { authId: sub, scopes };
    }

    private async resolvePublicKey(kid: string): Promise<string | null> {
        for (const client of this.jwksClients) {
            try {
                const signingKey = await client.getSigningKey(kid);
                const pem = signingKey.getPublicKey();
                if (pem) {
                    return pem;
                }
            } catch {
                // Try the next configured JWKS endpoint (e.g. /oauth2/jwks -> /sso/jwks).
            }
        }
        return null;
    }

    private async verifyOpaqueAccessToken(token: string): Promise<VerifiedOAuthToken | null> {
        if (!this.authkitIssuer) {
            return null;
        }

        const cacheKey = createHash('sha256').update(token).digest('hex');
        const now = Date.now();
        const cached = this.opaqueTokenCache.get(cacheKey);
        if (cached && cached.expiresAtMs > now) {
            return { authId: cached.authId, scopes: cached.scopes };
        }
        if (cached) {
            this.opaqueTokenCache.delete(cacheKey);
        }

        try {
            const response = await axios.get<Record<string, unknown>>(
                `${this.authkitIssuer}/oauth2/userinfo`,
                {
                    headers: { Authorization: `Bearer ${token}` },
                    timeout: 5_000,
                    validateStatus: (status) => status >= 200 && status < 500,
                },
            );

            if (response.status !== 200 || !response.data) {
                return null;
            }

            const authId =
                (typeof response.data.sub === 'string' && response.data.sub) ||
                (typeof response.data.user_id === 'string' && response.data.user_id) ||
                '';

            if (!authId) {
                return null;
            }

            const verified: VerifiedOAuthToken = { authId, scopes: DEFAULT_SCOPES };
            this.cacheOpaqueToken(cacheKey, verified, now + OPAQUE_CACHE_TTL_MS);
            return verified;
        } catch (err) {
            this.logger.debug(
                `WorkOS AuthKit userinfo verification failed: ${
                    err instanceof Error ? err.message : String(err)
                }`,
            );
            return null;
        }
    }

    private extractScopes(raw: unknown): string[] {
        if (Array.isArray(raw)) {
            return raw.filter((s): s is string => typeof s === 'string' && s.length > 0);
        }
        if (typeof raw === 'string') {
            return raw
                .split(/\s+/)
                .map((s) => s.trim())
                .filter(Boolean);
        }
        return [];
    }

    private cacheOpaqueToken(
        cacheKey: string,
        verified: VerifiedOAuthToken,
        expiresAtMs: number,
    ): void {
        if (this.opaqueTokenCache.size >= OPAQUE_CACHE_MAX_ENTRIES) {
            const oldestKey = this.opaqueTokenCache.keys().next().value;
            if (oldestKey) {
                this.opaqueTokenCache.delete(oldestKey);
            }
        }
        this.opaqueTokenCache.set(cacheKey, {
            authId: verified.authId,
            scopes: verified.scopes,
            expiresAtMs,
        });
    }
}
