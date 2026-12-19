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
    clerkId: string;
    scopes: string[];
}

interface CachedOpaqueToken {
    clerkId: string;
    scopes: string[];
    expiresAtMs: number;
}

const OPAQUE_CACHE_TTL_MS = 60_000;
const OPAQUE_CACHE_MAX_ENTRIES = 1_000;
const AUTH_SERVER_METADATA_TTL_MS = 5 * 60_000;
const DEFAULT_SCOPES = ['openid', 'profile', 'email'];

@Injectable()
export class McpOAuthService {
    private readonly logger = new Logger(McpOAuthService.name);
    private readonly jwksClient: jwksRsa.JwksClient | null;
    private readonly clerkIssuer: string | null;
    private readonly clerkSecretKey: string | null;
    private readonly opaqueTokenCache = new Map<string, CachedOpaqueToken>();
    private cachedAuthServerMetadata: {
        data: Record<string, unknown>;
        expiresAtMs: number;
    } | null = null;

    constructor(private readonly configService: ConfigService) {
        const issuer = this.configService.get<string>('CLERK_ISSUER')?.trim().replace(/\/+$/, '');
        this.clerkIssuer = issuer || null;

        const jwksUri =
            this.configService.get<string>('CLERK_JWKS_URL')?.trim() ||
            (this.clerkIssuer ? `${this.clerkIssuer}/.well-known/jwks.json` : null);

        this.jwksClient = jwksUri
            ? jwksRsa({
                  jwksUri,
                  cache: true,
                  cacheMaxAge: 10 * 60_000,
                  rateLimit: true,
                  jwksRequestsPerMinute: 10,
              })
            : null;

        this.clerkSecretKey = this.configService.get<string>('CLERK_SECRET_KEY')?.trim() || null;
    }

    isOAuthConfigured(): boolean {
        return Boolean(this.clerkIssuer);
    }

    getClerkIssuer(): string | null {
        return this.clerkIssuer;
    }

    /**
     * Builds the RFC 9728 Protected Resource Metadata document for LaterLeaf's MCP endpoint.
     */
    buildProtectedResourceMetadata(endpointUrl: string): ProtectedResourceMetadata {
        return {
            resource: endpointUrl,
            authorization_servers: this.clerkIssuer ? [this.clerkIssuer] : [],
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
     * Proxies and caches Clerk's RFC 8414 Authorization Server Metadata for MCP clients
     * that probe `/.well-known/oauth-authorization-server` on the MCP server's origin.
     */
    async getAuthorizationServerMetadata(): Promise<Record<string, unknown> | null> {
        if (!this.clerkIssuer) {
            return null;
        }

        const now = Date.now();
        if (this.cachedAuthServerMetadata && this.cachedAuthServerMetadata.expiresAtMs > now) {
            return this.cachedAuthServerMetadata.data;
        }

        const url = `${this.clerkIssuer}/.well-known/oauth-authorization-server`;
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
                `Failed to fetch Clerk OAuth Authorization Server metadata from ${url}: ${
                    err instanceof Error ? err.message : String(err)
                }`,
            );
        }

        return this.cachedAuthServerMetadata?.data ?? null;
    }

    /**
     * Verifies a Clerk OAuth 2.1 Bearer token (either RS256 JWT or opaque `oat_...` token)
     * and returns the associated Clerk user ID (`user_...`).
     */
    async verifyAccessToken(rawToken: string): Promise<VerifiedOAuthToken | null> {
        if (!rawToken || !this.clerkIssuer) {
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
        if (!this.jwksClient) {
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

        try {
            const signingKey = await this.jwksClient.getSigningKey(header.kid);
            const publicKeyPem = signingKey.getPublicKey();
            const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
            const signature = Buffer.from(parts[2], 'base64url');

            const valid = cryptoVerify('RSA-SHA256', signingInput, publicKeyPem, signature);
            if (!valid) {
                return null;
            }
        } catch (err) {
            this.logger.debug(
                `JWT signature verification failed: ${err instanceof Error ? err.message : String(err)}`,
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
        if (this.clerkIssuer && iss !== this.clerkIssuer) {
            return null;
        }

        const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
        if (!sub) {
            return null;
        }

        const scopes = this.extractScopes(payload.scope ?? payload.scopes);
        return { clerkId: sub, scopes };
    }

    private async verifyOpaqueAccessToken(token: string): Promise<VerifiedOAuthToken | null> {
        const cacheKey = createHash('sha256').update(token).digest('hex');
        const now = Date.now();
        const cached = this.opaqueTokenCache.get(cacheKey);
        if (cached && cached.expiresAtMs > now) {
            return { clerkId: cached.clerkId, scopes: cached.scopes };
        }
        if (cached) {
            this.opaqueTokenCache.delete(cacheKey);
        }

        let verified: VerifiedOAuthToken | null = null;

        // Path 1: Clerk Backend API OAuth token verification (if CLERK_SECRET_KEY is configured).
        if (this.clerkSecretKey) {
            verified = await this.verifyViaClerkBackendApi(token);
        }

        // Path 2: Standard OIDC UserInfo endpoint on the Clerk issuer (requires no secret key).
        if (!verified && this.clerkIssuer) {
            verified = await this.verifyViaUserInfoEndpoint(token);
        }

        if (verified) {
            this.cacheOpaqueToken(cacheKey, verified, now + OPAQUE_CACHE_TTL_MS);
        }

        return verified;
    }

    private async verifyViaClerkBackendApi(token: string): Promise<VerifiedOAuthToken | null> {
        try {
            const response = await axios.post<Record<string, unknown>>(
                'https://api.clerk.com/v1/oauth_applications/access_tokens/verify',
                { access_token: token },
                {
                    headers: {
                        Authorization: `Bearer ${this.clerkSecretKey}`,
                        'Content-Type': 'application/json',
                    },
                    timeout: 5_000,
                    validateStatus: (status) => status >= 200 && status < 500,
                },
            );

            if (response.status !== 200 || !response.data) {
                return null;
            }

            if (response.data.revoked === true || response.data.expired === true) {
                return null;
            }

            const subject =
                (typeof response.data.subject === 'string' && response.data.subject) ||
                (typeof response.data.user_id === 'string' && response.data.user_id) ||
                (typeof response.data.sub === 'string' && response.data.sub) ||
                '';

            if (!subject) {
                return null;
            }

            return {
                clerkId: subject,
                scopes: this.extractScopes(response.data.scopes ?? response.data.scope),
            };
        } catch (err) {
            this.logger.debug(
                `Clerk Backend API OAuth token verify failed: ${
                    err instanceof Error ? err.message : String(err)
                }`,
            );
            return null;
        }
    }

    private async verifyViaUserInfoEndpoint(token: string): Promise<VerifiedOAuthToken | null> {
        try {
            const response = await axios.get<Record<string, unknown>>(
                `${this.clerkIssuer}/oauth/userinfo`,
                {
                    headers: {
                        Authorization: `Bearer ${token}`,
                    },
                    timeout: 5_000,
                    validateStatus: (status) => status >= 200 && status < 500,
                },
            );

            if (response.status !== 200 || !response.data) {
                return null;
            }

            const clerkId =
                (typeof response.data.user_id === 'string' && response.data.user_id) ||
                (typeof response.data.sub === 'string' && response.data.sub) ||
                '';

            if (!clerkId) {
                return null;
            }

            return { clerkId, scopes: DEFAULT_SCOPES };
        } catch (err) {
            this.logger.debug(
                `Clerk OAuth userinfo verification failed: ${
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
            clerkId: verified.clerkId,
            scopes: verified.scopes,
            expiresAtMs,
        });
    }
}
