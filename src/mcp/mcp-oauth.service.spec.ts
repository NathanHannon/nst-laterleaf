import { generateKeyPairSync, sign as cryptoSign } from 'crypto';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { McpOAuthService } from './mcp-oauth.service';

jest.mock('axios');
jest.mock('jwks-rsa', () => ({
    __esModule: true,
    default: jest.fn(() => ({
        getSigningKey: jest.fn(),
    })),
}));
const mockedAxios = axios as jest.Mocked<typeof axios>;

function createConfigService(values: Record<string, string | undefined>): ConfigService {
    return {
        get: (key: string) => values[key],
    } as unknown as ConfigService;
}

function signTestJwt(
    privateKeyPem: string,
    header: Record<string, unknown>,
    payload: Record<string, unknown>,
): string {
    const h = Buffer.from(JSON.stringify(header)).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = cryptoSign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKeyPem).toString('base64url');
    return `${h}.${p}.${sig}`;
}

describe('McpOAuthService', () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('builds RFC 9728 protected resource metadata and WWW-Authenticate header', () => {
        const service = new McpOAuthService(
            createConfigService({
                CLERK_ISSUER: 'https://clerk.laterleaf.com/',
            }),
        );

        expect(service.isOAuthConfigured()).toBe(true);
        expect(service.buildProtectedResourceMetadata('https://api.laterleaf.com/api/v1/mcp')).toEqual({
            resource: 'https://api.laterleaf.com/api/v1/mcp',
            authorization_servers: ['https://clerk.laterleaf.com'],
            bearer_methods_supported: ['header'],
            scopes_supported: ['openid', 'profile', 'email'],
            resource_name: 'LaterLeaf MCP Server',
            resource_documentation: 'https://api.laterleaf.com/api/v1/mcp/skill.md',
        });

        expect(service.buildWwwAuthenticateHeader('https://api.laterleaf.com')).toBe(
            'Bearer realm="LaterLeaf MCP", resource_metadata="https://api.laterleaf.com/.well-known/oauth-protected-resource/api/v1/mcp", scope="openid profile email"',
        );

        expect(
            service.buildWwwAuthenticateHeader('https://api.laterleaf.com/', {
                code: 'invalid_token',
                description: 'Token expired',
            }),
        ).toContain('error="invalid_token", error_description="Token expired"');
    });

    it('verifies a valid RS256 JWT OAuth access token locally via JWKS', async () => {
        const service = new McpOAuthService(
            createConfigService({
                CLERK_ISSUER: 'https://clerk.laterleaf.com',
                CLERK_JWKS_URL: 'https://clerk.laterleaf.com/.well-known/jwks.json',
            }),
        );

        (service as unknown as { jwksClient: unknown }).jwksClient = {
            getSigningKey: jest.fn().mockResolvedValue({
                getPublicKey: () => publicKey,
            }),
        };

        const now = Math.floor(Date.now() / 1000);
        const jwt = signTestJwt(
            privateKey,
            { alg: 'RS256', typ: 'at+jwt', kid: 'kid_1' },
            {
                iss: 'https://clerk.laterleaf.com',
                sub: 'user_2abc123',
                exp: now + 300,
                scope: 'openid profile email',
            },
        );

        const result = await service.verifyAccessToken(jwt);
        expect(result).toEqual({
            clerkId: 'user_2abc123',
            scopes: ['openid', 'profile', 'email'],
        });
        expect(mockedAxios.get).not.toHaveBeenCalled();
    });

    it('rejects expired or wrong-issuer JWTs', async () => {
        const service = new McpOAuthService(
            createConfigService({
                CLERK_ISSUER: 'https://clerk.laterleaf.com',
                CLERK_JWKS_URL: 'https://clerk.laterleaf.com/.well-known/jwks.json',
            }),
        );

        (service as unknown as { jwksClient: unknown }).jwksClient = {
            getSigningKey: jest.fn().mockResolvedValue({
                getPublicKey: () => publicKey,
            }),
        };
        mockedAxios.get.mockResolvedValue({ status: 401, data: {} } as never);

        const now = Math.floor(Date.now() / 1000);
        const expiredJwt = signTestJwt(
            privateKey,
            { alg: 'RS256', kid: 'kid_1' },
            { iss: 'https://clerk.laterleaf.com', sub: 'user_1', exp: now - 10 },
        );
        const wrongIssJwt = signTestJwt(
            privateKey,
            { alg: 'RS256', kid: 'kid_1' },
            { iss: 'https://evil.example.com', sub: 'user_1', exp: now + 300 },
        );

        expect(await service.verifyAccessToken(expiredJwt)).toBeNull();
        expect(await service.verifyAccessToken(wrongIssJwt)).toBeNull();
    });

    it('verifies opaque Clerk OAuth tokens via userinfo endpoint and caches the result', async () => {
        const service = new McpOAuthService(
            createConfigService({
                CLERK_ISSUER: 'https://clerk.laterleaf.com',
            }),
        );

        mockedAxios.get.mockResolvedValueOnce({
            status: 200,
            data: { user_id: 'user_opaque_99', sub: 'user_opaque_99' },
        } as never);

        const first = await service.verifyAccessToken('oat_test_opaque_token_value');
        const second = await service.verifyAccessToken('oat_test_opaque_token_value');

        expect(first).toEqual({
            clerkId: 'user_opaque_99',
            scopes: ['openid', 'profile', 'email'],
        });
        expect(second).toEqual(first);
        expect(mockedAxios.get).toHaveBeenCalledTimes(1);
        expect(mockedAxios.get).toHaveBeenCalledWith(
            'https://clerk.laterleaf.com/oauth/userinfo',
            expect.objectContaining({
                headers: { Authorization: 'Bearer oat_test_opaque_token_value' },
            }),
        );
    });

    it('verifies opaque tokens via Clerk Backend API when CLERK_SECRET_KEY is configured', async () => {
        const service = new McpOAuthService(
            createConfigService({
                CLERK_ISSUER: 'https://clerk.laterleaf.com',
                CLERK_SECRET_KEY: 'sk_live_test_secret',
            }),
        );

        mockedAxios.post.mockResolvedValueOnce({
            status: 200,
            data: {
                subject: 'user_backend_42',
                scopes: ['openid', 'email'],
                revoked: false,
                expired: false,
            },
        } as never);

        const result = await service.verifyAccessToken('oat_backend_token');
        expect(result).toEqual({
            clerkId: 'user_backend_42',
            scopes: ['openid', 'email'],
        });
        expect(mockedAxios.post).toHaveBeenCalledWith(
            'https://api.clerk.com/v1/oauth_applications/access_tokens/verify',
            { access_token: 'oat_backend_token' },
            expect.objectContaining({
                headers: expect.objectContaining({
                    Authorization: 'Bearer sk_live_test_secret',
                }),
            }),
        );
    });
});
