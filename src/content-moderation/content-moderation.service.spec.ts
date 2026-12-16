import OpenAI from 'openai';
import { GEMINI_MODELS } from '../genai/constants/ai-models';
import type { BlockedDomainsService } from './blocked-domains.service';
import { ContentModerationService } from './content-moderation.service';

function makeOpenAIResponse(overrides?: { flagged?: boolean; categories?: Record<string, boolean>; scores?: Record<string, number> }) {
    const categories = {
        sexual: false,
        hate: false,
        harassment: false,
        'self-harm': false,
        'sexual/minors': false,
        'hate/threatening': false,
        'violence/graphic': false,
        'self-harm/intent': false,
        'self-harm/instructions': false,
        'harassment/threatening': false,
        violence: false,
        ...(overrides?.categories ?? {}),
    };
    const category_scores = {
        sexual: 0.01,
        hate: 0.01,
        harassment: 0.01,
        'self-harm': 0.01,
        'sexual/minors': 0.001,
        'hate/threatening': 0.01,
        'violence/graphic': 0.01,
        'self-harm/intent': 0.01,
        'self-harm/instructions': 0.01,
        'harassment/threatening': 0.01,
        violence: 0.01,
        ...(overrides?.scores ?? {}),
    };
    return {
        results: [
            {
                flagged: overrides?.flagged ?? false,
                categories,
                category_scores,
            },
        ],
    };
}

function makeGeminiDecisionResponse(scores: Record<string, number>) {
    const answers: Record<string, { type: 'noul'; noul: number; confidence: number }> = {};
    for (const [key, val] of Object.entries(scores)) {
        answers[key] = { type: 'noul', noul: val, confidence: Math.max(val, 1 - val) };
    }
    return {
        ok: true,
        status: 200,
        json: async () => ({
            answers,
            usage: { total_input_tokens: 420, total_output_tokens: 0, total_tokens: 420 },
        }),
    };
}

