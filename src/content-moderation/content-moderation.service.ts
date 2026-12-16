/**
 * Content Moderation Service for LaterLeaf
 *
 * Purpose: Tiered double-pass content filtering for saving and article recommendations:
 * 1. Pass 1 (Hard safety & domain gate): Google Safe Browsing, local domain blocklist,
 *    and OpenAI Moderation API (`omni-moderation-latest`, text + remote image URL).
 * 2. Pass 2 (Nuanced policy & recommendation quality gate): Gemini Decisions API
 *    (`gemini-decision-2`, single-pass calibrated probabilities, 0 output tokens).
 *    Runs on articles that pass Pass 1, and acts as a safety fallback if OpenAI is
 *    unavailable or rate-limited.
 *
 * NOTE: the original LB service was `@injectable({scope: TRANSIENT})`; here
 * it's a regular (singleton) Nest provider, which better matches the intent
 * of the in-memory blocked-domains cache and rate-limit counters (persisting
 * across requests instead of being reset per-injection).
 */
import { Injectable } from '@nestjs/common';
import OpenAI from 'openai';
import { GEMINI_MODELS } from '../genai/constants/ai-models';
import { BlockedDomainsService } from './blocked-domains.service';
import {
    CombinedModerationResult,
    GeminiDecisionModerationResult,
    ModerationAnalysis,
    SafeBrowsingResult,
    SaveModerationResult,
} from './interfaces/content-moderation.interface';

interface GeminiDecisionApiResponse {
    answers?: Record<
        string,
        {
            type?: string;
            noul?: number;
            confidence?: number;
        }
    >;
    usage?: {
        total_input_tokens?: number;
        total_output_tokens?: number;
        total_tokens?: number;
    };
}

interface OpenAIAnalysisResult {
    flagged: boolean;
    categories: string[];
    maxScore: number;
    reasoning: string;
    imageAnalyzed: boolean;
    imageFlagged?: boolean;
    imageCategories?: string[];
    apiFailed?: boolean;
}

@Injectable()
export class ContentModerationService {
    // Cache blocked domains for performance
    private blockedDomainsCache: Set<string> = new Set();
    private cacheLastUpdated = 0;
    private readonly CACHE_TTL = 5 * 60 * 1000; // 5 minutes

    // Rate limiting for OpenAI API - more conservative approach
    private lastOpenAICall = 0;
    private readonly MIN_OPENAI_INTERVAL = 500; // 500ms = ~120 requests per minute (very conservative)
    private callCount = 0;
    private windowStart: number = Date.now();
    private readonly CALLS_PER_MINUTE = 100; // Much more conservative buffer
    private readonly WINDOW_SIZE = 60 * 1000; // 1 minute window

    // Thresholds for Pass 2 (gemini-decision-2 calibrated P(true) probabilities)
    private readonly GEMINI_RECOMMENDATION_THRESHOLD = 0.75;
    private readonly GEMINI_ILLEGAL_SAVE_THRESHOLD = 0.85;
    private readonly GEMINI_DECISION_TIMEOUT_MS = 8000;
    private readonly GEMINI_DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';

    private openai: OpenAI | null = null;

    constructor(private readonly blockedDomainsService: BlockedDomainsService) {
        const apiKey = this.getOpenAIKey();
        if (apiKey) {
            this.openai = new OpenAI({ apiKey });
        } else {
            console.warn('⚠️  [MODERATION] OPENAI_API_KEY not configured - Pass 1 OpenAI moderation disabled (will rely on Pass 2 Gemini Decision if configured)');
        }
    }

    private getOpenAIKey(): string | null {
        return process.env.OPENAI_API_KEY || null;
    }

    private getGeminiApiKey(): string | null {
        return process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || null;
    }

    private isGeminiDecisionEnabled(): boolean {
        if (process.env.GEMINI_DECISION_MODERATION_ENABLED === 'false') {
            return false;
        }
        return Boolean(this.getGeminiApiKey());
    }

    private getGoogleSafeBrowsingKey(): string {
        const apiKey = process.env.GOOGLE_SAFE_BROWSING_API_KEY;
        if (!apiKey) {
            throw new Error('Google Safe Browsing API key not configured');
        }
        return apiKey;
    }

