import { createHash, randomBytes, timingSafeEqual } from 'crypto';

const TOKEN_PREFIX = 'll_mcp_';

export function hashMcpToken(rawToken: string): string {
    return createHash('sha256').update(rawToken).digest('hex');
}

export function generateMcpToken(userId: string): { token: string; hash: string } {
    const secret = randomBytes(32).toString('base64url');
    const token = `${TOKEN_PREFIX}${userId}.${secret}`;
    return { token, hash: hashMcpToken(token) };
}

export function parseMcpToken(rawToken: string): { userId: string } | null {
    if (!rawToken || !rawToken.startsWith(TOKEN_PREFIX)) return null;
    const body = rawToken.slice(TOKEN_PREFIX.length);
    const dotIndex = body.indexOf('.');
    if (dotIndex <= 0 || dotIndex === body.length - 1) return null;

    const userId = body.slice(0, dotIndex);
    const secret = body.slice(dotIndex + 1);
    if (!userId || secret.length < 16) return null;

    return { userId };
}

export function verifyMcpTokenHash(rawToken: string, storedHash: string | null | undefined): boolean {
    if (!rawToken || !storedHash) return false;
    const computed = Buffer.from(hashMcpToken(rawToken), 'utf8');
    const expected = Buffer.from(storedHash, 'utf8');
    if (computed.length !== expected.length) return false;
    return timingSafeEqual(computed, expected);
}
