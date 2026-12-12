import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { User } from '../users/entities/user.entity';
import { isAdminClerkId } from '../auth/admin.utils';
import { ArticlesService } from '../articles/articles.service';
import { UserArticlesService } from '../articles/user-articles.service';
import { CollectionsService } from '../collections/collections.service';
import { ArticleCollectionsService } from '../collections/article-collections.service';
import { GenAiService } from '../genai/gen-ai.service';
import { GenerationService } from '../genai/generation.service';
import { StorageService } from '../storage/storage.service';
import { JobQueueService } from '../jobs/job-queue.service';
import { RateLimitService } from '../common/rate-limit/rate-limit.service';

const MAX_ARTICLE_CHARS = 25_000;
const MAX_NOTE_BYTES = 64 * 1024;

@Injectable()
export class McpService {
    private readonly logger = new Logger(McpService.name);

    constructor(
        private readonly articlesService: ArticlesService,
        private readonly userArticlesService: UserArticlesService,
        private readonly collectionsService: CollectionsService,
        private readonly articleCollectionsService: ArticleCollectionsService,
        private readonly genAiService: GenAiService,
        private readonly generationService: GenerationService,
        private readonly storageService: StorageService,
        private readonly jobQueueService: JobQueueService,
        private readonly rateLimitService: RateLimitService,
    ) {}

    private proRequiredResponse(featureName: string) {
        return {
            isError: true,
            content: [
                {
                    type: 'text' as const,
                    text: `${featureName} requires LaterLeaf Pro. Upgrade in LaterLeaf Settings to unlock Collection Synthesis Briefs, Audio Overview Podcasts, and Personal Morning Briefings.`,
                },
            ],
        };
    }