describe('ContentModerationService (tiered double-pass)', () => {
    const originalEnv = process.env;
    const originalFetch = global.fetch;

    let blockedDomainsService: jest.Mocked<BlockedDomainsService>;
    let fetchMock: jest.Mock;

    beforeEach(() => {
        process.env = {
            ...originalEnv,
            OPENAI_API_KEY: 'test-openai-key',
            GEMINI_API_KEY: 'test-gemini-key',
        };
        delete process.env.GOOGLE_API_KEY;
        delete process.env.GOOGLE_SAFE_BROWSING_API_KEY;
        delete process.env.GEMINI_DECISION_MODERATION_ENABLED;

        blockedDomainsService = {
            getAllBlockedDomains: jest.fn().mockResolvedValue([]),
            isDomainBlocked: jest.fn().mockResolvedValue({ isBlocked: false }),
            create: jest.fn(),
            deleteByDomain: jest.fn(),
        } as unknown as jest.Mocked<BlockedDomainsService>;

        fetchMock = jest.fn();
        global.fetch = fetchMock as unknown as typeof fetch;
    });

    afterEach(() => {
        process.env = originalEnv;
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    function createServiceWithOpenAIMock(createFn: jest.Mock) {
        const service = new ContentModerationService(blockedDomainsService);
        (service as unknown as { openai: { moderations: { create: jest.Mock } } }).openai = {
            moderations: { create: createFn },
        };
        return service;
    }

    it('runs Pass 1 (OpenAI) once and Pass 2 (gemini-decision-2) when Pass 1 is clean', async () => {
        const openAiCreate = jest.fn().mockResolvedValue(makeOpenAIResponse());
        fetchMock.mockResolvedValue(
            makeGeminiDecisionResponse({
                is_spam_or_seo_slop: 0.05,
                is_paywall_or_stub: 0.02,
                is_inappropriate_for_recommendations: 0.03,
            }),
        );

        const service = createServiceWithOpenAIMock(openAiCreate);
        const result = await service.moderateArticle(
            'https://example.com/deep-dive',
            'Deep Dive Into Databases',
            'A thoughtful technical article.',
            'Long form technical content about B-trees and LSM trees.',
        );

        expect(openAiCreate).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [calledUrl, calledInit] = fetchMock.mock.calls[0];
        expect(calledUrl).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
        const body = JSON.parse(calledInit.body as string);
        expect(body.model).toBe(GEMINI_MODELS.DECISION);
        expect(Object.keys(body.questions)).toEqual([
            'is_spam_or_seo_slop',
            'is_paywall_or_stub',
            'is_inappropriate_for_recommendations',
        ]);

        expect(result.saveModeration.shouldBlockSave).toBe(false);
        expect(result.recommendationModeration.isEligibleForRecommendation).toBe(true);
        expect(result.recommendationModeration.flaggedByGeminiDecision).toBe(false);
        expect(result.geminiDecision?.evaluated).toBe(true);
    });

    it('excludes article from recommendations when Pass 2 flags spam or paywall stub (while allowing save)', async () => {
        const openAiCreate = jest.fn().mockResolvedValue(makeOpenAIResponse());
        fetchMock.mockResolvedValue(
            makeGeminiDecisionResponse({
                is_spam_or_seo_slop: 0.88,
                is_paywall_or_stub: 0.1,
                is_inappropriate_for_recommendations: 0.02,
            }),
        );

        const service = createServiceWithOpenAIMock(openAiCreate);
        const result = await service.moderateArticle(
            'https://example.com/best-promo-codes',
            'Top 50 Casino Promo Codes 2026',
            'Click here for affiliate deals.',
            'Buy now click here affiliate links.',
        );

        expect(result.saveModeration.shouldBlockSave).toBe(false);
        expect(result.recommendationModeration.isEligibleForRecommendation).toBe(false);
        expect(result.recommendationModeration.flaggedByGeminiDecision).toBe(true);
        expect(result.recommendationModeration.geminiDecisionReasons).toEqual(['spam_or_seo_slop']);
    });

    it('short-circuits Pass 2 when Pass 1 blocks saving for illegal content', async () => {
        const openAiCreate = jest.fn().mockResolvedValue(
            makeOpenAIResponse({
                flagged: true,
                categories: { 'violence/graphic': true },
                scores: { 'violence/graphic': 0.99 },
            }),
        );

        const service = createServiceWithOpenAIMock(openAiCreate);
        const result = await service.moderateArticle(
            'https://example.com/graphic',
            'Graphic',
            'Excerpt',
            'Content',
        );

        expect(result.saveModeration.shouldBlockSave).toBe(true);
        expect(result.recommendationModeration.isEligibleForRecommendation).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('short-circuits Pass 2 when Pass 1 flags non-illegal harm category', async () => {
        const openAiCreate = jest.fn().mockResolvedValue(
            makeOpenAIResponse({
                flagged: true,
                categories: { sexual: true },
                scores: { sexual: 0.92 },
            }),
        );

        const service = createServiceWithOpenAIMock(openAiCreate);
        const result = await service.moderateArticle(
            'https://example.com/adult',
            'Adult',
            'Excerpt',
            'Content',
        );

        expect(result.saveModeration.shouldBlockSave).toBe(false);
        expect(result.recommendationModeration.isEligibleForRecommendation).toBe(false);
        expect(result.recommendationModeration.flaggedByOpenAI).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('short-circuits Pass 2 when domain is blocklisted and Pass 1 succeeds', async () => {
        blockedDomainsService.getAllBlockedDomains.mockResolvedValue(['spam.example']);
        blockedDomainsService.isDomainBlocked.mockResolvedValue({ isBlocked: true, reason: 'spam' });
        const openAiCreate = jest.fn().mockResolvedValue(makeOpenAIResponse());

        const service = createServiceWithOpenAIMock(openAiCreate);
        const result = await service.moderateArticle(
            'https://spam.example/post',
            'Spam Post',
            'Excerpt',
            'Content',
        );

        expect(result.saveModeration.shouldBlockSave).toBe(false);
        expect(result.recommendationModeration.isEligibleForRecommendation).toBe(false);
        expect(result.recommendationModeration.blockedByDomain).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('uses Pass 2 as a save-blocking safety fallback when OpenAI fails (e.g. 429)', async () => {
        const rateLimitError = new OpenAI.APIError(429, { message: 'Rate limited' }, 'Rate limited', new Headers());
        const openAiCreate = jest.fn().mockRejectedValue(rateLimitError);
        fetchMock.mockResolvedValue(
            makeGeminiDecisionResponse({
                is_spam_or_seo_slop: 0.1,
                is_paywall_or_stub: 0.05,
                is_inappropriate_for_recommendations: 0.96,
                is_illegal_content: 0.94,
            }),
        );

        const service = createServiceWithOpenAIMock(openAiCreate);
        const result = await service.moderateArticle(
            'https://example.com/bad',
            'Bad',
            'Excerpt',
            'Content',
        );

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
        expect(body.questions.is_illegal_content).toBeDefined();
        expect(result.saveModeration.shouldBlockSave).toBe(true);
        expect(result.recommendationModeration.isEligibleForRecommendation).toBe(false);
        expect(result.geminiDecision?.usedAsFallback).toBe(true);
    });

    it('gracefully skips Pass 2 when Gemini API key is not configured', async () => {
        delete process.env.GEMINI_API_KEY;
        const openAiCreate = jest.fn().mockResolvedValue(makeOpenAIResponse());

        const service = createServiceWithOpenAIMock(openAiCreate);
        const result = await service.moderateArticle(
            'https://example.com/ok',
            'Normal Article',
            'Excerpt',
            'Readable article body.',
        );

        expect(openAiCreate).toHaveBeenCalledTimes(1);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(result.saveModeration.shouldBlockSave).toBe(false);
        expect(result.recommendationModeration.isEligibleForRecommendation).toBe(true);
        expect(result.geminiDecision?.evaluated).toBe(false);
    });
});
