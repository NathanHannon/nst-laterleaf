import { ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

interface TurnstileSiteverifyResponse {
    success?: boolean;
    action?: string;
    hostname?: string;
    'error-codes'?: string[];
}

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const MAX_TOKEN_LENGTH = 2048;
const SITEVERIFY_TIMEOUT_MS = 10_000;

@Injectable()
export class TurnstileService {
    constructor(private readonly configService: ConfigService) {}

    private getSecret(): string {
        return (
            this.configService.get<string>('CF_TURNSTILE_SECRET_KEY') ||
            this.configService.get<string>('TURNSTILE_SECRET') ||
            ''
        ).trim();
    }

    private getExpectedHostnames(): Set<string> {
        const raw = this.configService.get<string>('TURNSTILE_HOSTNAMES') ?? '';
        return new Set(
            raw
                .split(',')
                .map((hostname) => hostname.trim())
                .filter(Boolean),
        );
    }

    async verify(
        token: unknown,
        expectedAction: string,
        clientIp?: string,
    ): Promise<void> {
        const secret = this.getSecret();
        const expectedHostnames = this.getExpectedHostnames();

        if (
            typeof token !== 'string' ||
            token.length === 0 ||
            token.length > MAX_TOKEN_LENGTH ||
            secret.length === 0 ||
            expectedHostnames.size === 0
        ) {
            throw new ForbiddenException('forbidden');
        }

        const params = new URLSearchParams({
            secret,
            response: token,
        });
        if (clientIp) {
            params.set('remoteip', clientIp);
        }

        let result: TurnstileSiteverifyResponse;
        try {
            const response = await fetch(SITEVERIFY_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS),
                body: params,
            });
            if (!response.ok) {
                throw new Error(`siteverify ${response.status}`);
            }
            result = (await response.json()) as TurnstileSiteverifyResponse;
        } catch {
            // Network error, non-2xx, or non-JSON body from siteverify. Fail closed.
            throw new ForbiddenException('forbidden');
        }

        if (
            result.success !== true ||
            result.action !== expectedAction ||
            typeof result.hostname !== 'string' ||
            !expectedHostnames.has(result.hostname)
        ) {
            throw new ForbiddenException('forbidden');
        }
    }
}
