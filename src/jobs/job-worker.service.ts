import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Job } from 'pg-boss';
import { ArticlesService } from '../articles/articles.service';
import { UserArticlesService } from '../articles/user-articles.service';
import { ArticleChunksService } from '../articles/article-chunks.service';
import { GenAiService } from '../genai/gen-ai.service';
import { StorageService } from '../storage/storage.service';
import { JobQueueService } from './job-queue.service';
import type { GenerationProviderName } from '../genai/providers/generation-provider.interface';

interface SummaryJobData {
    articleId: string;
    userId: string;
    content: string;
    isPro: boolean;
    language?: string;
    provider?: GenerationProviderName;
}
interface AudioJobData {
    articleId: string;
    userId: string;
    title: string;
    content: string;
    duration?: 'short' | 'medium' | 'long';
    style?: 'casual' | 'professional' | 'educational';
    voices?: string;
    personaId?: string;
    language?: string;
}
interface ChunkingJobData {
    articleId: string;
}
interface EmbeddingBackfillJobData {
    userId: string;
}

/**
 * workers for the summary-pro, audio-generation, and article-chunking
 * queues. Uses OnModuleInit/OnModuleDestroy as the Nest equivalent of LB's
 * `@lifeCycleObserver('services')` group.
 */
@Injectable()
export class JobWorkerService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(JobWorkerService.name);

    constructor(
        private readonly jobQueueService: JobQueueService,
        private readonly genAiService: GenAiService,
        private readonly storageService: StorageService,
        private readonly userArticlesService: UserArticlesService,
        private readonly articlesService: ArticlesService,
        private readonly articleChunksService: ArticleChunksService,
    ) { }

    async onModuleInit(): Promise<void> {
        await this.start();
    }

    async onModuleDestroy(): Promise<void> {
        await this.stop();
    }

    async start(): Promise<void> {
        if (process.env.DISABLE_JOB_WORKERS === 'true') {
            this.logger.log('DISABLE_JOB_WORKERS=true — skipping pg-boss worker registration.');
            return;
        }

        // Ensure the queue service (pg-boss) is fully started before registering workers.
        // pg-boss start() is idempotent — safe to call again even if already started.
        await this.jobQueueService.start();
        this.logger.log('Starting Job Workers...');
        const boss = this.jobQueueService.getBoss();

        await boss.work<SummaryJobData>(
            'summary-pro',
            { localConcurrency: 2, pollingIntervalSeconds: 2 },
            async (jobs: Job<SummaryJobData>[]) => {
                for (const job of jobs) await this.processSummaryJob(job.data);
            },
        );

        await boss.work<AudioJobData>(
            'audio-generation',
            { localConcurrency: 1, pollingIntervalSeconds: 3 },
            async (jobs: Job<AudioJobData>[]) => {
                for (const job of jobs) await this.processAudioJob(job.data);
            },
        );

        // Throughput comes from batchSize rather than multiple concurrent pollers.
        await boss.work<ChunkingJobData>(
            'article-chunking',
            { localConcurrency: 1, batchSize: 25, pollingIntervalSeconds: 5 },
            async (jobs: Job<ChunkingJobData>[]) => {
                for (const job of jobs) await this.processChunkingJob(job.data);
            },
        );

        await boss.work<EmbeddingBackfillJobData>(
            'backfill-user-embeddings',
            { localConcurrency: 1, pollingIntervalSeconds: 10 },
            async (jobs: Job<EmbeddingBackfillJobData>[]) => {
                for (const job of jobs) await this.processEmbeddingBackfillJob(job.data);
            },
        );

        this.logger.log('Job Workers started.');
    }

    private async findUserArticleForJob(userId: string, articleId: string) {
        if (articleId.startsWith('pasted-')) {
            const userArticle = await this.userArticlesService.findById(articleId.slice('pasted-'.length));
            return userArticle && userArticle.userId === userId ? userArticle : null;
        }
        return this.userArticlesService.findByUserAndArticle(userId, articleId);
    }

    private async processSummaryJob(data: SummaryJobData) {
        const { articleId, userId, content, isPro, language, provider } = data;
        this.logger.log(`[Worker] Processing summary for article ${articleId} (Pro: ${isPro}, Lang: ${language ?? 'en'})`);
        try {
            const summary = await this.genAiService.generateSummary(content, isPro, undefined, language, provider);
            if (summary) {
                const userArticle = await this.findUserArticleForJob(userId, articleId);
                if (userArticle) {
                    await this.userArticlesService.updateById(userArticle.id, {
                        summary,
                        summaryStatus: 'completed',
                        summaryLanguage: language ?? 'en',
                    });
                    this.logger.log(`[Worker] Summary saved for ${articleId}`);
                } else {
                    this.logger.warn(`[Worker] UserArticle not found for ${articleId} (User: ${userId})`);
                }
            }
        } catch (error) {
            this.logger.error(`[Worker] Summary job failed for ${articleId}:`, error);
            throw error;
        }
    }

    private async processAudioJob(data: AudioJobData) {
        const { articleId, userId, title, content, duration, style, voices, personaId, language } = data;
        this.logger.log(`[Worker] Processing audio for article ${articleId}`);
        try {
            const script = await this.genAiService.generatePodcastScript(title, content, { duration, style, personaId, language });
            const audioResult = await this.genAiService.generatePodcastAudio(script, true, voices);
            const publicUrl = await this.storageService.uploadAudio(articleId, audioResult.audioBuffer, userId, 'podcast', {
                format: audioResult.format,
                mimeType: audioResult.mimeType,
            });
            const userArticle = await this.findUserArticleForJob(userId, articleId);
            if (userArticle) {
                await this.userArticlesService.updateById(userArticle.id, {
                    audioLocation: publicUrl,
                    audioStatus: 'completed',
                    podcastScript: {
                        script,
                        generatedAt: new Date().toISOString(),
                        duration: duration ?? 'medium',
                        style: style ?? 'casual',
                        voices: voices ?? 'zephyr-charon',
                        personaId: personaId ?? 'zephyr-charon',
                        format: audioResult.format,
                        mimeType: audioResult.mimeType,
                    },
                    updatedAt: new Date(),
                });
                this.logger.log(`[Worker] Audio saved for ${articleId}`);
            } else {
                this.logger.warn(`[Worker] UserArticle not found for ${articleId} (User: ${userId})`);
            }
        } catch (error) {
            this.logger.error(`[Worker] Audio job failed for ${articleId}:`, error);
            try {
                const userArticle = await this.findUserArticleForJob(userId, articleId);
                if (userArticle) await this.userArticlesService.updateById(userArticle.id, { audioStatus: 'failed' });
            } catch (dbError) {
                this.logger.error('[Worker] Failed to update audio failure status:', dbError);
            }
            throw error;
        }
    }

    private async processChunkingJob(data: ChunkingJobData) {
        const { articleId } = data;
        this.logger.log(`[Worker] Processing chunking for article ${articleId}`);
        try {
            const article = await this.articlesService.findById(articleId);
            if (!article?.content) {
                this.logger.warn(`[Worker] Article ${articleId} not found or has no content`);
                return;
            }
            const existingChunksCount = await this.articleChunksService.countByArticleId(article.id);
            if (existingChunksCount > 0) {
                this.logger.log(`[Worker] Chunks already exist for article ${article.id}, skipping.`);
                return;
            }
            const chunks = this.genAiService.chunkText(article.content);
            this.logger.log(`[Worker] Chunking article ${article.id} into ${chunks.length} chunks`);
            for (let i = 0; i < chunks.length; i++) {
                let embedding: number[] = [];
                try {
                    embedding = await this.genAiService.generateEmbeddings(chunks[i], {
                        purpose: 'article_storage',
                        contextId: `${article.id}-chunk-${i}`,
                    });
                } catch (e) {
                    this.logger.error(`[Worker] Failed to generate embedding for chunk ${i} of article ${article.id}`, e);
                }
                await this.articleChunksService.create({
                    articleId: article.id,
                    chunkText: chunks[i],
                    chunkIndex: i,
                    chunkEmbedding: embedding.length > 0 ? embedding : undefined,
                });
            }
            this.logger.log(`[Worker] Successfully chunked article ${articleId}`);
        } catch (error) {
            this.logger.error(`[Worker] Chunking job failed for ${articleId}:`, error);
            throw error;
        }
    }

    private async processEmbeddingBackfillJob(data: EmbeddingBackfillJobData) {
        const { userId } = data;
        this.logger.log(`[Worker] Backfilling embeddings for user ${userId}`);
        try {
            const unindexedDocs = await this.userArticlesService.findUnindexedPastedForUser(userId, 100);
            for (const doc of unindexedDocs) {
                try {
                    const text = `${doc.pastedTitle || ''}\n${doc.pastedContent.slice(0, 24_000)}`;
                    const embedding = await this.genAiService.generateEmbeddings(text, {
                        purpose: 'article_storage',
                        contextId: `pasted-${doc.id}`,
                    });
                    if (embedding.length > 0) {
                        await this.userArticlesService.savePastedEmbedding(doc.id, userId, embedding);
                    }
                } catch (err) {
                    this.logger.warn(
                        `[Worker] Failed to backfill embedding for document ${doc.id}: ${err instanceof Error ? err.message : err}`,
                    );
                }
            }

            const unindexedArticles = await this.userArticlesService.findUnindexedArticlesForUser(userId, 100);
            for (const article of unindexedArticles) {
                try {
                    if (!article.hasEmbedding) {
                        const text = `${article.title || ''}\n${article.content}`;
                        const embedding = await this.genAiService.generateEmbeddings(text, {
                            purpose: 'article_storage',
                            contextId: article.id,
                        });
                        if (embedding.length > 0) {
                            await this.articlesService.saveEmbedding(article.id, embedding);
                        }
                    }
                    if (!article.hasChunks) {
                        await this.jobQueueService.addChunkingJob({ articleId: article.id });
                    }
                } catch (err) {
                    this.logger.warn(
                        `[Worker] Failed to backfill embedding for article ${article.id}: ${err instanceof Error ? err.message : err}`,
                    );
                }
            }

            this.logger.log(
                `[Worker] Backfill completed for user ${userId} (${unindexedDocs.length} docs, ${unindexedArticles.length} articles)`,
            );
        } catch (error) {
            this.logger.error(`[Worker] Embedding backfill failed for user ${userId}:`, error);
            throw error;
        }
    }

    async stop(): Promise<void> {
        const boss = this.jobQueueService.getBoss();
        await Promise.all([
            boss.offWork('summary-pro'),
            boss.offWork('audio-generation'),
            boss.offWork('article-chunking'),
            boss.offWork('backfill-user-embeddings'),
        ]);
    }
}
