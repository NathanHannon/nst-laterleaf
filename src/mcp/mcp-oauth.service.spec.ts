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

describe('McpOAuthService (WorkOS AuthKit)', () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('normalizes WORKOS_AUTHKIT_DOMAIN and builds RFC 9728 metadata and WWW-Authenticate header', () => {
        const service = new McpOAuthService(
            createConfigService({
                WORKOS_AUTHKIT_DOMAIN: 'auth.laterleaf.com/',
            }),
        );

        expect(service.isOAuthConfigured()).toBe(true);
        expect(service.getAuthKitIssuer()).toBe('https://auth.laterleaf.com');
        expect(service.buildProtectedResourceMetadata('https://api.laterleaf.com/api/v1/mcp')).toEqual({
            resource: 'https://api.laterleaf.com/api/v1/mcp',
            authorization_servers: ['https://auth.laterleaf.com'],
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

    it('verifies a valid RS256 WorkOS AuthKit JWT locally via JWKS', async () => {
        const service = new McpOAuthService(
            createConfigService({
                WORKOS_ISSUER: 'https://auth.laterleaf.com',
                WORKOS_CLIENT_ID: 'client_123',
            }),
        );

        (service as unknown as { jwksClients: unknown[] }).jwksClients = [
            {
                getSigningKey: jest.fn().mockResolvedValue({
                    getPublicKey: () => publicKey,
                }),
            },
        ];

        const now = Math.floor(Date.now() / 1000);
        const jwt = signTestJwt(
            privateKey,
            { alg: 'RS256', typ: 'at+jwt', kid: 'kid_wos_1' },
            {
                iss: 'https://auth.laterleaf.com',
                sub: 'user_01WORKOSABC',
                exp: now + 300,
                scope: 'openid profile email',
            },
        );

        const result = await service.verifyAccessToken(jwt);
        expect(result).toEqual({
            authId: 'user_01WORKOSABC',
            scopes: ['openid', 'profile', 'email'],
        });
        expect(mockedAxios.get).not.toHaveBeenCalled();
    });

    it('rejects expired or wrong-issuer JWTs', async () => {
        const service = new McpOAuthService(
            createConfigService({
                WORKOS_AUTHKIT_DOMAIN: 'https://auth.laterleaf.com',
            }),
        );

        (service as unknown as { jwksClients: unknown[] }).jwksClients = [
            {
                getSigningKey: jest.fn().mockResolvedValue({
                    getPublicKey: () => publicKey,
                }),
            },
        ];
        mockedAxios.get.mockResolvedValue({ status: 401, data: {} } as never);

        const now = Math.floor(Date.now() / 1000);
        const expiredJwt = signTestJwt(
            privateKey,
            { alg: 'RS256', kid: 'kid_1' },
            { iss: 'https://auth.laterleaf.com', sub: 'user_1', exp: now - 10 },
        );
        const wrongIssJwt = signTestJwt(
            privateKey,
            { alg: 'RS256', kid: 'kid_1' },
            { iss: 'https://evil.example.com', sub: 'user_1', exp: now + 300 },
        );

        expect(await service.verifyAccessToken(expiredJwt)).toBeNull();
        expect(await service.verifyAccessToken(wrongIssJwt)).toBeNull();
    });

    it('verifies opaque tokens via WorkOS AuthKit /oauth2/userinfo and caches the result', async () => {
        const service = new McpOAuthService(
            createConfigService({
                WORKOS_AUTHKIT_DOMAIN: 'https://auth.laterleaf.com',
            }),
        );

        mockedAxios.get.mockResolvedValueOnce({
            status: 200,
            data: { sub: 'user_01OPAQUE99' },
        } as never);

        const first = await service.verifyAccessToken('wos_opaque_token_value');
        const second = await service.verifyAccessToken('wos_opaque_token_value');

        expect(first).toEqual({
            authId: 'user_01OPAQUE99',
            scopes: ['openid', 'profile', 'email'],
        });
        expect(second).toEqual(first);
        expect(mockedAxios.get).toHaveBeenCalledTimes(1);
        expect(mockedAxios.get).toHaveBeenCalledWith(
            'https://auth.laterleaf.com/oauth2/userinfo',
            expect.objectContaining({
                headers: { Authorization: 'Bearer wos_opaque_token_value' },
            }),
        );
    });
});
