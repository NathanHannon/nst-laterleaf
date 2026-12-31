import { lookup } from 'dns/promises';
import * as http from 'http';
import * as https from 'https';
import { isIP } from 'net';
import { Readable, Transform } from 'stream';
import * as zlib from 'zlib';

export interface ResolvedAddress {
    address: string;
    family: 4 | 6;
}

export interface ResolvedSafeUrl {
    url: URL;
    address: string;
    family: 4 | 6;
    addresses: ResolvedAddress[];
}

export interface SafeFetchOptions {
    headers?: Record<string, string>;
    timeoutMs?: number;
    maxRedirects?: number;
    maxBytes?: number;
    /** Optional resolver override for unit testing (defaults to resolveSafeUrl). */
    resolveUrl?: (url: string) => Promise<ResolvedSafeUrl>;
}

export interface SafeFetchResponse {
    ok: boolean;
    status: number;
    statusText: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    text: () => Promise<string>;
    buffer: () => Promise<Buffer>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

function isPrivateIpv4(ip: string): boolean {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
        return true;
    }
    const [a, b, c] = parts;
    if (a === 0) return true; // 0.0.0.0/8 (unspecified / "this network")
    if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (RFC 6598 CGNAT)
    if (a === 127) return true; // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
    if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
    if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
    if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast
    return false;
}

/**
 * Expands any valid IPv6 literal (including compressed `::` and dotted-quad
 * IPv4 tails like `::ffff:127.0.0.1`) into 8 canonical 16-bit hextets.
 */
function parseIpv6Hextets(ip: string): number[] | null {
    let working = ip;

    // Convert dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1) into two 16-bit hex groups.
    const lastColon = working.lastIndexOf(':');
    if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
        const ipv4Tail = working.slice(lastColon + 1);
        if (isIP(ipv4Tail) !== 4) {
            return null;
        }
        const octets = ipv4Tail.split('.').map(Number);
        const hi = ((octets[0] << 8) | octets[1]).toString(16);
        const lo = ((octets[2] << 8) | octets[3]).toString(16);
        working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
    }

    const halves = working.split('::');
    if (halves.length > 2) {
        return null;
    }

    let groups: string[];
    if (halves.length === 2) {
        const left = halves[0] ? halves[0].split(':') : [];
        const right = halves[1] ? halves[1].split(':') : [];
        const missing = 8 - (left.length + right.length);
        if (missing < 1) {
            return null;
        }
        groups = [...left, ...Array<string>(missing).fill('0'), ...right];
    } else {
        groups = working.split(':');
        if (groups.length !== 8) {
            return null;
        }
    }

    const hextets: number[] = [];
    for (const g of groups) {
        if (!/^[0-9a-f]{1,4}$/.test(g)) {
            return null;
        }
        hextets.push(parseInt(g, 16));
    }
    return hextets;
}

function ipv4FromHextets(hi: number, lo: number): string {
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Returns true if an IPv4 or IPv6 address belongs to a private, loopback,
 * link-local, or otherwise non-publicly-routable range.
 */
export function isPrivateIp(ip: string): boolean {
    const normalized = ip.trim().replace(/^\[|\]$/g, '').toLowerCase();
    if (!normalized) {
        return true;
    }

    // Any IPv6 zone identifier (e.g. fe80::1%eth0) is scoped/link-local.
    if (normalized.includes('%')) {
        return true;
    }

    const version = isIP(normalized);
    if (version === 4) {
        return isPrivateIpv4(normalized);
    }

    if (version === 6) {
        const h = parseIpv6Hextets(normalized);
        if (!h) {
            return true;
        }

        // Unspecified (::) and Loopback (::1) and deprecated IPv4-compatible (::/96)
        if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
            return true;
        }

        // IPv4-mapped IPv6 (::ffff:0:0/96) — covers both ::ffff:127.0.0.1 and ::ffff:7f00:1
        if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
            return isPrivateIpv4(ipv4FromHextets(h[6], h[7]));
        }

        // IPv4-translated (::ffff:0:0:0/96)
        if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
            return isPrivateIpv4(ipv4FromHextets(h[6], h[7]));
        }

        // NAT64 well-known prefix (64:ff9b::/96)
        if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
            return isPrivateIpv4(ipv4FromHextets(h[6], h[7]));
        }

        // NAT64 local-use prefix (64:ff9b:1::/48)
        if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) {
            return true;
        }

        // Discard-Only (100::/64)
        if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) {
            return true;
        }

        // Teredo (2001:0000::/32), Benchmarking (2001:2::/48), Documentation (2001:db8::/32)
        if (h[0] === 0x2001) {
            if (h[1] === 0x0000) return true;
            if (h[1] === 0x0002 && h[2] === 0x0000) return true;
            if (h[1] === 0x0db8) return true;
        }

        // 6to4 (2002::/16) — inspect embedded IPv4 address
        if (h[0] === 0x2002) {
            return isPrivateIpv4(ipv4FromHextets(h[1], h[2]));
        }

        // Unique Local Address (fc00::/7)
        if ((h[0] & 0xfe00) === 0xfc00) return true;

        // Link-local (fe80::/10) and deprecated site-local (fec0::/10)
        if ((h[0] & 0xffc0) === 0xfe80) return true;
        if ((h[0] & 0xffc0) === 0xfec0) return true;

        // Multicast (ff00::/8)
        if ((h[0] & 0xff00) === 0xff00) return true;

        return false;
    }

    return true;
}