    createServerForUser(user: User): McpServer {
        const server = new McpServer({
            name: 'LaterLeaf',
            version: '1.0.0',
        });

        server.registerTool(
            'list_library',
            {
                title: 'List LaterLeaf Library',
                description:
                    'List saved articles, PDFs, and notes in the user\'s LaterLeaf library with optional filters.',
                inputSchema: {
                    status: z.enum(['unread', 'read', 'all']).optional().default('all'),
                    bookmarkedOnly: z.boolean().optional().default(false),
                    includeArchived: z.boolean().optional().default(false),
                    sourceType: z.enum(['all', 'web', 'pdf', 'paste', 'newsletter']).optional().default('all'),
                    maxReadingMinutes: z.number().int().positive().max(240).optional(),
                    limit: z.number().int().min(1).max(50).optional().default(20),
                },
            },
            async ({ status, bookmarkedOnly, includeArchived, sourceType, maxReadingMinutes, limit }) => {
                const links = await this.userArticlesService.findAllForUser(user.id);
                const articleIds = links
                    .map((l) => l.articleId)
                    .filter((id): id is string => Boolean(id));
                const articles = articleIds.length > 0
                    ? await this.articlesService.findByIds(articleIds)
                    : [];
                const articleMap = new Map(articles.map((a) => [a.id, a]));

                const items = links
                    .filter((link) => {
                        if (!includeArchived && link.isArchived) return false;
                        if (bookmarkedOnly && !link.isBookmarked) return false;
                        if (status !== 'all' && link.status !== status) return false;
                        const resolvedType = link.articleId
                            ? 'web'
                            : (link.sourceType || (link.originalUrl?.startsWith('newsletter:') ? 'newsletter' : 'paste'));
                        if (sourceType !== 'all' && resolvedType !== sourceType) return false;
                        return true;
                    })
                    .map((link) => {
                        if (link.articleId) {
                            const article = articleMap.get(link.articleId);
                            if (!article) return null;
                            return {
                                id: article.id,
                                title: article.title || article.url,
                                url: article.url,
                                siteName: article.siteName || null,
                                sourceType: 'web',
                                readingMinutes: article.readingTime || null,
                                status: link.status,
                                isBookmarked: link.isBookmarked,
                                hasSummary: Boolean(link.summary),
                                highlightCount: Array.isArray(link.highlights) ? link.highlights.length : 0,
                                savedAt: link.createdAt,
                            };
                        }
                        if (link.pastedContent) {
                            const words = link.pastedContent.trim().split(/\s+/).length;
                            const resolvedType = link.sourceType || (link.originalUrl?.startsWith('newsletter:') ? 'newsletter' : 'paste');
                            return {
                                id: `pasted-${link.id}`,
                                title: link.pastedTitle || link.pastedContent.slice(0, 80),
                                url: null,
                                siteName: resolvedType === 'pdf' ? 'PDF Document' : resolvedType === 'newsletter' ? 'Newsletter' : 'Pasted text',
                                sourceType: resolvedType,
                                readingMinutes: Math.max(1, Math.round(words / 220)),
                                status: link.status,
                                isBookmarked: link.isBookmarked,
                                hasSummary: Boolean(link.summary),
                                highlightCount: Array.isArray(link.highlights) ? link.highlights.length : 0,
                                savedAt: link.createdAt,
                            };
                        }
                        return null;
                    })
                    .filter((item): item is NonNullable<typeof item> => item !== null)
                    .filter((item) => {
                        if (maxReadingMinutes !== undefined && item.readingMinutes !== null) {
                            return item.readingMinutes <= maxReadingMinutes;
                        }
                        return true;
                    })
                    .sort((a, b) => new Date(b.savedAt || 0).getTime() - new Date(a.savedAt || 0).getTime())
                    .slice(0, limit);

                return {
                    content: [{ type: 'text', text: JSON.stringify({ count: items.length, items }, null, 2) }],
                };
            },
        );

        server.registerTool(
            'search_library',
            {
                title: 'Search LaterLeaf Library',
                description:
                    'Semantically search the user\'s saved web articles, uploaded PDFs, and notes by topic, concept, or keywords.',
                inputSchema: {
                    query: z.string().min(1).max(300),
                    limit: z.number().int().min(1).max(20).optional().default(8),
                },
            },
            async ({ query, limit }) => {
                const results: Array<{
                    id: string;
                    title: string;
                    url: string | null;
                    sourceType: string;
                    excerpt: string;
                    score: number;
                }> = [];

                try {
                    const embedding = await this.genAiService.generateEmbeddings(query, {
                        purpose: 'search_query',
                    });

                    if (embedding.length > 0) {
                        const [webMatches, pastedMatches] = await Promise.all([
                            this.articlesService.semanticSearch(embedding, user.id, limit),
                            this.userArticlesService.semanticSearchPasted(embedding, user.id, limit),
                        ]);

                        for (const rawItem of webMatches) {
                            const item = rawItem as typeof rawItem & { distance?: number };
                            results.push({
                                id: item.id,
                                title: item.title || item.url,
                                url: item.url,
                                sourceType: 'web',
                                excerpt: (item.excerpt || item.content || '').slice(0, 320),
                                score: Number((1 - Number(item.distance ?? 1)).toFixed(3)),
                            });
                        }

                        for (const item of pastedMatches) {
                            results.push({
                                id: `pasted-${item.userArticleId}`,
                                title: item.title,
                                url: null,
                                sourceType: 'document',
                                excerpt: (item.excerpt || item.content || '').slice(0, 320),
                                score: Number((1 - (item.distance ?? 1)).toFixed(3)),
                            });
                        }
                    }
                } catch (error) {
                    this.logger.warn(`MCP semantic search fallback to keyword: ${error instanceof Error ? error.message : error}`);
                }

                if (results.length === 0) {
                    const q = query.toLowerCase();
                    const links = await this.userArticlesService.findAllForUser(user.id);
                    const articleIds = links.map((l) => l.articleId).filter((id): id is string => Boolean(id));
                    const articles = articleIds.length > 0 ? await this.articlesService.findByIds(articleIds) : [];
                    const articleMap = new Map(articles.map((a) => [a.id, a]));

                    for (const link of links) {
                        if (link.articleId) {
                            const art = articleMap.get(link.articleId);
                            if (art && (`${art.title || ''} ${art.content || ''}`).toLowerCase().includes(q)) {
                                results.push({
                                    id: art.id,
                                    title: art.title || art.url,
                                    url: art.url,
                                    sourceType: 'web',
                                    excerpt: (art.excerpt || art.content || '').slice(0, 320),
                                    score: 0.5,
                                });
                            }
                        } else if (link.pastedContent && (`${link.pastedTitle || ''} ${link.pastedContent}`).toLowerCase().includes(q)) {
                            results.push({
                                id: `pasted-${link.id}`,
                                title: link.pastedTitle || 'Saved Document',
                                url: null,
                                sourceType: link.sourceType || 'paste',
                                excerpt: link.pastedContent.slice(0, 320),
                                score: 0.5,
                            });
                        }
                    }
                }

                results.sort((a, b) => b.score - a.score);
                const top = results.slice(0, limit);
                return {
                    content: [{ type: 'text', text: JSON.stringify({ query, count: top.length, results: top }, null, 2) }],
                };
            },
        );

        server.registerTool(
            'get_article',
            {
                title: 'Get Article or Document',
                description:
                    'Fetch full details, AI summary, highlights, and clean text (up to 25,000 characters) for a specific article, PDF, or note by ID.',
                inputSchema: {
                    id: z.string().min(1),
                },
            },
            async ({ id }) => {
                if (id.startsWith('pasted-')) {
                    const ua = await this.userArticlesService.findById(id.slice('pasted-'.length));
                    if (!ua || ua.userId !== user.id || !ua.pastedContent) {
                        return {
                            isError: true,
                            content: [{ type: 'text', text: 'Document not found in your library.' }],
                        };
                    }
                    const truncated = ua.pastedContent.length > MAX_ARTICLE_CHARS;
                    return {
                        content: [
                            {
                                type: 'text',
                                text: JSON.stringify(
                                    {
                                        id,
                                        title: ua.pastedTitle || 'Saved Document',
                                        sourceType: ua.sourceType || 'paste',
                                        summary: ua.summary || null,
                                        highlights: ua.highlights || [],
                                        truncated,
                                        content: ua.pastedContent.slice(0, MAX_ARTICLE_CHARS),
                                    },
                                    null,
                                    2,
                                ),
                            },
                        ],
                    };
                }

                const link = await this.userArticlesService.findByUserAndArticle(user.id, id);
                if (!link) {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: 'Article not found in your library.' }],
                    };
                }

