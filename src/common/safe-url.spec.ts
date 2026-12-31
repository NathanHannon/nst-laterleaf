import * as http from 'http';
import * as zlib from 'zlib';
import { assertSafeUrl, isPrivateIp, resolveSafeUrl, safeFetch } from './safe-url';
import { MetadataScrapingService } from '../content-extraction/metadata-scraping.service';

describe('safe-url', () => {
    describe('isPrivateIp', () => {
        it('flags loopback, RFC1918, CGNAT, link-local, cloud metadata, and reserved IPv4 ranges', () => {
            expect(isPrivateIp('0.0.0.0')).toBe(true);
            expect(isPrivateIp('10.0.0.5')).toBe(true);
            expect(isPrivateIp('100.64.0.1')).toBe(true);
            expect(isPrivateIp('100.127.255.254')).toBe(true);
            expect(isPrivateIp('127.0.0.1')).toBe(true);
            expect(isPrivateIp('169.254.169.254')).toBe(true);
            expect(isPrivateIp('172.16.10.1')).toBe(true);
            expect(isPrivateIp('192.0.2.1')).toBe(true);
            expect(isPrivateIp('192.168.1.1')).toBe(true);
            expect(isPrivateIp('198.18.0.1')).toBe(true);
            expect(isPrivateIp('224.0.0.1')).toBe(true);
            expect(isPrivateIp('255.255.255.255')).toBe(true);
        });

        it('flags private IPv6, IPv4-mapped hex forms, NAT64, 6to4, and zone IDs', () => {
            expect(isPrivateIp('::')).toBe(true);
            expect(isPrivateIp('::1')).toBe(true);
            expect(isPrivateIp('0:0:0:0:0:0:0:1')).toBe(true);
            expect(isPrivateIp('::ffff:127.0.0.1')).toBe(true);
            expect(isPrivateIp('::ffff:7f00:1')).toBe(true);
            expect(isPrivateIp('::ffff:a9fe:a9fe')).toBe(true);
            expect(isPrivateIp('0:0:0:0:0:ffff:7f00:1')).toBe(true);
            expect(isPrivateIp('::ffff:0:7f00:1')).toBe(true);
            expect(isPrivateIp('64:ff9b::127.0.0.1')).toBe(true);
            expect(isPrivateIp('64:ff9b::a9fe:a9fe')).toBe(true);
            expect(isPrivateIp('64:ff9b:1::1')).toBe(true);
            expect(isPrivateIp('2002:7f00:0001::')).toBe(true);
            expect(isPrivateIp('2002:a9fe:a9fe::')).toBe(true);
            expect(isPrivateIp('2001:db8::1')).toBe(true);
            expect(isPrivateIp('2001::1')).toBe(true);
            expect(isPrivateIp('100::1')).toBe(true);
            expect(isPrivateIp('fe80::1')).toBe(true);
            expect(isPrivateIp('fe80::1%eth0')).toBe(true);
            expect(isPrivateIp('fc00::1')).toBe(true);
            expect(isPrivateIp('fd12:3456::1')).toBe(true);
            expect(isPrivateIp('ff02::1')).toBe(true);
        });

        it('allows public IPv4 and IPv6 addresses', () => {
            expect(isPrivateIp('8.8.8.8')).toBe(false);
            expect(isPrivateIp('1.1.1.1')).toBe(false);
            expect(isPrivateIp('93.184.216.34')).toBe(false);
            expect(isPrivateIp('2606:4700:4700::1111')).toBe(false);
            expect(isPrivateIp('2001:4860:4860::8888')).toBe(false);
            expect(isPrivateIp('::ffff:8.8.8.8')).toBe(false);
            expect(isPrivateIp('::ffff:0808:0808')).toBe(false);
        });
    });

    describe('assertSafeUrl', () => {
        it('blocks non-http protocols', async () => {
            await expect(assertSafeUrl('file:///etc/passwd')).rejects.toThrow('CRITICAL_BLOCK');
            await expect(assertSafeUrl('javascript:alert(1)')).rejects.toThrow('CRITICAL_BLOCK');
            await expect(assertSafeUrl('ftp://example.com/file')).rejects.toThrow('CRITICAL_BLOCK');
        });

        it('blocks localhost, trailing-dot localhost, and internal hostnames', async () => {
            await expect(assertSafeUrl('http://localhost:3000/api')).rejects.toThrow('CRITICAL_BLOCK');
            await expect(assertSafeUrl('http://localhost./api')).rejects.toThrow('CRITICAL_BLOCK');
            await expect(assertSafeUrl('http://app.localhost/api')).rejects.toThrow('CRITICAL_BLOCK');
            await expect(assertSafeUrl('http://db.internal/')).rejects.toThrow('CRITICAL_BLOCK');
            await expect(assertSafeUrl('http://printer.local./')).rejects.toThrow('CRITICAL_BLOCK');
        });

        it('blocks private IPv4, obfuscated IPv4, and IPv4-mapped IPv6 URLs', async () => {
            await expect(assertSafeUrl('http://127.0.0.1/admin')).rejects.toThrow('CRITICAL_BLOCK');
            await expect(assertSafeUrl('http://169.254.169.254/latest/meta-data/')).rejects.toThrow('CRITICAL_BLOCK');
            await expect(assertSafeUrl('http://[::1]:8080/')).rejects.toThrow('CRITICAL_BLOCK');
            await expect(assertSafeUrl('http://[0:0:0:0:0:0:0:1]:8080/')).rejects.toThrow('CRITICAL_BLOCK');
            // WHATWG URL normalizes these to [::ffff:7f00:1] / [::ffff:a9fe:a9fe]
            await expect(assertSafeUrl('http://[::ffff:127.0.0.1]:3000/')).rejects.toThrow('CRITICAL_BLOCK');
            await expect(assertSafeUrl('http://[::ffff:169.254.169.254]/metadata/v1/')).rejects.toThrow(
                'CRITICAL_BLOCK',
            );
            await expect(assertSafeUrl('http://[::ffff:7f00:1]/')).rejects.toThrow('CRITICAL_BLOCK');
            // Decimal, hex, octal, and shorthand loopback IPv4
            await expect(assertSafeUrl('http://2130706433/')).rejects.toThrow('CRITICAL_BLOCK');
            await expect(assertSafeUrl('http://0x7f000001/')).rejects.toThrow('CRITICAL_BLOCK');
            await expect(assertSafeUrl('http://0177.0.0.1/')).rejects.toThrow('CRITICAL_BLOCK');
            await expect(assertSafeUrl('http://127.1/')).rejects.toThrow('CRITICAL_BLOCK');
        });

        it('allows public IP URLs', async () => {
            const parsed = await assertSafeUrl('https://1.1.1.1/article');
            expect(parsed.hostname).toBe('1.1.1.1');

            const v6 = await assertSafeUrl('https://[2606:4700:4700::1111]/article');
            expect(v6.hostname).toBe('[2606:4700:4700::1111]');
        });
    });

    describe('safeFetch', () => {
        let server: http.Server;
        let port: number;
        let lastReceivedHeaders: http.IncomingHttpHeaders = {};

        beforeAll(async () => {
            server = http.createServer((req, res) => {
                lastReceivedHeaders = req.headers;

                if (req.url === '/ok') {
                    res.writeHead(200, { 'Content-Type': 'text/plain' });
                    res.end('hello safe world');
                    return;
                }

                if (req.url === '/gzip') {
                    const gz = zlib.gzipSync(Buffer.from('compressed article body'));
                    res.writeHead(200, {
                        'Content-Type': 'text/plain',
                        'Content-Encoding': 'gzip',
                    });
                    res.end(gz);
                    return;
                }

                if (req.url === '/gzip-bomb') {
                    // Compresses small on the wire, expands past maxBytes on decode.
                    const huge = Buffer.alloc(64 * 1024, 'A');
                    const gz = zlib.gzipSync(huge);
                    res.writeHead(200, {
                        'Content-Type': 'text/plain',
                        'Content-Encoding': 'gzip',
                    });
                    res.end(gz);
                    return;
                }

                if (req.url === '/too-large') {
                    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '50000' });
                    res.end('x'.repeat(50000));
                    return;
                }

                if (req.url === '/redirect-safe') {
                    res.writeHead(302, { Location: '/ok' });
                    res.end();
                    return;
                }

                if (req.url === '/redirect-cross-origin') {
                    res.writeHead(302, { Location: `http://other.public.test:${port}/ok` });
                    res.end();
                    return;
                }

                if (req.url === '/redirect-metadata') {
                    res.writeHead(302, { Location: 'http://169.254.169.254/metadata/v1/' });
                    res.end();
                    return;
                }

                if (req.url === '/redirect-loopback') {
                    res.writeHead(302, { Location: `http://127.0.0.1:${port}/ok` });
                    res.end();
                    return;
                }

                if (req.url === '/redirect-v6-mapped') {
                    res.writeHead(302, { Location: `http://[::ffff:127.0.0.1]:${port}/ok` });
                    res.end();
                    return;
                }

                if (req.url === '/redirect-loop') {
                    res.writeHead(302, { Location: '/redirect-loop' });
                    res.end();
                    return;
                }

                res.writeHead(404);
                res.end('not found');
            });

            await new Promise<void>((resolve) => {
                server.listen(0, '127.0.0.1', () => {
                    const addr = server.address();
                    port = typeof addr === 'object' && addr ? addr.port : 0;
                    resolve();
                });
            });
        });

        afterAll(async () => {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        });

        /**
         * Simulates public DNS resolution for `*.public.test` by pinning to our
         * local test server, while delegating every other URL to the real
         * `resolveSafeUrl` so SSRF targets are genuinely validated and blocked.
         */
        const testResolver = async (rawUrl: string) => {
            const parsed = new URL(rawUrl);
            if (parsed.hostname.endsWith('.public.test')) {
                return {
                    url: parsed,
                    address: '127.0.0.1',
                    family: 4 as const,
                    addresses: [{ address: '127.0.0.1', family: 4 as const }],
                };
            }
            return resolveSafeUrl(rawUrl);
        };

        it('connects using the pinned IP and returns response text', async () => {
            const res = await safeFetch(`http://site.public.test:${port}/ok`, {
                resolveUrl: testResolver,
            });
            expect(res.ok).toBe(true);
            expect(res.status).toBe(200);
            expect(await res.text()).toBe('hello safe world');
        });

        it('transparently decompresses gzip responses', async () => {
            const res = await safeFetch(`http://site.public.test:${port}/gzip`, {
                resolveUrl: testResolver,
            });
            expect(res.ok).toBe(true);
            expect(await res.text()).toBe('compressed article body');
        });

        it('follows safe redirects and updates final URL', async () => {
            const res = await safeFetch(`http://site.public.test:${port}/redirect-safe`, {
                resolveUrl: testResolver,
            });
            expect(res.ok).toBe(true);
            expect(res.url).toBe(`http://site.public.test:${port}/ok`);
            expect(await res.text()).toBe('hello safe world');
        });

        it('strips Authorization header on cross-origin redirect', async () => {
            lastReceivedHeaders = {};
            const res = await safeFetch(`http://site.public.test:${port}/redirect-cross-origin`, {
                headers: { Authorization: 'Bearer secret-token', 'User-Agent': 'LaterLeafTest/1.0' },
                resolveUrl: testResolver,
            });
            expect(res.ok).toBe(true);
            expect(lastReceivedHeaders.authorization).toBeUndefined();
            expect(lastReceivedHeaders['user-agent']).toBe('LaterLeafTest/1.0');
        });

        it('blocks HTTP redirects to cloud metadata, loopback, and IPv4-mapped IPv6 targets', async () => {
            await expect(
                safeFetch(`http://site.public.test:${port}/redirect-metadata`, { resolveUrl: testResolver }),
            ).rejects.toThrow('CRITICAL_BLOCK');

            await expect(
                safeFetch(`http://site.public.test:${port}/redirect-loopback`, { resolveUrl: testResolver }),
            ).rejects.toThrow('CRITICAL_BLOCK');

            await expect(
                safeFetch(`http://site.public.test:${port}/redirect-v6-mapped`, { resolveUrl: testResolver }),
            ).rejects.toThrow('CRITICAL_BLOCK');
        });

        it('blocks redirect loops exceeding maxRedirects', async () => {
            await expect(
                safeFetch(`http://site.public.test:${port}/redirect-loop`, {
                    maxRedirects: 2,
                    resolveUrl: testResolver,
                }),
            ).rejects.toThrow('CRITICAL_BLOCK: Too many redirects.');
        });

        it('rejects responses exceeding maxBytes (both Content-Length and gzip bomb)', async () => {
            await expect(
                safeFetch(`http://site.public.test:${port}/too-large`, {
                    maxBytes: 1024,
                    resolveUrl: testResolver,
                }),
            ).rejects.toThrow('maximum allowed size');

            await expect(
                safeFetch(`http://site.public.test:${port}/gzip-bomb`, {
                    maxBytes: 4096,
                    resolveUrl: testResolver,
                }),
            ).rejects.toThrow('maximum allowed size');
        });
    });

    describe('MetadataScrapingService SSRF protection', () => {
        it('propagates CRITICAL_BLOCK instead of swallowing SSRF errors', async () => {
            const service = new MetadataScrapingService();
            await expect(service.scrapeMetadata('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(
                'CRITICAL_BLOCK',
            );
            await expect(service.scrapeMetadata('http://[::ffff:127.0.0.1]:3000/')).rejects.toThrow('CRITICAL_BLOCK');
        });
    });
});
