import {
    BadRequestException,
    Body,
    Controller,
    Logger,
    Post,
    UnauthorizedException,
    UseGuards,
} from '@nestjs/common';
import { ClerkAuthGuard } from '../auth/guards/clerk-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { ClerkUserProfile } from '../auth/interfaces/clerk-user-profile.interface';
import { UsersService } from '../users/users.service';
import { ArticlesService } from '../articles/articles.service';
import { UserArticlesService } from '../articles/user-articles.service';
import { ContentExtractionService } from '../content-extraction/content-extraction.service';
import { RateLimitService } from '../common/rate-limit/rate-limit.service';
import { UrlNormalizer } from '../common/url-normalizer';
import { assertSafeUrl } from '../common/safe-url';

export interface ParsedBookmark {
    url: string;
    title?: string;
    tags?: string[];
    dateAdded?: string;
}

/**
 * Parses exported files from Pocket (HTML/CSV/JSON), Instapaper (CSV/HTML),
 * Omnivore (JSON/CSV), Readwise Reader (CSV), and Chrome/Firefox/Safari HTML
 * bookmarks, and imports items via a rate-limited, SSRF-protected endpoint.
 */
@UseGuards(ClerkAuthGuard)
@Controller('import')
export class ImportController {
    private readonly logger = new Logger(ImportController.name);

    constructor(
        private readonly usersService: UsersService,
        private readonly articlesService: ArticlesService,
        private readonly userArticlesService: UserArticlesService,
        private readonly contentExtractionService: ContentExtractionService,
        private readonly rateLimitService: RateLimitService,
    ) {}

    private async getUser(currentUser: ClerkUserProfile) {
        const user = await this.usersService.findByClerkId(currentUser.clerkId);
        if (!user?.id) {
            throw new UnauthorizedException('User not found.');
        }
        return user;
    }

    @Post('parse')
    async parseImportFile(
        @Body() body: { content: string; format: 'html' | 'csv' | 'json' },
        @CurrentUser() currentUser: ClerkUserProfile,
    ): Promise<{ bookmarks: ParsedBookmark[]; source: string; total: number }> {
        await this.getUser(currentUser);

        const { content, format } = body;

        if (!content || content.trim().length === 0) {
            throw new BadRequestException('File content is empty');
        }

        let bookmarks: ParsedBookmark[];
        let source: string;

        switch (format) {
            case 'html':
                ({ bookmarks, source } = this.parseHtmlBookmarks(content));
                break;
            case 'csv':
                ({ bookmarks, source } = this.parseCsvBookmarks(content));
                break;
            case 'json':
                ({ bookmarks, source } = this.parseJsonBookmarks(content));
                break;
            default:
                throw new BadRequestException(`Unsupported format: ${format}`);
        }

        // Deduplicate by normalized URL and discard invalid URLs.
        const seen = new Set<string>();
        bookmarks = bookmarks.filter((b) => {
            if (!b.url) return false;
            try {
                const parsed = new URL(b.url);
                if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
            } catch {
                return false;
            }
            const key = UrlNormalizer.normalize(b.url);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });

        return { bookmarks, source, total: bookmarks.length };
    }

