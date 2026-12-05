import {
    generateMcpToken,
    hashMcpToken,
    parseMcpToken,
    verifyMcpTokenHash,
} from './mcp-token.utils';

describe('mcp-token.utils', () => {
    it('generates, parses, and verifies a valid token', () => {
        const userId = 'a1b2c3d4-e5f6-4789-a012-3456789abcde';
        const { token, hash } = generateMcpToken(userId);

        expect(token.startsWith(`ll_mcp_${userId}.`)).toBe(true);
        expect(hash).toBe(hashMcpToken(token));
        expect(parseMcpToken(token)).toEqual({ userId });
        expect(verifyMcpTokenHash(token, hash)).toBe(true);
    });

    it('rejects tampered or revoked tokens', () => {
        const { token, hash } = generateMcpToken('user-123');
        expect(verifyMcpTokenHash(`${token}x`, hash)).toBe(false);
        expect(verifyMcpTokenHash(token, null)).toBe(false);
        expect(verifyMcpTokenHash(token, undefined)).toBe(false);
    });

    it('returns null for malformed token formats', () => {
        expect(parseMcpToken('')).toBeNull();
        expect(parseMcpToken('Bearer abc')).toBeNull();
        expect(parseMcpToken('ll_mcp_nodot')).toBeNull();
        expect(parseMcpToken('ll_mcp_user.short')).toBeNull();
    });
});