/**
 * Validates that a URL uses http(s) and does not resolve to a private,
 * loopback, or cloud-metadata IP address (SSRF defense), returning the
 * parsed URL alongside its validated resolved IP address(es) so callers can
 * pin the socket connection and prevent DNS rebinding (TOCTOU).
 */
export async function resolveSafeUrl(rawUrl: string): Promise<ResolvedSafeUrl> {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new Error('CRITICAL_BLOCK: Invalid URL format.');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`CRITICAL_BLOCK: Unsupported URL protocol "${parsed.protocol}".`);
    }

    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
    if (
        !hostname ||
        hostname === 'localhost' ||
        hostname.endsWith('.localhost') ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.internal')
    ) {
        throw new Error('CRITICAL_BLOCK: Requests to local or internal hosts are not allowed.');
    }

    const literalVersion = isIP(hostname);
    if (literalVersion === 4 || literalVersion === 6) {
        if (isPrivateIp(hostname)) {
            throw new Error('CRITICAL_BLOCK: Requests to private IP addresses are not allowed.');
        }
        const entry: ResolvedAddress = { address: hostname, family: literalVersion };
        return { url: parsed, address: entry.address, family: entry.family, addresses: [entry] };
    }

    const records = await lookup(hostname, { all: true });
    if (!records.length || records.some((r) => isPrivateIp(r.address))) {
        throw new Error('CRITICAL_BLOCK: URL resolves to a private or non-public IP address.');
    }

    const addresses: ResolvedAddress[] = records.map((r) => ({
        address: r.address,
        family: r.family === 6 ? 6 : 4,
    }));

    return {
        url: parsed,
        address: addresses[0].address,
        family: addresses[0].family,
        addresses,
    };
}

/**
 * Validates that a URL uses http(s) and does not resolve to a private,
 * loopback, or cloud-metadata IP address (SSRF defense).
 */
export async function assertSafeUrl(rawUrl: string): Promise<URL> {
    const resolved = await resolveSafeUrl(rawUrl);
    return resolved.url;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
    const target = name.toLowerCase();
    return Object.keys(headers).some((k) => k.toLowerCase() === target);
}

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
    const cleaned: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
        const lower = k.toLowerCase();
        if (lower === 'authorization' || lower === 'cookie' || lower === 'proxy-authorization') {
            continue;
        }
        cleaned[k] = v;
    }
    return cleaned;
}

function createDecompressStream(encodingHeader: string | string[] | undefined): Transform | null {
    const raw = Array.isArray(encodingHeader) ? encodingHeader[0] : encodingHeader;
    if (!raw) return null;
    const encoding = raw.split(',')[0].trim().toLowerCase();
    if (encoding === 'gzip' || encoding === 'x-gzip') {
        return zlib.createGunzip();
    }
    if (encoding === 'deflate') {
        return zlib.createInflate();
    }
    if (encoding === 'br') {
        return zlib.createBrotliDecompress();
    }
    return null;
}