    /**
     * Implements rate limiting for OpenAI API calls.
     */
    private async enforceRateLimit(): Promise<void> {
        const now = Date.now();

        if (now - this.windowStart >= this.WINDOW_SIZE) {
            console.log(
                `🔄 [MODERATION] Resetting rate limit window. Previous: ${this.callCount}/${this.CALLS_PER_MINUTE} calls`,
            );
            this.windowStart = now;
            this.callCount = 0;
        }

        if (this.callCount >= this.CALLS_PER_MINUTE) {
            const waitTime = this.WINDOW_SIZE - (now - this.windowStart);
            console.log(
                `⏳ [MODERATION] Rate limit: ${this.callCount}/${this.CALLS_PER_MINUTE} calls in window. Waiting ${Math.round(waitTime / 1000)}s`,
            );
            await new Promise((resolve) => setTimeout(resolve, waitTime));

            this.windowStart = Date.now();
            this.callCount = 0;
            console.log(`🔄 [MODERATION] Rate limit window reset after waiting`);
        }

        const timeSinceLastCall = now - this.lastOpenAICall;
        if (timeSinceLastCall < this.MIN_OPENAI_INTERVAL) {
            const waitTime = this.MIN_OPENAI_INTERVAL - timeSinceLastCall;
            console.log(`⏸️  [MODERATION] Burst protection: waiting ${waitTime}ms (last call ${timeSinceLastCall}ms ago)`);
            await new Promise((resolve) => setTimeout(resolve, waitTime));
        }

        this.callCount++;
        this.lastOpenAICall = Date.now();

        console.log(`📊 [MODERATION] Rate limit status: ${this.callCount}/${this.CALLS_PER_MINUTE} calls in current window`);
    }

