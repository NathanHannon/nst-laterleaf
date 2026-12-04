import { createHmac, timingSafeEqual } from 'crypto';

const LOCAL_PREFIX = 'save+';

export function signNewsletterToken(userId: string, secret: string): string {
    const payload = Buffer.from(userId, 'utf8').toString('base64url');
    // 16-char base64url HMAC (~96 bits) keeps email local-part cleanly under RFC 5321's 64-char limit
    const sig = createHmac('sha256', secret).update(`nl:${payload}`).digest('base64url').slice(0, 16);
    return `${payload}.${sig}`;
}

export function buildNewsletterAddress(userId: string, domain: string, secret: string): string {
    const cleanDomain = domain.trim().replace(/^@/, '') || 'in.laterleaf.com';
    return `${LOCAL_PREFIX}${signNewsletterToken(userId, secret)}@${cleanDomain}`;
}

export function extractUserIdFromNewsletterRecipient(recipient: string | undefined, secret: string): string | null {
    if (!recipient) return null;
    const match = recipient.match(/<([^>]+)>/) || [null, recipient.trim()];
    const email = (match[1] || '').trim();
    const atIdx = email.indexOf('@');
    if (atIdx <= 0) return null;

    const localPart = email.slice(0, atIdx);
    if (!localPart.toLowerCase().startsWith(LOCAL_PREFIX)) return null;

    const token = localPart.slice(LOCAL_PREFIX.length);
    const parts = token.split('.');
    if (parts.length !== 2) return null;

    const [payload, receivedSig] = parts;
    if (!payload || !receivedSig) return null;

    const expectedSig = createHmac('sha256', secret).update(`nl:${payload}`).digest('base64url').slice(0, 16);
    const a = Buffer.from(receivedSig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
        return null;
    }

    try {
        const userId = Buffer.from(payload, 'base64url').toString('utf8');
        return userId || null;
    } catch {
        return null;
    }
}

export function stripHtmlToPlainText(html: string): string {
    return html
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/\s+/g, ' ')
        .trim();
}