function requestWithPinnedIp(
    resolved: ResolvedSafeUrl,
    headers: Record<string, string>,
    timeoutMs: number,
    maxBytes: number,
): Promise<{
    status: number;
    statusText: string;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
}> {
    return new Promise((resolve, reject) => {
        const requestFn = resolved.url.protocol === 'https:' ? https.request : http.request;
        const requestHeaders: Record<string, string> = { ...headers };
        if (!hasHeaderCaseInsensitive(requestHeaders, 'accept-encoding')) {
            requestHeaders['Accept-Encoding'] = 'gzip, deflate, br';
        }

        let settled = false;
        const finishReject = (err: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
        };
        const finishResolve = (result: {
            status: number;
            statusText: string;
            headers: http.IncomingHttpHeaders;
            body: Buffer;
        }) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };

        const customLookup: http.RequestOptions['lookup'] = (_hostname, options, callback) => {
            const cb = callback as (
                err: NodeJS.ErrnoException | null,
                address: string | { address: string; family: number }[],
                family?: number,
            ) => void;
            if (typeof options === 'object' && options !== null && options.all) {
                cb(
                    null,
                    resolved.addresses.map((a) => ({ address: a.address, family: a.family })),
                );
            } else {
                cb(null, resolved.address, resolved.family);
            }
        };

        const req = requestFn(
            resolved.url,
            {
                method: 'GET',
                headers: requestHeaders,
                agent: false,
                lookup: customLookup,
            },
            (res) => {
                const status = res.statusCode ?? 0;
                const statusText = res.statusMessage ?? '';
                const responseHeaders = res.headers;

                // Never buffer or decompress redirect bodies — let safeFetch validate the next hop.
                if (REDIRECT_STATUS_CODES.has(status) && responseHeaders.location) {
                    res.resume();
                    finishResolve({ status, statusText, headers: responseHeaders, body: Buffer.alloc(0) });
                    return;
                }

                const contentLengthHeader = responseHeaders['content-length'];
                const declaredLength =
                    typeof contentLengthHeader === 'string' ? parseInt(contentLengthHeader, 10) : NaN;
                if (!Number.isNaN(declaredLength) && declaredLength > maxBytes) {
                    res.destroy();
                    req.destroy();
                    finishReject(new Error(`Response exceeds maximum allowed size of ${maxBytes} bytes.`));
                    return;
                }

                let wireBytes = 0;
                let decodedBytes = 0;
                const chunks: Buffer[] = [];

                const decompressor =
                    status === 204 || status === 304
                        ? null
                        : createDecompressStream(responseHeaders['content-encoding']);

                const outputStream: Readable = decompressor ? res.pipe(decompressor) : res;

                if (decompressor) {
                    res.on('data', (rawChunk: Buffer) => {
                        wireBytes += rawChunk.length;
                        if (wireBytes > maxBytes) {
                            res.destroy();
                            decompressor.destroy();
                            req.destroy();
                            finishReject(new Error(`Response exceeds maximum allowed size of ${maxBytes} bytes.`));
                        }
                    });
                    res.on('error', (err) => finishReject(err));
                }

                outputStream.on('data', (chunk: Buffer) => {
                    decodedBytes += chunk.length;
                    if (decodedBytes > maxBytes) {
                        res.destroy();
                        if (decompressor) decompressor.destroy();
                        req.destroy();
                        finishReject(new Error(`Response exceeds maximum allowed size of ${maxBytes} bytes.`));
                        return;
                    }
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                });

                outputStream.on('end', () => {
                    finishResolve({
                        status,
                        statusText,
                        headers: responseHeaders,
                        body: Buffer.concat(chunks),
                    });
                });

                outputStream.on('error', (err) => {
                    finishReject(err);
                });
            },
        );

        const timer = setTimeout(() => {
            req.destroy();
            finishReject(new Error(`Request timeout after ${timeoutMs}ms`));
        }, Math.max(1, timeoutMs));

        req.on('error', (err) => {
            finishReject(err);
        });

        req.end();
    });
}

/**
 * SSRF-hardened HTTP(S) GET client:
 * - Validates protocol, hostname, and all resolved IPs before every hop
 * - Pins the validated IP into the socket lookup to prevent DNS rebinding (TOCTOU)
 * - Manually follows redirects up to `maxRedirects`, re-validating every Location target
 * - Enforces an overall timeout and strict wire + decompressed response size cap
 */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResponse> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const resolveUrl = options.resolveUrl ?? resolveSafeUrl;

    const deadline = Date.now() + timeoutMs;
    let currentUrl = rawUrl;
    let currentHeaders: Record<string, string> = { ...(options.headers ?? {}) };

    for (let hop = 0; hop <= maxRedirects; hop++) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
            throw new Error(`Request timeout after ${timeoutMs}ms`);
        }

        const resolved = await resolveUrl(currentUrl);
        const result = await requestWithPinnedIp(resolved, currentHeaders, remainingMs, maxBytes);

        if (REDIRECT_STATUS_CODES.has(result.status) && result.headers.location) {
            if (hop === maxRedirects) {
                throw new Error('CRITICAL_BLOCK: Too many redirects.');
            }
            const rawLocation = Array.isArray(result.headers.location)
                ? result.headers.location[0]
                : result.headers.location;
            let nextUrl: URL;
            try {
                nextUrl = new URL(rawLocation, resolved.url);
            } catch {
                throw new Error('CRITICAL_BLOCK: Invalid redirect URL.');
            }
            if (nextUrl.origin !== resolved.url.origin) {
                currentHeaders = stripSensitiveHeaders(currentHeaders);
            }
            currentUrl = nextUrl.toString();
            continue;
        }

        const body = result.body;
        return {
            ok: result.status >= 200 && result.status < 300,
            status: result.status,
            statusText: result.statusText,
            url: resolved.url.toString(),
            headers: result.headers,
            text: async () => body.toString('utf8'),
            buffer: async () => body,
        };
    }

    throw new Error('CRITICAL_BLOCK: Too many redirects.');
}
