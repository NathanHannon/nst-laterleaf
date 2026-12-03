import { buildPodcastRssXml, escapeXml, signPodcastToken, verifyPodcastToken } from './podcast-feed.utils';

describe('podcast-feed.utils', () => {
    const secret = 'test-podcast-secret';

    it('signs and verifies a user podcast token', () => {
        const userId = '550e8400-e29b-41d4-a716-446655440000';
        const token = signPodcastToken(userId, secret);
        expect(verifyPodcastToken(token, secret)).toBe(userId);
    });

    it('rejects tampered or malformed tokens', () => {
        const token = signPodcastToken('user-123', secret);
        expect(verifyPodcastToken(`${token}x`, secret)).toBeNull();
        expect(verifyPodcastToken(token, 'wrong-secret')).toBeNull();
        expect(verifyPodcastToken('not-a-valid-token', secret)).toBeNull();
    });

    it('escapes XML entities safely and emits valid RSS 2.0 + iTunes XML', () => {
        expect(escapeXml(`A & B <tag> "quote" 'apos'`)).toBe(
            'A &amp; B &lt;tag&gt; &quot;quote&quot; &apos;apos&apos;',
        );

        const xml = buildPodcastRssXml({
            feedUrl: 'https://api.laterleaf.com/api/v1/podcasts/tok.xml',
            siteUrl: 'https://laterleaf.com',
            artworkUrl: 'https://laterleaf.com/assets/social-avatar-dark.png',
            episodes: [
                {
                    guid: 'ua-1',
                    title: 'AI & Reading <2026>',
                    description: 'Summary of "calm" tools.',
                    audioUrl: 'https://cdn.laterleaf.com/podcasts/ep1.mp3',
                    link: 'https://example.com/article',
                    pubDate: new Date('2026-12-01T12:00:00Z'),
                },
            ],
        });

        expect(xml).toContain('xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"');
        expect(xml).toContain('<itunes:block>yes</itunes:block>');
        expect(xml).toContain('<title>AI &amp; Reading &lt;2026&gt;</title>');
        expect(xml).toContain('<enclosure url="https://cdn.laterleaf.com/podcasts/ep1.mp3" length="0" type="audio/mpeg" />');
    });
});
