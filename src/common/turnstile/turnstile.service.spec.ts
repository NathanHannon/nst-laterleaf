import { ForbiddenException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { TurnstileService } from './turnstile.service';

describe('TurnstileService', () => {
    const originalFetch = global.fetch;

    const createService = (env: Record<string, string | undefined>) => {
        const configService = {
            get: jest.fn((key: string) => env[key]),
        } as unknown as ConfigService;
        return new TurnstileService(configService);
    };

    afterEach(() => {
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    it('accepts a valid siteverify response matching action and hostname', async () => {
        const fetchMock = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                success: true,
                action: 'article-import',
                hostname: 'localhost',
            }),
        });
        global.fetch = fetchMock as unknown as typeof fetch;

        const service = createService({
            CF_TURNSTILE_SECRET_KEY: 'test-secret',
            TURNSTILE_HOSTNAMES: 'localhost, 127.0.0.1',
        });

        await expect(
            service.verify('valid-token', 'article-import', '127.0.0.1'),
        ).resolves.toBeUndefined();

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
        expect(init.method).toBe('POST');
        const body = init.body as URLSearchParams;
        expect(body.get('secret')).toBe('test-secret');
        expect(body.get('response')).toBe('valid-token');
        expect(body.get('remoteip')).toBe('127.0.0.1');
    });

    it('rejects when token is missing or too long', async () => {
        const service = createService({
            CF_TURNSTILE_SECRET_KEY: 'test-secret',
            TURNSTILE_HOSTNAMES: 'localhost',
        });

        await expect(service.verify('', 'article-import')).rejects.toThrow(ForbiddenException);
        await expect(service.verify(undefined, 'article-import')).rejects.toThrow(ForbiddenException);
        await expect(service.verify('a'.repeat(2049), 'article-import')).rejects.toThrow(ForbiddenException);
    });

    it('rejects when action or hostname does not match', async () => {
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                success: true,
                action: 'wrong-action',
                hostname: 'localhost',
            }),
        }) as unknown as typeof fetch;

        const service = createService({
            CF_TURNSTILE_SECRET_KEY: 'test-secret',
            TURNSTILE_HOSTNAMES: 'localhost',
        });

        await expect(service.verify('tok', 'article-import')).rejects.toThrow(ForbiddenException);

        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                success: true,
                action: 'article-import',
                hostname: 'evil.example.com',
            }),
        }) as unknown as typeof fetch;

        await expect(service.verify('tok', 'article-import')).rejects.toThrow(ForbiddenException);
    });

    it('fails closed on network or non-2xx siteverify error', async () => {
        global.fetch = jest.fn().mockResolvedValue({
            ok: false,
            status: 502,
        }) as unknown as typeof fetch;

        const service = createService({
            CF_TURNSTILE_SECRET_KEY: 'test-secret',
            TURNSTILE_HOSTNAMES: 'localhost',
        });

        await expect(service.verify('tok', 'article-import')).rejects.toThrow(ForbiddenException);
    });
});