                const article = await this.articlesService.findById(id);
                if (!article) {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: 'Article content not found.' }],
                    };
                }

                const fullText = article.content || '';
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(
                                {
                                    id: article.id,
                                    title: article.title || article.url,
                                    url: article.url,
                                    author: article.author || null,
                                    siteName: article.siteName || null,
                                    sourceType: 'web',
                                    readingMinutes: article.readingTime || null,
                                    summary: link.summary || null,
                                    highlights: link.highlights || [],
                                    truncated: fullText.length > MAX_ARTICLE_CHARS,
                                    content: fullText.slice(0, MAX_ARTICLE_CHARS),
                                },
                                null,
                                2,
                            ),
                        },
                    ],
                };
            },
        );

        server.registerTool(
            'list_highlights',
            {
                title: 'List Highlights',
                description: 'List passages and notes the user has highlighted across their LaterLeaf library.',
                inputSchema: {
                    query: z.string().max(200).optional(),
                    limit: z.number().int().min(1).max(100).optional().default(30),
                },
            },
            async ({ query, limit }) => {
                const links = await this.userArticlesService.findAllForUser(user.id);
                const withHighlights = links.filter((l) => Array.isArray(l.highlights) && l.highlights.length > 0);
                const articleIds = withHighlights.map((l) => l.articleId).filter((id): id is string => Boolean(id));
                const articles = articleIds.length > 0 ? await this.articlesService.findByIds(articleIds) : [];
                const articleMap = new Map(articles.map((a) => [a.id, a]));
                const q = query?.trim().toLowerCase();

                const flat: Array<{
                    articleId: string;
                    articleTitle: string;
                    text: string;
                    note?: string;
                    createdAt?: string;
                }> = [];

                for (const link of withHighlights) {
                    const art = link.articleId ? articleMap.get(link.articleId) : null;
                    const articleId = link.articleId || `pasted-${link.id}`;
                    const articleTitle = art?.title || link.pastedTitle || 'Saved Document';
                    for (const h of link.highlights || []) {
                        if (q && !(`${h.text} ${h.note || ''} ${articleTitle}`).toLowerCase().includes(q)) {
                            continue;
                        }
                        flat.push({
                            articleId,
                            articleTitle,
                            text: h.text,
                            note: h.note,
                            createdAt: h.createdAt,
                        });
                    }
                }

                const items = flat.slice(0, limit);
                return {
                    content: [{ type: 'text', text: JSON.stringify({ count: items.length, highlights: items }, null, 2) }],
                };
            },
        );

        server.registerTool(
            'list_collections',
            {
                title: 'List Collections',
                description:
                    'List the user\'s LaterLeaf collections, or pass collectionId to inspect the articles inside a specific collection.',
                inputSchema: {
                    collectionId: z.string().optional(),
                },
            },
            async ({ collectionId }) => {
                const collections = await this.collectionsService.find({ where: { userId: user.id } });

                if (collectionId) {
                    const target = collections.find((c) => c.id === collectionId);
                    if (!target) {
                        return {
                            isError: true,
                            content: [{ type: 'text', text: 'Collection not found.' }],
                        };
                    }
                    const links = await this.articleCollectionsService.findByCollectionId(target.id);
                    const articleIds = links.map((l) => l.articleId).filter((id): id is string => Boolean(id));
                    const articles = articleIds.length > 0 ? await this.articlesService.findByIds(articleIds) : [];
                    return {
                        content: [
                            {
                                type: 'text',
                                text: JSON.stringify(
                                    {
                                        collection: { id: target.id, name: target.name, description: target.description || null },
                                        articles: articles.map((a) => ({
                                            id: a.id,
                                            title: a.title || a.url,
                                            url: a.url,
                                            siteName: a.siteName || null,
                                            readingMinutes: a.readingTime || null,
                                        })),
                                    },
                                    null,
                                    2,
                                ),
                            },
                        ],
                    };
                }

                const allLinks = await this.articleCollectionsService.findByCollectionIds(collections.map((c) => c.id));
                const counts = new Map<string, number>();
                for (const link of allLinks) {
                    if (link.collectionId) counts.set(link.collectionId, (counts.get(link.collectionId) || 0) + 1);
                }

                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(
                                {
                                    count: collections.length,
                                    collections: collections.map((c) => ({
                                        id: c.id,
                                        name: c.name,
                                        description: c.description || null,
                                        articleCount: counts.get(c.id) || 0,
                                    })),
                                },
                                null,
                                2,
                            ),
                        },
                    ],
                };
            },
        );

        server.registerTool(
            'save_note',
            {
                title: 'Save Note to LaterLeaf',
                description: 'Save a text or Markdown note directly to the user\'s LaterLeaf library for reading, summarizing, and semantic search.',
                inputSchema: {
                    title: z.string().min(1).max(120),
                    content: z.string().min(1),
                },
            },
            async ({ title, content }) => {
                const trimmed = content.trim();
                if (Buffer.byteLength(trimmed, 'utf8') > MAX_NOTE_BYTES) {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: 'Note exceeds maximum size of 64 KB.' }],
                    };
                }

                const saved = await this.userArticlesService.create({
                    userId: user.id,
                    pastedTitle: title.trim().slice(0, 120),
                    pastedContent: trimmed,
                    sourceType: 'paste',
                    hasContent: true,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                });

                try {
                    const embedding = await this.genAiService.generateEmbeddings(
                        `${title}\n${trimmed}`,
                        { purpose: 'article_storage', contextId: `pasted-${saved.id}` },
                    );
                    if (embedding.length > 0) {
                        await this.userArticlesService.savePastedEmbedding(saved.id, user.id, embedding);
                    }
                } catch (error) {
                    this.logger.warn(`MCP save_note saved without embedding: ${error instanceof Error ? error.message : error}`);
                }

                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(
                                {
                                    saved: true,
                                    id: `pasted-${saved.id}`,
                                    title: saved.pastedTitle,
                                },
                                null,
                                2,
                            ),
                        },
                    ],
                };
            },
        );

        server.registerTool(
            'synthesize_collection',
            {
                title: 'Synthesize Collection Brief [Pro]',
                description:
                    'LaterLeaf Pro: Synthesize up to 12 articles in a collection into a structured Markdown research brief (Shared Themes, Key Takeaways, Contrasting Viewpoints, Next Questions).',
                inputSchema: {
                    collectionId: z.string().min(1),
                },
            },
            async ({ collectionId }) => {
                if (!user.isPro && !isAdminClerkId(user.clerkId)) {
                    return this.proRequiredResponse('Collection Synthesis');
                }

                await this.rateLimitService.enforce(user.id, 'mcp-synthesize', [
                    { limit: 3, windowSeconds: 60, label: '3 per minute' },
                    { limit: 20, windowSeconds: 3600, label: '20 per hour' },
                ]);

                const collection = await this.collectionsService.findById(collectionId);
                if (!collection || collection.userId !== user.id) {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: 'Collection not found.' }],
                    };
                }

                const links = await this.articleCollectionsService.findByCollectionId(collection.id);
                const articleIds = links.map((l) => l.articleId).filter((id): id is string => Boolean(id));
                const articles = (await this.articlesService.findByIds(articleIds))
                    .filter((a) => Boolean(a.content || a.excerpt))
                    .slice(0, 12);

                if (articles.length < 2) {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: 'Add at least 2 readable articles to this collection to synthesize a brief.' }],
                    };
                }

                const corpus = articles
                    .map((a, idx) => {
                        const snippet = (a.content || a.excerpt || '').replace(/\s+/g, ' ').trim().slice(0, 2200);
                        return `[${idx + 1}] Title: ${a.title}\nSource: ${a.siteName || a.url || 'Saved Article'}\nContent: ${snippet}`;
                    })
                    .join('\n\n---\n\n');

                const result = await this.generationService.generateText({
                    model: 'pro',
                    systemInstruction:
                        'You are an editorial research analyst for LaterLeaf. Synthesize a curated collection of saved articles into a crisp, scannable Markdown brief. Cite articles inline by title or [1], [2] number. Be concrete and avoid generic filler.',
                    prompt: `Collection: "${collection.name}"${collection.description ? `\nDescription: ${collection.description}` : ''}\n\nArticles (${articles.length}):\n\n${corpus}\n\nWrite a concise Markdown research brief with exactly these four headings:\n## Shared Themes\n## Key Takeaways\n## Where Authors Disagree (or Nuances)\n## Questions Worth Exploring Next`,
                });

                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(
                                {
                                    collectionName: collection.name,
                                    articleCount: articles.length,
                                    synthesis: result.text.trim(),
                                    sources: articles.map((a) => ({ id: a.id, title: a.title || 'Saved Article', url: a.url })),
                                },
                                null,
                                2,
                            ),
                        },
                    ],
                };
            },
        );

        server.registerTool(
            'generate_podcast_overview',
            {
                title: 'Generate Podcast Overview [Pro]',
                description:
                    'LaterLeaf Pro: Generate (or fetch the cached audio URL for) a multi-speaker AI podcast overview of any saved article, PDF, or note.',
                inputSchema: {
                    id: z.string().min(1),
                    duration: z.enum(['short', 'medium', 'long']).optional().default('medium'),
                    style: z.enum(['casual', 'professional', 'educational']).optional().default('casual'),
                    language: z.string().max(16).optional().default('en'),
                },
            },
            async ({ id, duration, style, language }) => {
                if (!user.isPro && !isAdminClerkId(user.clerkId)) {
                    return this.proRequiredResponse('Podcast Audio Overviews');
                }

                const isStandalone = id.startsWith('pasted-');
                const userArticle = isStandalone
                    ? await this.userArticlesService.findById(id.slice('pasted-'.length))
                    : await this.userArticlesService.findByUserAndArticle(user.id, id);

                if (!userArticle || userArticle.userId !== user.id) {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: 'Article or document not found in your library.' }],
                    };
                }

                if (userArticle.audioLocation) {
                    return {
                        content: [
                            {
                                type: 'text',
                                text: JSON.stringify({ status: 'completed', id, audioUrl: userArticle.audioLocation }, null, 2),
                            },
                        ],
                    };
                }

                if (userArticle.audioStatus === 'pending') {
                    return {
                        content: [
                            {
                                type: 'text',
                                text: JSON.stringify({
                                    status: 'processing',
                                    id,
                                    message: 'Podcast overview is currently generating. Call this tool again shortly for the audio URL.',
                                }, null, 2),
                            },
                        ],
                    };
                }

                let title = 'Untitled Article';
                let content = '';
                if (isStandalone) {
                    title = userArticle.pastedTitle?.trim() || 'Untitled Document';
                    content = userArticle.pastedContent || '';
                } else {
                    const article = await this.articlesService.findById(id);
                    title = article?.title || 'Untitled Article';
                    content = article?.content || '';
                }

                if (!content.trim()) {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: 'This item has no readable content for podcast generation.' }],
                    };
                }

                await this.rateLimitService.enforce(user.id, 'podcast', [
                    { limit: 3, windowSeconds: 60, label: '3 per minute' },
                    { limit: 15, windowSeconds: 3600, label: '15 per hour' },
                ]);

                await this.userArticlesService.updateById(userArticle.id, {
                    audioStatus: 'pending',
                    audioLanguage: language,
                });

                await this.jobQueueService.addAudioJob({
                    articleId: id,
                    userId: user.id,
                    title,
                    content,
                    duration,
                    style,
                    language,
                });

                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(
                                {
                                    status: 'processing',
                                    id,
                                    title,
                                    message: 'Podcast overview queued! Call this tool again in ~30-60 seconds or open LaterLeaf to listen.',
                                },
                                null,
                                2,
                            ),
                        },
                    ],
                };
            },
        );

        server.registerTool(
            'generate_morning_briefing',
            {
                title: 'Generate Morning Briefing Podcast [Pro]',
                description:
                    'LaterLeaf Pro: Generate a personal Morning Briefing audio episode stitching together the user\'s 3-5 newest unread articles, saved to both their library and Private Podcast RSS feed.',
                inputSchema: {},
            },
            async () => {
                if (!user.isPro && !isAdminClerkId(user.clerkId)) {
                    return this.proRequiredResponse('Personal Morning Briefing');
                }

                await this.rateLimitService.enforce(user.id, 'mcp-briefing', [
                    { limit: 2, windowSeconds: 3600, label: '2 per hour' },
                ]);

                const links = (await this.userArticlesService.findAllForUser(user.id))
                    .filter((ua) => !ua.isArchived && Boolean(ua.articleId))
                    .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
                    .slice(0, 10);

                const articleIds = links.map((ua) => ua.articleId).filter((id): id is string => Boolean(id));
                const articles = articleIds.length > 0 ? await this.articlesService.findByIds(articleIds) : [];
                const articleMap = new Map(articles.map((a) => [a.id, a]));

                const selected = links
                    .map((ua) => ({ ua, article: ua.articleId ? articleMap.get(ua.articleId) : undefined }))
                    .filter(({ ua, article }) => Boolean(article && (ua.summary || article.excerpt || article.content)))
                    .slice(0, 5);

                if (selected.length === 0) {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: 'Save at least 1 readable article to generate a Morning Briefing.' }],
                    };
                }

                const storiesContext = selected
                    .map(({ ua, article }, idx) => {
                        const body = (ua.summary || article?.excerpt || article?.content || '')
                            .replace(/\s+/g, ' ')
                            .trim()
                            .slice(0, 1400);
                        return `Story ${idx + 1}: ${article?.title}\nSource: ${article?.siteName || article?.url || 'LaterLeaf'}\nDetails: ${body}`;
                    })
                    .join('\n\n');

                const dateLabel = new Date().toLocaleDateString('en-US', {
                    month: 'short',
                    day: 'numeric',
                    year: 'numeric',
                });

                const scriptResult = await this.generationService.generateText({
                    model: 'pro',
                    systemInstruction:
                        'You are the calm, engaging host of LaterLeaf Morning Briefing. Write a natural spoken-word audio script (350-550 words) covering the user\'s saved stories with smooth transitions. Do not use Markdown, bullet points, or stage directions—write pure spoken prose ready for text-to-speech.',
                    prompt: `Date: ${dateLabel}\nStories (${selected.length}):\n\n${storiesContext}\n\nWrite today's LaterLeaf Morning Briefing script.`,
                });

                const script = scriptResult.text.trim();
                const speech = await this.genAiService.generateSpeech(script, true, {
                    voice: 'Puck',
                    speed: 1.0,
                    format: 'm4a',
                });

                const briefingKeyId = `briefing-${randomUUID().slice(0, 8)}`;
                const mimeType = speech.format === 'wav' ? 'audio/wav' : 'audio/mp4';
                const audioUrl = await this.storageService.uploadAudio(
                    briefingKeyId,
                    speech.audioBuffer,
                    user.id,
                    'podcast',
                    { format: speech.format, mimeType },
                );

                const title = `Morning Briefing — ${dateLabel}`;
                const savedBriefing = await this.userArticlesService.create({
                    userId: user.id,
                    pastedTitle: title,
                    pastedContent: script,
                    sourceType: 'paste',
                    summary: script,
                    audioLocation: audioUrl,
                    audioStatus: 'completed',
                    hasContent: true,
                    status: 'unread',
                    isBookmarked: false,
                    isLiked: false,
                    isArchived: false,
                    updatedAt: new Date(),
                    createdAt: new Date(),
                });

                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(
                                {
                                    id: `pasted-${savedBriefing.id}`,
                                    title,
                                    audioUrl,
                                    articleCount: selected.length,
                                    script,
                                },
                                null,
                                2,
                            ),
                        },
                    ],
                };
            },
        );

        return server;
    }
}