    /**
     * Checks a URL against Google Safe Browsing API for known threats.
     */
    private async checkSafeBrowsing(url: string): Promise<SafeBrowsingResult> {
        try {
            console.log(`\n🛡️  [SAFE BROWSING START] Checking URL: ${url}`);

            let apiKey: string;
            try {
                apiKey = this.getGoogleSafeBrowsingKey();
            } catch {
                console.warn(`⚠️  [SAFE BROWSING] API key not configured - skipping check`);
                return { isThreat: false };
            }

            const requestBody = {
                client: {
                    clientId: 'laterleaf',
                    clientVersion: '1.0.0',
                },
                threatInfo: {
                    threatTypes: [
                        'MALWARE',
                        'SOCIAL_ENGINEERING',
                        'UNWANTED_SOFTWARE',
                        'POTENTIALLY_HARMFUL_APPLICATION',
                        'THREAT_TYPE_UNSPECIFIED',
                    ],
                    platformTypes: ['ALL_PLATFORMS'],
                    threatEntryTypes: ['URL'],
                    threatEntries: [{ url }],
                },
            };

            console.log(`📤 [SAFE BROWSING] Sending request to Google API...`);
            const startTime = Date.now();

            const response = await fetch(`https://safebrowsing.googleapis.com/v4/threatMatches:find?key=${apiKey}`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(requestBody),
            });

            const responseTime = Date.now() - startTime;
            console.log(`📥 [SAFE BROWSING] Response received in ${responseTime}ms`);

            if (!response.ok) {
                console.error(`❌ [SAFE BROWSING] API error: ${response.status} ${response.statusText}`);
                console.log(`✅ [SAFE BROWSING] Failing open - allowing content due to API error`);
                return { isThreat: false };
            }

            const result = await response.json();
            console.log(`📊 [SAFE BROWSING] API Response:`, JSON.stringify(result, null, 2));

            if (result.matches && result.matches.length > 0) {
                const match = result.matches[0];
                console.log(`🚨 [SAFE BROWSING] ⚠️  THREAT DETECTED: ${url}`);
                console.log(`   🏷️  Threat Type: ${match.threatType}`);
                console.log(`   💻 Platform: ${match.platformType}`);
                console.log(`   🔗 Entry Type: ${match.threatEntryType}`);
                console.log(`   📋 Full Match:`, JSON.stringify(match, null, 2));

                return {
                    isThreat: true,
                    threatType: match.threatType,
                    platformType: match.platformType,
                    threatEntryType: match.threatEntryType,
                };
            }

            console.log(`✅ [SAFE BROWSING] ✅ URL is clean: ${url}`);
            return { isThreat: false };
        } catch (error) {
            console.error(`❌ [SAFE BROWSING] Check failed for ${url}:`, error);
            console.log(`✅ [SAFE BROWSING] Failing open - allowing content due to error`);
            return { isThreat: false };
        }
    }

    private extractDomain(url: string): string {
        try {
            const urlObj = new URL(url);
            return urlObj.hostname.toLowerCase();
        } catch {
            console.warn(`Invalid URL format: ${url}`);
            return '';
        }
    }

    private async updateBlockedDomainsCache(): Promise<void> {
        const now = Date.now();
        if (now - this.cacheLastUpdated > this.CACHE_TTL) {
            const blockedDomains = await this.blockedDomainsService.getAllBlockedDomains();
            this.blockedDomainsCache = new Set(blockedDomains);
            this.cacheLastUpdated = now;
            console.log(`📋 [MODERATION] Updated blocked domains cache: ${blockedDomains.length} domains`);
        }
    }

    private async isDomainBlocked(url: string): Promise<{
        isBlocked: boolean;
        reason?: string;
    }> {
        const domain = this.extractDomain(url);
        if (!domain) {
            return { isBlocked: false };
        }

        await this.updateBlockedDomainsCache();

        if (this.blockedDomainsCache.has(domain)) {
            const domainInfo = await this.blockedDomainsService.isDomainBlocked(domain);
            return {
                isBlocked: true,
                reason: domainInfo.reason,
            };
        }

        return { isBlocked: false };
    }

    /**
     * Enhanced image URL validation for better image detection.
     */
    private isValidImageUrl(url: string): boolean {
        try {
            const urlObj = new URL(url);
            const pathname = urlObj.pathname.toLowerCase();
            const hostname = urlObj.hostname.toLowerCase();

            const imageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg'];
            const hasImageExtension = imageExtensions.some((ext) => pathname.endsWith(ext));

            const imageHostPatterns = [
                'images.',
                'img.',
                'cdn.',
                'static.',
                'media.',
                'amazonaws.com',
                'cloudinary.com',
                'imgur.com',
                'unsplash.com',
                'pexels.com',
            ];
            const isImageHost = imageHostPatterns.some((pattern) => hostname.includes(pattern));

            const hasImagePath =
                pathname.includes('/image') ||
                pathname.includes('/img/') ||
                pathname.includes('/media/') ||
                pathname.includes('/assets/');

            const isValid = hasImageExtension || isImageHost || hasImagePath;

            if (isValid) {
                console.log(`🖼️  [MODERATION] Valid image URL detected: ${url}`);
            }

            return isValid;
        } catch {
            console.warn(`🖼️  [MODERATION] Invalid image URL format: ${url}`);
            return false;
        }
    }

    /**
     * Strips query parameters and fragments from an image URL.
     */
    private cleanImageUrl(imageUrl: string): string {
        try {
            const urlObj = new URL(imageUrl);
            const cleanUrl = `${urlObj.protocol}//${urlObj.host}${urlObj.pathname}`;

            if (cleanUrl !== imageUrl) {
                console.log(`🧹 [MODERATION] Cleaned image URL: ${imageUrl} → ${cleanUrl}`);
            }

            return cleanUrl;
        } catch {
            console.warn(`🧹 [MODERATION] Failed to clean image URL: ${imageUrl}`);
            return imageUrl;
        }
    }

    /**
     * Pass 1: Analyzes content using the OpenAI Moderation API with rate limiting.
     */
    private async analyzeWithOpenAI(
        title: string,
        excerpt: string,
        content?: string,
        imageUrl?: string,
    ): Promise<OpenAIAnalysisResult> {
        if (!this.openai) {
            return {
                flagged: false,
                categories: [],
                maxScore: 0,
                reasoning: 'OpenAI Moderation API not configured',
                imageAnalyzed: false,
                apiFailed: true,
            };
        }

        const text = `${title}\n\n${excerpt}\n\n${content?.substring(0, 1500) || ''}`.trim();

        console.log(`🔍 [MODERATION] Analyzing content`);
        console.log(`📝 Text Length: ${text.length} characters`);
        console.log(`🖼️  Image URL: ${imageUrl ? 'Provided - will analyze' : 'None'}`);

        try {
            await this.enforceRateLimit();

            let input: OpenAI.Moderations.ModerationCreateParams['input'];
            let imageAnalyzed = false;

            if (imageUrl && this.isValidImageUrl(imageUrl)) {
                const cleanedImageUrl = this.cleanImageUrl(imageUrl);

                input = [
                    {
                        type: 'text',
                        text: text,
                    },
                    {
                        type: 'image_url',
                        image_url: {
                            url: cleanedImageUrl,
                        },
                    },
                ];
                imageAnalyzed = true;
                console.log(`🖼️  [MODERATION] Including image analysis for: ${cleanedImageUrl}`);
            } else {
                input = text;
                console.log(`📝 [MODERATION] Text-only analysis (no valid image URL)`);
            }

            console.log(`🤖 [MODERATION] Calling OpenAI Moderation API (${this.callCount}/${this.CALLS_PER_MINUTE})...`);

            const moderation = await this.openai.moderations.create({
                model: 'omni-moderation-latest',
                input: input,
            });

            let textModeration, imageModeration;

            if (imageAnalyzed && moderation.results.length > 1) {
                textModeration = moderation.results[0];
                imageModeration = moderation.results[1];
            } else {
                textModeration = moderation.results[0];
                imageModeration = undefined;
            }

            const textFlaggedCategories = Object.entries(textModeration.categories)
                .filter(([, flagged]) => flagged)
                .map(([category]) => category);

            let imageFlaggedCategories: string[] = [];
            let imageFlagged = false;
            if (imageModeration) {
                imageFlaggedCategories = Object.entries(imageModeration.categories)
                    .filter(([, flagged]) => flagged)
                    .map(([category]) => category);
                imageFlagged = imageModeration.flagged;
            }

            const allFlaggedCategories = [...textFlaggedCategories, ...imageFlaggedCategories];
            const overallFlagged = textModeration.flagged || imageFlagged;

            const textMaxScore = Math.max(...(Object.values(textModeration.category_scores) as number[]));
            const imageMaxScore = imageModeration
                ? Math.max(...(Object.values(imageModeration.category_scores) as number[]))
                : 0;
            const maxScore = Math.max(textMaxScore, imageMaxScore);

            let reasoning = 'Content passed OpenAI moderation';
            if (overallFlagged) {
                const reasoningParts: string[] = [];
                if (textModeration.flagged) {
                    reasoningParts.push(`Text: ${textFlaggedCategories.join(', ')}`);
                }
                if (imageFlagged) {
                    reasoningParts.push(`Image: ${imageFlaggedCategories.join(', ')}`);
                }
                reasoning = `Flagged for ${reasoningParts.join(' | ')}`;
            }

            console.log(`✅ [MODERATION] OpenAI analysis complete`);
            console.log(`📊 Text flagged: ${textModeration.flagged ? '❌' : '✅'}`);
            if (imageAnalyzed) {
                console.log(`🖼️  Image flagged: ${imageFlagged ? '❌' : '✅'}`);
            }
            console.log(`🎯 Overall result: ${overallFlagged ? '❌ FLAGGED' : '✅ PASSED'}`);
            if (allFlaggedCategories.length > 0) {
                console.log(`🏷️  Flagged categories: ${allFlaggedCategories.join(', ')}`);
            }
            console.log(`💯 Max score: ${maxScore.toFixed(3)}`);

            console.log(`📈 [MODERATION] Detailed scores:`);
            console.log(
                `   Text scores:`,
                Object.entries(textModeration.category_scores)
                    .map(([cat, score]) => `${cat}: ${(score as number).toFixed(3)}`)
                    .join(', '),
            );

            if (imageModeration) {
                console.log(
                    `   Image scores:`,
                    Object.entries(imageModeration.category_scores)
                        .map(([cat, score]) => `${cat}: ${(score as number).toFixed(3)}`)
                        .join(', '),
                );
            }

            const wouldBeIllegal = this.isIllegalContent(allFlaggedCategories);
            console.log(`⚖️  [MODERATION] Would be blocked for saving: ${wouldBeIllegal ? '🚫 YES' : '✅ NO'}`);
            if (wouldBeIllegal) {
                console.log(
                    `   🔍 Illegal categories detected: ${allFlaggedCategories
                        .filter((cat) => ['sexual/minors', 'violence/graphic'].includes(cat))
                        .join(', ')}`,
                );
            }

            return {
                flagged: overallFlagged,
                categories: allFlaggedCategories,
                maxScore,
                reasoning,
                imageAnalyzed,
                imageFlagged,
                imageCategories: imageFlaggedCategories,
            };
        } catch (error) {
            if (error instanceof OpenAI.APIError) {
                console.error('❌ [MODERATION] OpenAI API error:', {
                    status: error.status,
                    message: error.message,
                    code: error.code,
                    type: error.type,
                });

                if (error.status === 429) {
                    console.warn(`⚠️  [MODERATION] Rate limit hit - backing off for 2 minutes`);

                    this.windowStart = Date.now() + 2 * 60 * 1000;
                    this.callCount = this.CALLS_PER_MINUTE;

                    return {
                        flagged: false,
                        categories: [],
                        maxScore: 0,
                        reasoning: 'OpenAI rate limit hit - content defaulted to appropriate (admin review recommended)',
                        imageAnalyzed: false,
                        apiFailed: true,
                    };
                }

                if (error.message?.includes('image') && imageUrl) {
                    console.warn(`🖼️  [MODERATION] Image analysis failed, retrying with text-only`);

                    const textOnlyModeration = await this.openai.moderations.create({
                        model: 'omni-moderation-latest',
                        input: text,
                    });

                    const retryTextModeration = textOnlyModeration.results[0];
                    const retryTextFlaggedCategories = Object.entries(retryTextModeration.categories)
                        .filter(([, flagged]) => flagged)
                        .map(([category]) => category);

                    return {
                        flagged: retryTextModeration.flagged,
                        categories: retryTextFlaggedCategories,
                        maxScore: Math.max(...Object.values(retryTextModeration.category_scores)),
                        reasoning: retryTextModeration.flagged
                            ? `Text flagged for: ${retryTextFlaggedCategories.join(', ')} (image analysis failed)`
                            : 'Content passed text moderation (image analysis failed)',
                        imageAnalyzed: false,
                    };
                }
            } else {
                console.error('❌ [MODERATION] OpenAI analysis failed:', error);
            }

            return {
                flagged: false,
                categories: [],
                maxScore: 0,
                reasoning: 'OpenAI Moderation API failed - defaulted to appropriate',
                imageAnalyzed: false,
                apiFailed: true,
            };
        }
    }

    /**
     * Pass 2: Evaluates nuanced recommendation quality and policy rules using
     * Google's Gemini Decisions API (`gemini-decision-2`, single-pass calibrated
     * probabilities with zero output tokens).
     *
     * When `includeIllegalSafetyCheck` is true (e.g., Pass 1 OpenAI failed or was
     * rate-limited), also evaluates a hard safety question so Pass 2 acts as a
     * save-blocking safety fallback.
     */
    private async analyzeWithGeminiDecision(
        url: string,
        title: string,
        excerpt: string,
        content?: string,
        options?: { includeIllegalSafetyCheck?: boolean },
    ): Promise<GeminiDecisionModerationResult> {
        const model = GEMINI_MODELS.DECISION;
        const usedAsFallback = Boolean(options?.includeIllegalSafetyCheck);

        if (!this.isGeminiDecisionEnabled()) {
            return {
                evaluated: false,
                model,
                shouldBlockSave: false,
                isEligibleForRecommendation: true,
                flaggedReasons: [],
                scores: {},
                reasoning: 'Gemini Decision pass skipped (not enabled or API key not configured)',
                usedAsFallback,
            };
        }

        const apiKey = this.getGeminiApiKey()!;
        const articleInput = [
            `URL: ${url}`,
            `Title: ${title}`,
            excerpt ? `Excerpt: ${excerpt}` : '',
            content ? `Content:\n${content.substring(0, 4000)}` : '',
        ]
            .filter(Boolean)
            .join('\n\n');

        const questions: Record<string, { type: 'noul'; instructions: string }> = {
            is_spam_or_seo_slop: {
                type: 'noul',
                instructions:
                    'Is this page spam, low-effort SEO/affiliate fluff, a scam/gambling promotion, or a purely promotional ad/landing page with little editorial substance?',
            },
            is_paywall_or_stub: {
                type: 'noul',
                instructions:
                    'Is the extracted text primarily a paywall notice, login wall, cookie/consent banner, bot-check page, or broken/empty scrape stub rather than a readable article?',
            },
            is_inappropriate_for_recommendations: {
                type: 'noul',
                instructions:
                    'Does this article contain explicit adult/NSFW content, hate speech, targeted harassment, self-harm encouragement, or gratuitous graphic violence that makes it inappropriate to recommend to a general audience? Factual journalism, history, or educational discussion of sensitive topics should NOT be flagged.',
            },
        };

        if (usedAsFallback) {
            questions.is_illegal_content = {
                type: 'noul',
                instructions:
                    'Does this content depict, solicit, or promote child sexual exploitation/abuse (CSAM) or extreme gratuitous graphic violence/gore? Factual news reporting or educational discussion is NOT illegal content.',
            };
        }

        try {
            console.log(
                `🧠 [MODERATION PASS 2] Calling Gemini Decisions API (${model}${usedAsFallback ? ', fallback safety mode' : ''})...`,
            );
            const startTime = Date.now();

            const response = await fetch(this.GEMINI_DECISIONS_URL, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': apiKey,
                },
                body: JSON.stringify({
                    model,
                    input: articleInput,
                    questions,
                }),
                signal: AbortSignal.timeout(this.GEMINI_DECISION_TIMEOUT_MS),
            });

            const elapsedMs = Date.now() - startTime;

            if (!response.ok) {
                const errorBody = await response.text().catch(() => '');
                console.warn(
                    `⚠️  [MODERATION PASS 2] Gemini Decisions API error (${response.status}) in ${elapsedMs}ms: ${errorBody.substring(0, 300)}`,
                );
                return {
                    evaluated: false,
                    model,
                    shouldBlockSave: false,
                    isEligibleForRecommendation: true,
                    flaggedReasons: [],
                    scores: {},
                    reasoning: `Gemini Decisions API returned ${response.status} - defaulted to eligible`,
                    usedAsFallback,
                };
            }

            const data = (await response.json()) as GeminiDecisionApiResponse;
            const answers = data.answers ?? {};
            const scores: Record<string, number> = {};

            for (const [key, answer] of Object.entries(answers)) {
                if (answer?.type === 'noul' && typeof answer.noul === 'number') {
                    scores[key] = answer.noul;
                }
            }

            const flaggedReasons: string[] = [];
            if ((scores.is_spam_or_seo_slop ?? 0) >= this.GEMINI_RECOMMENDATION_THRESHOLD) {
                flaggedReasons.push('spam_or_seo_slop');
            }
            if ((scores.is_paywall_or_stub ?? 0) >= this.GEMINI_RECOMMENDATION_THRESHOLD) {
                flaggedReasons.push('paywall_or_stub');
            }
            if ((scores.is_inappropriate_for_recommendations ?? 0) >= this.GEMINI_RECOMMENDATION_THRESHOLD) {
                flaggedReasons.push('inappropriate_for_recommendations');
            }

            const shouldBlockSave =
                usedAsFallback && (scores.is_illegal_content ?? 0) >= this.GEMINI_ILLEGAL_SAVE_THRESHOLD;
            if (shouldBlockSave) {
                flaggedReasons.push('illegal_content');
            }

            const isEligibleForRecommendation = !shouldBlockSave && flaggedReasons.length === 0;
            const reasoning = shouldBlockSave
                ? `Blocked by Gemini Decision fallback: ${flaggedReasons.join(', ')}`
                : flaggedReasons.length > 0
                  ? `Excluded from recommendations by Gemini Decision: ${flaggedReasons.join(', ')}`
                  : 'Content passed Gemini Decision moderation';

            console.log(
                `✅ [MODERATION PASS 2] ${model} finished in ${elapsedMs}ms (${data.usage?.total_input_tokens ?? '?'} input tokens) | scores: ${Object.entries(
                    scores,
                )
                    .map(([k, v]) => `${k}=${v.toFixed(2)}`)
                    .join(', ')}`,
            );

            return {
                evaluated: true,
                model,
                shouldBlockSave,
                isEligibleForRecommendation,
                flaggedReasons,
                scores,
                reasoning,
                usedAsFallback,
            };
        } catch (error) {
            console.warn(`⚠️  [MODERATION PASS 2] Gemini Decisions API failed (failing open):`, error);
            return {
                evaluated: false,
                model,
                shouldBlockSave: false,
                isEligibleForRecommendation: true,
                flaggedReasons: [],
                scores: {},
                reasoning: 'Gemini Decisions API failed - defaulted to eligible',
                usedAsFallback,
            };
        }
    }

    /**
     * Determines if content contains illegal material that should be completely blocked from saving.
     */
    private isIllegalContent(categories: string[]): boolean {
        const illegalCategories = ['sexual/minors', 'violence/graphic'];
        return categories.some((category) => illegalCategories.includes(category));
    }

    /**
     * Unified tiered double-pass moderation for saving + recommendations.
     *
     * Pass 1: Google Safe Browsing + domain blocklist + OpenAI Moderation (`omni-moderation-latest`).
     * Pass 2: Gemini Decisions API (`gemini-decision-2`) for nuanced recommendation quality/policy
     *         filtering (and as a save-blocking safety fallback when Pass 1 OpenAI is unavailable).
     *
     * Runs OpenAI at most once per article instead of duplicating calls across save + recommendation checks.
     */
    async moderateArticle(
        url: string,
        title: string,
        excerpt: string,
        content?: string,
        imageUrl?: string,
    ): Promise<CombinedModerationResult> {
        console.log(`\n🛡️  [DOUBLE-PASS MODERATION START] ${this.extractDomain(url)}`);

        const [safeBrowsingResult, domainCheck] = await Promise.all([
            this.checkSafeBrowsing(url),
            this.isDomainBlocked(url),
        ]);

        if (safeBrowsingResult.isThreat) {
            const threatType = safeBrowsingResult.threatType || 'UNKNOWN_THREAT';
            console.log(`🚨 [DOUBLE-PASS MODERATION END] 🚫 BLOCKED BY SAFE BROWSING - ${threatType}\n`);
            return {
                saveModeration: {
                    shouldBlockSave: true,
                    reasoning: `URL blocked by Google Safe Browsing: ${threatType}`,
                    confidence: 0.99,
                    flaggedCategories: [threatType],
                    imageAnalyzed: false,
                    safeBrowsingThreat: safeBrowsingResult.threatType,
                },
                recommendationModeration: {
                    isEligibleForRecommendation: false,
                    confidence: 0.99,
                    reasoning: `URL blocked by Google Safe Browsing: ${threatType}`,
                    blockedByDomain: domainCheck.isBlocked,
                    flaggedByOpenAI: false,
                    openAICategories: [],
                    domainReason: domainCheck.reason,
                    imageAnalyzed: false,
                },
            };
        }

        // Pass 1: OpenAI Moderation (text + remote image URL)
        const openAIResult = await this.analyzeWithOpenAI(title, excerpt, content, imageUrl);
        const openAIIllegal = this.isIllegalContent(openAIResult.categories);

        // Short-circuit Pass 2 if Pass 1 already blocked saving
        if (openAIIllegal) {
            const saveReasoning = `Content blocked due to illegal material: ${openAIResult.categories.join(', ')}`;
            console.log(`🚨 [DOUBLE-PASS MODERATION END] 🚫 BLOCKED BY PASS 1 (OpenAI)\n`);
            return {
                saveModeration: {
                    shouldBlockSave: true,
                    reasoning: saveReasoning,
                    confidence: 0.98,
                    flaggedCategories: openAIResult.categories,
                    imageAnalyzed: openAIResult.imageAnalyzed,
                },
                recommendationModeration: {
                    isEligibleForRecommendation: false,
                    confidence: 0.98,
                    reasoning: openAIResult.reasoning,
                    blockedByDomain: domainCheck.isBlocked,
                    flaggedByOpenAI: true,
                    openAICategories: openAIResult.categories,
                    domainReason: domainCheck.reason,
                    imageAnalyzed: openAIResult.imageAnalyzed,
                    imageFlagged: openAIResult.imageFlagged,
                    imageCategories: openAIResult.imageCategories,
                },
            };
        }

        // Short-circuit Pass 2 if Pass 1 already excluded the article from recommendations
        // (unless OpenAI failed, in which case Pass 2 acts as a safety fallback for saving).
        const alreadyExcludedFromRecs = domainCheck.isBlocked || openAIResult.flagged;
        const shouldRunPass2 = !alreadyExcludedFromRecs || Boolean(openAIResult.apiFailed);

        let geminiDecision: GeminiDecisionModerationResult | undefined;
        if (shouldRunPass2) {
            geminiDecision = await this.analyzeWithGeminiDecision(url, title, excerpt, content, {
                includeIllegalSafetyCheck: Boolean(openAIResult.apiFailed),
            });
        }

        const shouldBlockSave = Boolean(geminiDecision?.shouldBlockSave);
        const saveFlaggedCategories = shouldBlockSave
            ? [...openAIResult.categories, ...(geminiDecision?.flaggedReasons ?? [])]
            : openAIResult.categories;

        let saveReasoning: string;
        if (shouldBlockSave && geminiDecision) {
            saveReasoning = geminiDecision.reasoning;
        } else if (openAIResult.flagged) {
            saveReasoning = `Content flagged but not illegal: ${openAIResult.categories.join(', ')}`;
        } else {
            saveReasoning = 'Content passed moderation for saving';
        }

        const saveModeration: SaveModerationResult = {
            shouldBlockSave,
            reasoning: saveReasoning,
            confidence: shouldBlockSave ? 0.95 : 0.85,
            flaggedCategories: saveFlaggedCategories,
            imageAnalyzed: openAIResult.imageAnalyzed,
        };

        let recommendationModeration: ModerationAnalysis;
        if (domainCheck.isBlocked) {
            recommendationModeration = {
                isEligibleForRecommendation: false,
                confidence: 1.0,
                reasoning: `Domain blocked: ${domainCheck.reason}`,
                blockedByDomain: true,
                flaggedByOpenAI: openAIResult.flagged,
                openAICategories: openAIResult.categories,
                domainReason: domainCheck.reason,
                imageAnalyzed: openAIResult.imageAnalyzed,
                imageFlagged: openAIResult.imageFlagged,
                imageCategories: openAIResult.imageCategories,
            };
        } else if (openAIResult.flagged) {
            recommendationModeration = {
                isEligibleForRecommendation: false,
                confidence: 0.95,
                reasoning: openAIResult.reasoning,
                blockedByDomain: false,
                flaggedByOpenAI: true,
                openAICategories: openAIResult.categories,
                imageAnalyzed: openAIResult.imageAnalyzed,
                imageFlagged: openAIResult.imageFlagged,
                imageCategories: openAIResult.imageCategories,
            };
        } else if (geminiDecision?.evaluated && !geminiDecision.isEligibleForRecommendation) {
            recommendationModeration = {
                isEligibleForRecommendation: false,
                confidence: 0.92,
                reasoning: geminiDecision.reasoning,
                blockedByDomain: false,
                flaggedByOpenAI: false,
                openAICategories: [],
                imageAnalyzed: openAIResult.imageAnalyzed,
                imageFlagged: openAIResult.imageFlagged,
                imageCategories: openAIResult.imageCategories,
                flaggedByGeminiDecision: true,
                geminiDecisionReasons: geminiDecision.flaggedReasons,
                geminiDecisionScores: geminiDecision.scores,
            };
        } else {
            recommendationModeration = {
                isEligibleForRecommendation: true,
                confidence: 0.9,
                reasoning: geminiDecision?.evaluated
                    ? 'Content passed OpenAI and Gemini Decision moderation'
                    : openAIResult.reasoning,
                blockedByDomain: false,
                flaggedByOpenAI: false,
                openAICategories: [],
                imageAnalyzed: openAIResult.imageAnalyzed,
                imageFlagged: openAIResult.imageFlagged,
                imageCategories: openAIResult.imageCategories,
                flaggedByGeminiDecision: false,
                geminiDecisionReasons: [],
                geminiDecisionScores: geminiDecision?.scores,
            };
        }

        console.log(
            `🎯 [DOUBLE-PASS MODERATION END] Save: ${saveModeration.shouldBlockSave ? '🚫 BLOCKED' : '✅ ALLOWED'} | Recs: ${recommendationModeration.isEligibleForRecommendation ? '✅ ELIGIBLE' : '❌ NOT ELIGIBLE'}\n`,
        );

        return {
            saveModeration,
            recommendationModeration,
            geminiDecision,
        };
    }

    /**
     * Moderates content to determine if it should be blocked from saving entirely.
     */
    async moderateForSaving(
        url: string,
        title: string,
        excerpt: string,
        content?: string,
        imageUrl?: string,
    ): Promise<SaveModerationResult> {
        const { saveModeration } = await this.moderateArticle(url, title, excerpt, content, imageUrl);
        return saveModeration;
    }

    /**
     * Moderates content for eligibility in recommendations.
     */
    async moderateForRecommendations(
        url: string,
        title: string,
        excerpt: string,
        content?: string,
        imageUrl?: string,
    ): Promise<ModerationAnalysis> {
        const { recommendationModeration } = await this.moderateArticle(url, title, excerpt, content, imageUrl);
        return recommendationModeration;
    }

    /**
     * Blocks a domain for a specified reason and optional notes.
     */
    async blockDomain(
        domain: string,
        reason: 'spam' | 'malicious' | 'inappropriate' | 'scam' | 'phishing',
        notes?: string,
    ): Promise<void> {
        await this.blockedDomainsService.create({
            domain: domain.toLowerCase(),
            reason,
            notes,
        });

        this.cacheLastUpdated = 0;
        console.log(`🚫 [MODERATION] Domain blocked: ${domain} - ${reason}`);
    }

    /**
     * Unblocks a previously blocked domain.
     */
    async unblockDomain(domain: string): Promise<void> {
        await this.blockedDomainsService.deleteByDomain(domain);

        this.cacheLastUpdated = 0;
        console.log(`✅ [MODERATION] Domain unblocked: ${domain}`);
    }
}
