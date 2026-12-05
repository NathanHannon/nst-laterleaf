import { Injectable, Logger } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { User } from '../users/entities/user.entity';
import { ArticlesService } from '../articles/articles.service';
import { UserArticlesService } from '../articles/user-articles.service';
import { CollectionsService } from '../collections/collections.service';
import { ArticleCollectionsService } from '../collections/article-collections.service';
import { GenAiService } from '../genai/gen-ai.service';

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
    ) {}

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

        return server;
    }
}
