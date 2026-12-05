import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FeatureFlag } from './feature-flag.entity';
import type { GenerationProviderName } from '../../genai/providers/generation-provider.interface';

const CACHE_TTL_MS = 30_000;

export const FEATURE_FLAG_KEYS = {
    GENERATION_PROVIDER: 'generation_provider',
    NEWSLETTER_INBOX: 'newsletter_inbox',
} as const;

@Injectable()
export class FeatureFlagsService {
    private readonly logger = new Logger(FeatureFlagsService.name);
    private cache = new Map<string, string>();
    private cacheExpiresAt = 0;

    constructor(
        @InjectRepository(FeatureFlag)
        private readonly repo: Repository<FeatureFlag>,
    ) {}

    private async ensureCacheLoaded(): Promise<void> {
        if (Date.now() < this.cacheExpiresAt) return;
        try {
            const rows = await this.repo.find();
            this.cache = new Map(rows.map((row) => [row.key, row.value]));
            this.cacheExpiresAt = Date.now() + CACHE_TTL_MS;
        } catch (error) {
            // Gracefully fall back to env defaults if migration hasn't run yet.
            this.logger.warn(`Feature flags DB read failed, using env defaults: ${error instanceof Error ? error.message : error}`);
            this.cacheExpiresAt = Date.now() + 10_000;
        }
    }

    async getValue(key: string, fallback: string): Promise<string> {
        await this.ensureCacheLoaded();
        return this.cache.get(key) ?? fallback;
    }

    async getBoolean(key: string, fallback = false): Promise<boolean> {
        const val = await this.getValue(key, fallback ? 'true' : 'false');
        return val.toLowerCase() === 'true';
    }

    async getGenerationProvider(): Promise<GenerationProviderName> {
        const envFallback = (process.env.GENERATION_PROVIDER || 'gemini').toLowerCase();
        const raw = (await this.getValue(FEATURE_FLAG_KEYS.GENERATION_PROVIDER, envFallback)).toLowerCase();
        return raw === 'openai' || raw === 'openai-compatible' ? 'openai-compatible' : 'gemini';
    }

    async listAll(): Promise<Array<{ key: string; value: string; description: string | null; updatedAt?: Date }>> {
        try {
            const rows = await this.repo.find({ order: { key: 'ASC' } });
            const byKey = new Map(rows.map((r) => [r.key, r]));

            const defaults: Array<{ key: string; value: string; description: string }> = [
                {
                    key: FEATURE_FLAG_KEYS.GENERATION_PROVIDER,
                    value: (process.env.GENERATION_PROVIDER || 'gemini').toLowerCase(),
                    description: 'Default AI text generation provider (gemini or openai)',
                },
                {
                    key: FEATURE_FLAG_KEYS.NEWSLETTER_INBOX,
                    value: process.env.NEWSLETTER_INBOX_ENABLED === 'true' ? 'true' : 'false',
                    description: 'Enable Newsletter-to-LaterLeaf inbound email feature',
                },
            ];

            for (const def of defaults) {
                if (!byKey.has(def.key)) {
                    byKey.set(def.key, {
                        key: def.key,
                        value: def.value,
                        description: def.description,
                        updatedAt: new Date(),
                    });
                }
            }

            return Array.from(byKey.values()).map((r) => ({
                key: r.key,
                value: r.value,
                description: r.description ?? null,
                updatedAt: r.updatedAt,
            }));
        } catch (error) {
            this.logger.warn(`Failed to list feature flags from DB: ${error instanceof Error ? error.message : error}`);
            return [
                {
                    key: FEATURE_FLAG_KEYS.GENERATION_PROVIDER,
                    value: (process.env.GENERATION_PROVIDER || 'gemini').toLowerCase(),
                    description: 'Default AI text generation provider (gemini or openai)',
                },
                {
                    key: FEATURE_FLAG_KEYS.NEWSLETTER_INBOX,
                    value: process.env.NEWSLETTER_INBOX_ENABLED === 'true' ? 'true' : 'false',
                    description: 'Enable Newsletter-to-LaterLeaf inbound email feature',
                },
            ];
        }
    }

    async setFlag(key: string, value: string, description?: string): Promise<FeatureFlag> {
        const existing = await this.repo.findOne({ where: { key } });
        const saved = await this.repo.save(
            this.repo.create({
                key,
                value,
                description: description ?? existing?.description ?? null,
                updatedAt: new Date(),
            }),
        );
        this.cache.set(key, value);
        this.cacheExpiresAt = Date.now() + CACHE_TTL_MS;
        return saved;
    }
}