    /**
     * Imports a single bookmark URL during a user-initiated bulk migration.
     * Deduplicates against the user's existing library, enforces SSRF + domain
     * moderation + rate limits, and falls back to a URL-only save if scraping fails.
     */
    @Post('item')
    async importItem(
        @Body() body: { url?: string; title?: string },
        @CurrentUser() currentUser: ClerkUserProfile,
    ): Promise<{ status: 'imported' | 'duplicate' | 'link_only'; id?: string; title?: string }> {
        const rawUrl = body?.url?.trim();
        if (!rawUrl) {
            throw new BadRequestException('URL is required.');
        }

        const user = await this.getUser(currentUser);
        await this.rateLimitService.enforce(user.id, 'bulk-import', [
            { limit: 60, windowSeconds: 60, label: '60 per minute' },
            { limit: 400, windowSeconds: 3600, label: '400 per hour' },
        ]);

        const normalizedUrl = UrlNormalizer.normalize(rawUrl);
        try {
            await assertSafeUrl(normalizedUrl);
        } catch (err) {
            throw new BadRequestException(err instanceof Error ? err.message : 'Blocked URL.');
        }

        const existingArticle = await this.articlesService.findByUrl(normalizedUrl);
        if (existingArticle) {
            const existingLink = await this.userArticlesService.findByUserAndArticle(user.id, existingArticle.id);
            if (existingLink) {
                return { status: 'duplicate', id: existingArticle.id, title: existingArticle.title || normalizedUrl };
            }
            await this.userArticlesService.create({
                userId: user.id,
                articleId: existingArticle.id,
                status: 'unread',
                hasContent: Boolean(existingArticle.content),
                isBookmarked: false,
                isLiked: false,
                isArchived: false,
                createdAt: new Date(),
                updatedAt: new Date(),
            });
            await this.articlesService.updateSaveCountAtomic(existingArticle.id, 1);
            return { status: 'imported', id: existingArticle.id, title: existingArticle.title || normalizedUrl };
        }

        // Check if already saved as URL-only for this user.
        const userLinks = await this.userArticlesService.findAllForUser(user.id);
        const existingUrlOnly = userLinks.find(
            (l) => !l.articleId && l.originalUrl && UrlNormalizer.normalize(l.originalUrl) === normalizedUrl,
        );
        if (existingUrlOnly) {
            return { status: 'duplicate', id: `url-only-${existingUrlOnly.id}`, title: body.title || normalizedUrl };
        }

        try {
            const extracted = await this.contentExtractionService.extractContent(normalizedUrl);
            if (extracted?.content && extracted.content.trim().length > 80) {
                const wordCount = extracted.content.trim().split(/\s+/).length;
                const article = await this.articlesService.create({
                    url: normalizedUrl,
                    title: extracted.title || body.title || normalizedUrl,
                    content: extracted.content,
                    contentHtml: extracted.contentHtml,
                    excerpt: extracted.excerpt || extracted.content.slice(0, 240),
                    imageUrl: extracted.imageUrl,
                    readingTime: Math.max(1, Math.round(wordCount / 220)),
                    saveCount: 1,
                });

                await this.userArticlesService.create({
                    userId: user.id,
                    articleId: article.id,
                    status: 'unread',
                    hasContent: true,
                    isBookmarked: false,
                    isLiked: false,
                    isArchived: false,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                });

                return { status: 'imported', id: article.id, title: article.title || normalizedUrl };
            }
        } catch (error) {
            this.logger.warn(`Bulk import scrape fallback for ${normalizedUrl}: ${error instanceof Error ? error.message : error}`);
        }

        // Fallback: save as URL-only so the user doesn't lose the bookmark.
        const urlOnly = await this.userArticlesService.create({
            userId: user.id,
            originalUrl: normalizedUrl,
            pastedTitle: body.title?.trim()?.slice(0, 120) || null,
            hasContent: false,
            status: 'unread',
            isBookmarked: false,
            isLiked: false,
            isArchived: false,
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        return { status: 'link_only', id: `url-only-${urlOnly.id}`, title: body.title || normalizedUrl };
    }

    // ─── HTML (Pocket, Instapaper, Browser Bookmarks) ───

    private parseHtmlBookmarks(content: string): { bookmarks: ParsedBookmark[]; source: string } {
        const bookmarks: ParsedBookmark[] = [];
        let source = 'HTML Bookmarks';

        if (content.includes('Pocket') || content.includes('getpocket.com')) {
            source = 'Pocket';
        } else if (content.includes('Instapaper')) {
            source = 'Instapaper';
        } else if (content.includes('NETSCAPE-Bookmark-file')) {
            source = 'Browser Bookmarks';
        }

        const linkRegex = /<A\s+[^>]*HREF="([^"]+)"[^>]*>([^<]*)<\/A>/gi;
        const tagRegex = /TAGS="([^"]*)"/i;
        const timeRegex = /TIME_ADDED="(\d+)"|ADD_DATE="(\d+)"/i;

        let match: RegExpExecArray | null;
        while ((match = linkRegex.exec(content)) !== null) {
            const fullTag = match[0];
            const url = match[1]?.trim();
            const title = match[2]?.trim() || undefined;

            if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) continue;

            const tagMatch = tagRegex.exec(fullTag);
            const tags = tagMatch?.[1]?.split(/[,|]/).map((t) => t.trim()).filter(Boolean) || undefined;

            const timeMatch = timeRegex.exec(fullTag);
            const timestamp = timeMatch?.[1] || timeMatch?.[2];
            const dateAdded = timestamp ? new Date(parseInt(timestamp, 10) * 1000).toISOString() : undefined;

            bookmarks.push({ url, title, tags, dateAdded });
        }

        return { bookmarks, source };
    }

    // ─── CSV (Pocket, Instapaper, Omnivore, Readwise Reader, generic) ───

    private parseCsvBookmarks(content: string): { bookmarks: ParsedBookmark[]; source: string } {
        const bookmarks: ParsedBookmark[] = [];
        let source = 'CSV';

        const lines = content.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim().length > 0);
        if (lines.length < 2) {
            return { bookmarks, source };
        }

        const cols = this.parseCsvRow(lines[0]).map((c) => c.toLowerCase().trim());

        if (cols.includes('url') && cols.includes('time_added') && cols.includes('status')) {
            source = 'Pocket';
        } else if (cols.includes('url') && cols.includes('folder')) {
            source = 'Instapaper';
        } else if (cols.includes('document tags') || cols.includes('saved date')) {
            source = 'Readwise Reader';
        } else if (cols.includes('labels') && (cols.includes('saved_at') || cols.includes('savedat'))) {
            source = 'Omnivore';
        }

        const urlIdx = cols.findIndex((c) => c === 'url' || c === 'originalurl' || c === 'original_url' || c === 'link');
        const titleIdx = cols.findIndex((c) => c === 'title' || c === 'name');
        const tagsIdx = cols.findIndex((c) => c === 'tags' || c === 'labels' || c === 'document tags');
        const dateIdx = cols.findIndex(
            (c) =>
                c === 'timestamp' ||
                c === 'time_added' ||
                c === 'date added' ||
                c === 'dateadded' ||
                c === 'saved date' ||
                c === 'saved_at' ||
                c === 'savedat' ||
                c === 'date',
        );

        const effectiveUrlIdx = urlIdx >= 0 ? urlIdx : 0;

        for (let i = 1; i < lines.length; i++) {
            const fields = this.parseCsvRow(lines[i]);
            const url = fields[effectiveUrlIdx]?.trim();
            if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) continue;

            const rawTags = tagsIdx >= 0 ? fields[tagsIdx]?.trim() : '';
            const tags = rawTags
                ? rawTags.split(/[,|]/).map((t) => t.trim()).filter(Boolean)
                : undefined;

            const rawDate = dateIdx >= 0 ? fields[dateIdx]?.trim() : undefined;
            const dateAdded = rawDate && /^\d{9,10}$/.test(rawDate)
                ? new Date(parseInt(rawDate, 10) * 1000).toISOString()
                : rawDate;

            bookmarks.push({
                url,
                title: titleIdx >= 0 ? fields[titleIdx]?.trim() || undefined : undefined,
                tags: tags && tags.length > 0 ? tags : undefined,
                dateAdded,
            });
        }

        return { bookmarks, source };
    }

    /** Simple CSV row parser handling quoted fields. */
    private parseCsvRow(row: string): string[] {
        const fields: string[] = [];
        let current = '';
        let inQuotes = false;

        for (let i = 0; i < row.length; i++) {
            const ch = row[i];
            if (ch === '"') {
                if (inQuotes && row[i + 1] === '"') {
                    current += '"';
                    i++;
                } else {
                    inQuotes = !inQuotes;
                }
            } else if (ch === ',' && !inQuotes) {
                fields.push(current);
                current = '';
            } else {
                current += ch;
            }
        }
        fields.push(current);
        return fields;
    }

    // ─── JSON (Omnivore, LaterLeaf export, Pocket API export, generic) ───

    private parseJsonBookmarks(content: string): { bookmarks: ParsedBookmark[]; source: string } {
        let data: any;
        try {
            data = JSON.parse(content);
        } catch {
            throw new BadRequestException('Invalid JSON content');
        }

        let source = 'JSON';
        const bookmarks: ParsedBookmark[] = [];

        // Omnivore JSON export (array of objects with `url`/`originalUrl` + `savedAt`/`labels`).
        if (Array.isArray(data) && data.length > 0 && (data[0]?.originalUrl || (data[0]?.url && ('savedAt' in data[0] || 'labels' in data[0])))) {
            source = 'Omnivore';
            for (const item of data) {
                const url = item.originalUrl || item.url;
                if (!url) continue;
                const tags = Array.isArray(item.labels)
                    ? item.labels.map((l: any) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
                    : undefined;
                bookmarks.push({
                    url,
                    title: item.title,
                    tags: tags && tags.length > 0 ? tags : undefined,
                    dateAdded: item.savedAt || item.createdAt,
                });
            }
            return { bookmarks, source };
        }

        // LaterLeaf's own JSON export.
        if (Array.isArray(data) && data[0]?.url) {
            source = 'LaterLeaf';
            for (const item of data) {
                if (!item.url) continue;
                bookmarks.push({
                    url: item.url,
                    title: item.title,
                    tags: item.tags,
                    dateAdded: item.dateAdded || item.createdAt,
                });
            }
            return { bookmarks, source };
        }

        // Pocket JSON API export (object keyed by ID).
        if (typeof data === 'object' && !Array.isArray(data)) {
            const list = data.list || data;
            if (typeof list === 'object') {
                const values = Object.values(list) as any[];
                if (values.length > 0 && (values[0]?.resolved_url || values[0]?.given_url)) {
                    source = 'Pocket';
                    for (const item of values) {
                        const url = item.resolved_url || item.given_url;
                        if (!url) continue;
                        bookmarks.push({
                            url,
                            title: item.resolved_title || item.given_title,
                            tags: item.tags ? Object.keys(item.tags) : undefined,
                            dateAdded: item.time_added
                                ? new Date(parseInt(item.time_added, 10) * 1000).toISOString()
                                : undefined,
                        });
                    }
                    return { bookmarks, source };
                }
            }
        }

        // Generic: array of objects with a url/link field.
        const items = Array.isArray(data) ? data : [];
        for (const item of items) {
            const url = item.url || item.originalUrl || item.link || item.href;
            if (!url) continue;
            bookmarks.push({
                url,
                title: item.title || item.name,
                tags: item.tags,
                dateAdded: item.dateAdded || item.date || item.created,
            });
        }

        return { bookmarks, source };
    }
}
