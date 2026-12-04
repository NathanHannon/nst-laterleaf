import {
    buildNewsletterAddress,
    extractUserIdFromNewsletterRecipient,
    stripHtmlToPlainText,
} from './newsletter-inbox.utils';

describe('newsletter-inbox.utils', () => {
    const secret = 'test-newsletter-secret';
    const domain = 'in.laterleaf.com';

    it('builds and verifies a personal newsletter address under RFC 5321 limits', () => {
        const userId = '550e8400-e29b-41d4-a716-446655440000';
        const address = buildNewsletterAddress(userId, domain, secret);
        expect(address.endsWith(`@${domain}`)).toBe(true);
        expect(address.split('@')[0].length).toBeLessThanOrEqual(70);
        expect(extractUserIdFromNewsletterRecipient(address, secret)).toBe(userId);
        expect(extractUserIdFromNewsletterRecipient(`LaterLeaf <${address}>`, secret)).toBe(userId);
    });

    it('rejects tampered or invalid recipient addresses', () => {
        const address = buildNewsletterAddress('user-123', domain, secret);
        expect(extractUserIdFromNewsletterRecipient(address, 'wrong-secret')).toBeNull();
        expect(extractUserIdFromNewsletterRecipient(`x${address}`, secret)).toBeNull();
        expect(extractUserIdFromNewsletterRecipient('hello@in.laterleaf.com', secret)).toBeNull();
    });

    it('strips HTML tags and style/script blocks cleanly', () => {
        const text = stripHtmlToPlainText('<style>body{color:red}</style><h1>Issue #42</h1><p>Hello &amp; welcome!</p>');
        expect(text).toBe('Issue #42 Hello & welcome!');
    });
});
