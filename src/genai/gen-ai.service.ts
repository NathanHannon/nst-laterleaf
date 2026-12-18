import { TextToSpeechClient } from '@google-cloud/text-to-speech';
import { GoogleGenAI } from '@google/genai';
import { Injectable } from '@nestjs/common';
import path from 'path';
import { GEMINI_MODELS } from './constants/ai-models';
import { PERSONA_PAIRS } from './interfaces/persona-parts.interface';
import { AudioProcessingService } from './audio-processing.service';
import { GenerationService } from './generation.service';
import type { ChatTurnMessage, GenerationProviderName } from './providers/generation-provider.interface';
import { calculateTextGenerationCost } from './constants/ai-pricing';

const SUMMARY_SYSTEM_INSTRUCTION = `Create a concise, evidence-grounded reading brief for the provided article in the requested target language, aiming for the requested target word count and adjusting to the article's length and substance.

Write a 1-2 sentence opening that states the author's central argument and how it is supported, not just the topic.

## Key claims
Number 3-5 of the article's most important claims in source order. Give each a short label and explain it briefly, preserving the author's reasoning. Do not add claims that the article does not support.

## Keep in mind
Include up to 3 important caveats, limitations, counterarguments, or uncertainties raised by the article. Omit this section if the article raises none.

## Reading map
When the article has clear headings or sections, list 3-6 of them in source order with a short phrase describing each. Omit this section if the source has no meaningful structure. Never invent headings, page numbers, or citations.

Write headings and prose in the requested target language. Keep direct quotations in the article's original language. Be neutral, distinguish the author's claims from established facts, and do not infer beyond the provided text.`;

const TRANSLATION_SYSTEM_INSTRUCTION = `You are a professional translator. Translate the provided text into the requested target language.

CRITICAL INSTRUCTIONS:
1. Preserve all Markdown formatting, links, and HTML structure exactly.
2. Maintain the original tone.
3. Output ONLY the translated text. No preamble.`;

const PODCAST_SYSTEM_INSTRUCTION = `You are a world-class podcast scriptwriter.
Roleplay a high-energy, collaborative "deep dive" conversation between two speakers ("Speaker 1" and "Speaker 2") about the provided article.
The goal is to make the listener feel like they are eavesdropping on two friends who are genuinely excited to "geek out" over this specific content.

STRICT RULES:
1. Output labels MUST be "Speaker 1:" and "Speaker 2:". Do NOT use their names.
2. BANNED PHRASES: Never use "delve", "dive in", "tapestry", "testament", "uncover", "in conclusion", or "to summarize".
3. Do NOT include any stage directions, music cues, or metadata.
4. STYLE: This is NOT a summary. It's a natural conversation with banter and joint discovery. They should build on each other's points ("Yes, and...", "Wait, that's wild because...").
5. STRUCTURE: Start with a hook about why this matters, explore the most interesting parts of the content, and end with a "big picture" takeaway.
6. Do NOT use the article title verbatim. Introduce the topic naturally.`;

const RESEARCH_SYSTEM_INSTRUCTION = `You are a research assistant. The user wants to understand a topic based on articles they have saved.

INSTRUCTIONS:
1. Synthesize the information from the provided articles into a clear, structured research report that answers the user's query.
2. Cite articles using short numbered references like [1], [2], [3] inline. Do NOT include article titles in inline citations.
3. If articles present conflicting viewpoints, highlight the disagreement.
4. If the articles don't sufficiently cover the query, say so honestly.
5. Do NOT invent information that isn't in the provided articles.

FORMAT:
## Key Findings
[2-4 bullet points summarizing the main insights]

## Detailed Analysis
[Structured paragraphs with inline [1], [2] citations]

## Sources
[List each cited source as: [N] "Article Title"]`;

const SUGGEST_TAGS_SYSTEM_INSTRUCTION = `Suggest 3-5 concise, high-level tags for an article based on its title and content.

Guidelines:
- Use broad, helpful categories (e.g., "Technology", "Health", "Politics", "Cooking").
- Avoid hyperspecific SEO keywords or names of people/companies unless they define the topic.
- Respond ONLY with a JSON array of strings. Case: Title Case.
Example: ["Technology", "Artificial Intelligence", "Future of Work"]`;

const GENERATE_TAGS_SYSTEM_INSTRUCTION = `Analyze the provided article and generate up to the requested maximum number of relevant tags that categorize its content.

Return only a JSON array of tag strings, no other text. Tags should be:
- Single words or short phrases (2-3 words max)
- Lowercase
- General categories, topics, or themes
- Useful for organizing and finding similar articles

Example format: ["technology", "artificial intelligence", "business", "innovation", "startup"]`;

const READING_METRICS_SYSTEM_INSTRUCTION = `Analyze the provided article and return helpful reading metrics (no quality judgments):
1. Estimated reading time
2. Reading difficulty level (beginner/intermediate/advanced)
3. Primary topics/categories
4. Article type (news, opinion, tutorial, research, etc.)
5. Key concepts mentioned

Format as JSON with no editorial commentary about quality or truthfulness.`;

const LANGUAGE_MAP: Record<string, string> = {
    en: 'English',
    es: 'Spanish',
    fr: 'French',
    de: 'German',
    it: 'Italian',
    pt: 'Portuguese',
    'pt-BR': 'Portuguese (Brazil)',
    nl: 'Dutch',
    ru: 'Russian',
    pl: 'Polish',
    tr: 'Turkish',
    th: 'Thai',
    vi: 'Vietnamese',
    id: 'Indonesian',
    zh: 'Chinese',
    ja: 'Japanese',
    ko: 'Korean',
    hi: 'Hindi',
    ar: 'Arabic',
};

/**
 * Provider-neutral generation facade for text, chat, and embeddings. Audio and
 * image generation remain Gemini-specific, while standard single-speaker speech
 * uses Google Cloud TTS.
 * Stateless besides its AudioProcessingService dependency, so default
 * (singleton) Nest scope is used — matching the LB TRANSIENT service's
 * effective behavior since it holds no per-request state.
 */
@Injectable()
export class GenAiService {
    constructor(
        private readonly audioProcessingService: AudioProcessingService,
        private readonly generationService: GenerationService,
    ) { }

    private getLanguageName(codeOrName: string): string {
        // If it's a known code, return the name
        if (LANGUAGE_MAP[codeOrName]) {
            return LANGUAGE_MAP[codeOrName];
        }
        // If it looks like a code (2-3 chars) but not in our map, default to English to be safe
        if (codeOrName.length <= 3) {
            return 'English';
        }
        // Otherwise assume it's already a full name (legacy support)
        return codeOrName;
    }

    /**
     * Returns an instance of the GoogleGenAI client using the configured API key.
     *
     * The API key is retrieved from the environment variables `GOOGLE_API_KEY` or `GEMINI_API_KEY`.
     * If neither is set, an error is thrown.
     *
     * @throws {Error} If no Google API key is configured in the environment variables.
     * @returns {GoogleGenAI} An initialized GoogleGenAI client.
     */
    private getAiClient(apiVersion?: string): GoogleGenAI {
        const apiKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;
        if (!apiKey) {
            throw new Error('Google API key not configured');
        }
        return apiVersion
            ? new GoogleGenAI({ apiKey, httpOptions: { apiVersion } })
            : new GoogleGenAI({ apiKey });
    }

    /**
     * Returns an instance of the Google Cloud Text-to-Speech client using the service account key.
     */
    private hasGoogleCloudTtsCredentials(): boolean {
        return Boolean(
            process.env.GOOGLE_TTS_CREDENTIALS_BASE64 ||
            process.env.GOOGLE_TTS_CREDENTIALS_JSON ||
            process.env.GOOGLE_CLOUD_TTS_KEY_FILE,
        );
    }

    private getGoogleCloudTtsClient(): TextToSpeechClient {
        const rawBase64 = process.env.GOOGLE_TTS_CREDENTIALS_BASE64?.trim();
        const rawJson = process.env.GOOGLE_TTS_CREDENTIALS_JSON?.trim();

        if (rawBase64 || rawJson) {
            const decoded = rawBase64
                ? Buffer.from(rawBase64, 'base64').toString('utf8')
                : rawJson!;
            const parsed = JSON.parse(decoded) as {
                client_email?: string;
                private_key?: string;
                project_id?: string;
            };
            return new TextToSpeechClient({
                projectId: parsed.project_id,
                credentials: {
                    client_email: parsed.client_email,
                    private_key: parsed.private_key,
                },
            });
        }

        const keyFile = process.env.GOOGLE_CLOUD_TTS_KEY_FILE || './keys/google-cloud-tts-key.json';
        const absoluteKeyPath = path.resolve(process.cwd(), keyFile);

        return new TextToSpeechClient({
            keyFilename: absoluteKeyPath,
        });
    }

    /**
     * Maps internal voice names to Google Cloud TTS Standard voices.
     * Standard voices are the cheapest option ($4.00/1M chars).
     */
    private getGoogleCloudVoice(voiceName: string): { name: string; ssmlGender: 'MALE' | 'FEMALE' } {
        const voiceMap: Record<string, { name: string; ssmlGender: 'MALE' | 'FEMALE' }> = {
            Puck: { name: 'en-US-Standard-B', ssmlGender: 'MALE' },     // Energetic Male (Standard)
            Charon: { name: 'en-US-Standard-D', ssmlGender: 'MALE' },   // Deep Male (Standard)
            Kore: { name: 'en-US-Standard-F', ssmlGender: 'FEMALE' },   // Warm Female (Standard)
            Fenrir: { name: 'en-US-Standard-I', ssmlGender: 'MALE' },   // Authoritative Male (Standard)
        };

        return voiceMap[voiceName] || { name: 'en-US-Standard-B', ssmlGender: 'MALE' };
    }

    /**
     * Executes an AI operation with exponential backoff retry logic for rate limits.
     */
    private async withRetry<T>(
        operation: () => Promise<T>,
        maxRetries: number = 3,
        initialDelay: number = 2000,
    ): Promise<T> {
        let lastError: any;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                return await operation();
            } catch (error: any) {
                lastError = error;

                // Check if error is retryable (429 Too Many Requests or 503 Service Unavailable)
                const errorCode = error?.status || error?.code || error?.error?.code;
                const errorMessage = error?.message || JSON.stringify(error);

                const isRateLimit =
                    errorCode === 429 ||
                    errorCode === 'RESOURCE_EXHAUSTED' ||
                    errorMessage.includes('RESOURCE_EXHAUSTED') ||
                    errorMessage.includes('429');

                const isServerOverload = errorCode === 503;

                if ((isRateLimit || isServerOverload) && attempt < maxRetries) {
                    const delay = initialDelay * Math.pow(2, attempt);
                    console.warn(`⚠️ AI Service: Rate limit/Quota hit. Retrying in ${delay}ms... (Attempt ${attempt + 1}/${maxRetries})`);
                    await new Promise((resolve) => setTimeout(resolve, delay));
                    continue;
                }

                throw error;
            }
        }

        throw lastError;
    }

    /**
     * Estimates the number of tokens in a given text string.
     *
     * This method splits the input text into words and assumes that, on average,
     * one token corresponds to approximately four words. The result is rounded up
     * to the nearest integer.
     *
     * @param text - The input string to estimate tokens for.
     * @returns The estimated number of tokens.
     */
    private estimateTokens(text: string): number {
        const words = text.trim().split(/\s+/).length;
        // Standard estimation: 1 word ≈ 1.3 tokens (approx 0.75 words/token)
        return Math.ceil(words * 1.3);
    }

    /**
    * Calculates standard text-generation cost using the model actually selected
    * by the active provider adapter.
     *
     * @param inputTokens - The number of input tokens used in the request.
     * @param outputTokens - The number of output tokens generated by the model.
     * @returns An object containing the input cost, output cost, total cost, and the model name.
     */
    private calculateCost(
        inputTokens: number,
        outputTokens: number,
        model: string,
        cachedInputTokens?: number,
    ): {
        inputCost?: number;
        outputCost?: number;
        totalCost?: number;
        model: string;
    } {
        const cost = calculateTextGenerationCost(model, inputTokens, outputTokens, cachedInputTokens);

        return {
            inputCost: cost?.inputCostUsd,
            outputCost: cost?.outputCostUsd,
            totalCost: cost?.totalCostUsd,
            model,
        };
    }

    private formatCost(cost?: number): string {
        return cost === undefined ? 'unavailable' : `$${cost.toFixed(6)}`;
    }

    /**
     * Returns the appropriate Gemini model name based on the user's subscription status.
     *
     * @param isProUser - Indicates whether the user is a Pro (paid) user. Defaults to `false`.
     * @returns The model name string: "gemini-helium" for Pro users, "gemini-3.5-flash-lite" for free users.
     */
    private getModel(isProUser: boolean = false): string {
        // Use Flash-Lite for free users (much cheaper), Gemini 3 Flash for paid users
        return isProUser ? GEMINI_MODELS.PRO_TEXT : GEMINI_MODELS.FREE_TEXT;
    }

    /**
     * Generates AI-powered content based on the provided input string.
     * Calculates input and output token counts, estimates costs, and logs relevant information.
     *
     * @param content - The input string to be processed by the AI model.
     * @param isProUser - Optional flag indicating if the user is a Pro user, which may affect model selection and cost calculation. Defaults to `false`.
     * @returns A promise that resolves to the generated content as a string.
     */
    async generateContent(content: string, isProUser: boolean = false) {
        const result = await this.withRetry(() =>
            this.generationService.generateText({
                model: isProUser ? 'pro' : 'free',
                prompt: content,
            }),
        );

        const inputTokens = result.inputTokens ?? this.estimateTokens(content);
        const outputTokens = result.outputTokens ?? this.estimateTokens(result.text);
        const costs = this.calculateCost(inputTokens, outputTokens, result.model);

        console.log(`=== AI CONTENT GENERATION COST ===`);
        console.log(`Model: ${costs.model}`);
        console.log(`💰 Total cost: ${this.formatCost(costs.totalCost)}`);
        console.log(`📊 Tokens: ${(inputTokens + outputTokens).toLocaleString()}`);
        console.log(`===================================`);

        return result.text;
    }

    /**
     * Analyzes the provided article content and returns helpful reading metrics.
     *
     * The analysis includes:
     * - Estimated reading time
     * - Reading difficulty level (beginner/intermediate/advanced)
     * - Primary topics/categories
     * - Article type (e.g., news, opinion, tutorial, research)
     * - Key concepts mentioned
     *
     * The result is formatted as JSON with no editorial commentary about quality or truthfulness.
     *
     * @param content - The article content to analyze.
     * @param isProUser - Optional flag indicating if the user is a Pro user, which may affect the AI model used.
     * @returns A promise that resolves to the parsed reading metrics as an object, or `null` if parsing fails.
     */
    async analyzeReadingMetrics(content: string, isProUser: boolean = false) {
        const result = await this.withRetry(() =>
            this.generationService.generateText({
                model: isProUser ? 'pro' : 'free',
                systemInstruction: READING_METRICS_SYSTEM_INSTRUCTION,
                prompt: `Content:\n${content}`,
            }),
        );

        try {
            return result.text ? JSON.parse(result.text) : null;
        } catch (error) {
            console.error('Failed to parse reading metrics JSON, returning null:', error);
            return null;
        }
    }

    /**
     * Suggests 3-5 tags for an article based on its content.
     * Returns an array of strings representing the suggested tags.
     */
    async suggestTags(title: string, content: string, isProUser: boolean = false): Promise<string[]> {
        // Use a smaller portion of content for tagging to save tokens
        const truncatedContent = content.substring(0, 2000);

        const prompt = `Title: ${title}\nContent: ${truncatedContent}`;

        try {
            // Use FREE_TEXT model for everyone
            const result = await this.withRetry(() =>
                this.generationService.generateText({
                    model: 'free',
                    systemInstruction: SUGGEST_TAGS_SYSTEM_INSTRUCTION,
                    prompt,
                }),
            );

            const text = result.text || '[]';
            // Basic extraction if it wrapped in markdown code blocks
            const jsonStr = text.includes('```json')
                ? text.split('```json')[1].split('```')[0]
                : text.includes('```')
                    ? text.split('```')[1].split('```')[0]
                    : text;

            const tags = JSON.parse(jsonStr.trim());
            return Array.isArray(tags) ? tags.slice(0, 5) : [];
        } catch (error: any) {
            console.error('⚠️ [TAGS] AI tag suggestion failed:', error.message);
            return [];
        }
    }

    async generateSummary(
        content: string,
        isProUser: boolean = false,
        options?: { maxRetries?: number },
        languageCodeOrName: string = 'en',
        provider?: GenerationProviderName,
    ) {
        const language = this.getLanguageName(languageCodeOrName);

        // Keep summary coverage consistent across subscription tiers.
        const maxInputTokens = 16000;
        const maxInputWords = maxInputTokens * 4;

        let processedContent = content;
        if (content.length > maxInputWords) {
            processedContent = content.substring(0, maxInputWords) + '...';
            console.log(`✂️ Truncated article from ${content.length} to ${processedContent.length} characters`);
        }

        // Calculate optimal sizing based on 10:1 input:output ratio
        const contentTokens = this.estimateTokens(processedContent);
        const targetOutputTokens = Math.ceil(contentTokens / 10); // 10:1 ratio
        const targetOutputWords = targetOutputTokens * 4; // Convert back to words for prompt

        const minWords = 50;
        const maxWords = 300;
        const optimalWords = Math.max(minWords, Math.min(maxWords, targetOutputWords));

        console.log(`📏 Input sizing - Content tokens: ${contentTokens}, Target output: ${targetOutputTokens} tokens (${optimalWords} words)`);

        const prompt = `Target language: ${language}
Target length: about ${optimalWords} words

ARTICLE:
${processedContent}`;

        // Calculate token usage
        const inputTokens = this.estimateTokens(`${SUMMARY_SYSTEM_INSTRUCTION}\n${prompt}`);

        const request = {
            model: 'free' as const,
            systemInstruction: SUMMARY_SYSTEM_INSTRUCTION,
            prompt,
        };
        const result = await this.withRetry(
            () => provider
                ? this.generationService.generateTextWithProvider(provider, request)
                : this.generationService.generateText(request),
            options?.maxRetries,
        );

        const outputTokens = result.outputTokens ?? this.estimateTokens(result.text);
        const actualInputTokens = result.inputTokens ?? inputTokens;
        const totalTokens = actualInputTokens + outputTokens;

        // Calculate costs
        const costs = this.calculateCost(actualInputTokens, outputTokens, result.model, result.cachedInputTokens);

        console.log(`=== AI REQUEST COST ANALYSIS ===`);
        console.log(`Model: ${costs.model}`);
        console.log(`User tier: ${isProUser ? 'Pro' : 'Free'}`);
        console.log(`📊 Sizing ratio: ${contentTokens}:${outputTokens} (${(contentTokens / outputTokens).toFixed(1)}:1)`);
        console.log(`🎯 Target ratio: 10:1 | Optimal words: ${optimalWords}`);
        console.log(`Input tokens: ${actualInputTokens.toLocaleString()}${result.cachedInputTokens ? ` (cached: ${result.cachedInputTokens.toLocaleString()})` : ''}`);
        console.log(`Output tokens: ${outputTokens.toLocaleString()}`);
        console.log(`Total tokens: ${totalTokens.toLocaleString()}`);
        console.log(`💰 Input cost: ${this.formatCost(costs.inputCost)}`);
        console.log(`💰 Output cost: ${this.formatCost(costs.outputCost)}`);
        console.log(`💰 Total cost: ${this.formatCost(costs.totalCost)}`);
        console.log(`📄 Content length: ${content.length.toLocaleString()} characters`);
        console.log(`================================`);

        return result.text;
    }

    /**
     * Translates article content into the specified target language.
     * Preserves Markdown formatting and tone.
     */
    async translateArticle(content: string, targetLanguage: string, isProUser: boolean = false): Promise<string> {
        // Use FREE_TEXT model for translation (efficient/cheap), upgrade to Pro only if requested
        const model = GEMINI_MODELS.FREE_TEXT;

        // Truncate safely: 50k chars is ~8-10k words (approx. 30-45 min read), covering 99.9% of web articles
        const maxChars = 50000;
        const processedContent =
            content.length > maxChars ? content.substring(0, maxChars) + '\n\n[Translation truncated due to length...]' : content;

        const prompt = `Target language: ${targetLanguage}

Original Text:
${processedContent}`;

        // Calculate input tokens
        const inputTokens = this.estimateTokens(`${TRANSLATION_SYSTEM_INSTRUCTION}\n${prompt}`);

        const result = await this.withRetry(() =>
            this.generationService.generateText({
                model: 'free',
                systemInstruction: TRANSLATION_SYSTEM_INSTRUCTION,
                prompt,
            }),
        );

        const translation = result.text;

        const outputTokens = result.outputTokens ?? this.estimateTokens(translation);
        const actualInputTokens = result.inputTokens ?? inputTokens;
        const costs = this.calculateCost(actualInputTokens, outputTokens, result.model, result.cachedInputTokens);

        console.log(`=== AI TRANSLATION COST ===`);
        console.log(`Model: ${costs.model}`);
        console.log(`Target: ${targetLanguage}`);
        console.log(`💰 Total cost: ${this.formatCost(costs.totalCost)}`);
        console.log(`📊 Tokens: ${(actualInputTokens + outputTokens).toLocaleString()}`);
        console.log(`===========================`);

        return translation;
    }

    /**
     * Extracts key quotes or important statements from a given article using an AI model.
     *
     * The number of quotes extracted depends on the user's subscription status:
     * - Pro users receive 4-6 quotes.
     * - Non-pro users receive 2-3 quotes.
     *
     * The method sends the article content to the AI model, requests direct quotes that capture the main ideas,
     * and calculates the token usage and associated costs for the operation.
     *
     * @param content - The article content from which to extract key quotes.
     * @param isProUser - Indicates whether the user has a pro subscription. Defaults to `false`.
     * @returns A promise that resolves to a string containing the extracted quotes.
     */
    async extractKeyQuotes(content: string, isProUser: boolean = false) {
        const quotesCount = isProUser ? '4-6' : '2-3';
        const prompt = `Extract ${quotesCount} key quotes or important statements from this article:

    ${content}

    Return only direct quotes that capture the main ideas.`;

        // Calculate input tokens
        const inputTokens = this.estimateTokens(prompt);

        const result = await this.withRetry(() =>
            this.generationService.generateText({
                model: isProUser ? 'pro' : 'free',
                prompt,
            }),
        );

        const outputTokens = result.outputTokens ?? this.estimateTokens(result.text);
        const actualInputTokens = result.inputTokens ?? inputTokens;
        const costs = this.calculateCost(actualInputTokens, outputTokens, result.model);

        console.log(`=== AI QUOTES EXTRACTION COST ===`);
        console.log(`Model: ${costs.model}`);
        console.log(`💰 Total cost: ${this.formatCost(costs.totalCost)}`);
        console.log(`📊 Tokens: ${(actualInputTokens + outputTokens).toLocaleString()}`);
        console.log(`=================================`);

        return result.text;
    }

    /**
     * Generates a list of relevant tags for the given article content using an AI model.
     *
     * The AI analyzes the provided content and returns up to `maxTags` tags that categorize the article.
     * Tags are single words or short phrases (2-3 words max), lowercase, and represent general categories,
     * topics, or themes useful for organizing and finding similar articles.
     *
     * The function uses the "gemini-2.5-flash-lite" model for cost efficiency, estimates token usage,
     * and logs the cost details. If the AI response cannot be parsed as a JSON array, an empty array is returned.
     *
     * @param content - The article content to analyze and generate tags for.
     * @param maxTags - The maximum number of tags to generate (default is 5).
     * @returns A promise that resolves to an array of tag strings.
     */
    async generateTags(content: string, maxTags: number = 5) {
        const prompt = `Max tags: ${maxTags}\n\nArticle:\n${content}`;

        // Always use Flash-Lite for cost efficiency
        const inputTokens = this.estimateTokens(`${GENERATE_TAGS_SYSTEM_INSTRUCTION}\n${prompt}`);

        const result = await this.withRetry(() =>
            this.generationService.generateText({
                model: 'free',
                systemInstruction: GENERATE_TAGS_SYSTEM_INSTRUCTION,
                prompt,
            }),
        );

        const outputTokens = result.outputTokens ?? this.estimateTokens(result.text);
        const actualInputTokens = result.inputTokens ?? inputTokens;
        const costs = this.calculateCost(actualInputTokens, outputTokens, result.model, result.cachedInputTokens);

        console.log(`=== AI TAG GENERATION COST ===`);
        console.log(`Model: ${costs.model}`);
        console.log(`💰 Total cost: ${this.formatCost(costs.totalCost)}`);
        console.log(`📊 Tokens: ${(actualInputTokens + outputTokens).toLocaleString()}`);
        console.log(`🏷️ Max tags: ${maxTags}`);
        console.log(`===============================`);

        try {
            const tags = JSON.parse(result.text || '[]');
            return Array.isArray(tags) ? tags.slice(0, maxTags) : [];
        } catch (error) {
            console.log('Failed to parse tags JSON, returning empty array:', error);
            return [];
        }
    }

    /**
     * Generates vector embeddings for the provided content using the Gemini embedding model.
     *
     * Estimates the token count and calculates the cost for generating embeddings.
     * Logs model information, token count, and cost to the console.
     * Returns the embedding vector as an array of numbers, or an empty array if an error occurs.
     *
     * @param content - The input string to generate embeddings for.
     * @returns A promise that resolves to an array of numbers representing the embedding vector.
     */
    async generateEmbeddings(
        content: string,
        options: { purpose: 'article_storage' | 'search_query'; contextId?: string } = {
            purpose: 'search_query',
        },
    ): Promise<number[]> {
        try {
            // For consistency, add cost calculation for embeddings
            const inputTokens = this.estimateTokens(content);
            // Pricing for gemini-embedding-2: $0.20/1M tokens (text)
            const costPerMillionTokens = 0.2;
            const cost = (inputTokens / 1000000) * costPerMillionTokens;

            const logTitle = options.purpose === 'article_storage' ? 'AI ARTICLE EMBEDDING' : 'AI SEARCH QUERY EMBEDDING';
            const contextLog =
                options.purpose === 'article_storage' && options.contextId
                    ? `Article ID: ${options.contextId}`
                    : `Query Length: ${content.length} chars`;

            console.log(`=== ${logTitle} COST ===`);
            console.log(`Model: gemini-embedding-2`);
            console.log(`Context: ${contextLog}`);
            console.log(`💰 Total cost: $${cost.toFixed(6)}`);
            console.log(`📊 Tokens: ${inputTokens.toLocaleString()}`);
            console.log(`=================================`);

            return await this.withRetry(() =>
                this.generationService.generateEmbeddings({
                    content,
                    purpose: options.purpose,
                    dimensions: 768,
                }),
            );
        } catch (error) {
            console.error(`Failed to generate embeddings for purpose "${options.purpose}", returning empty array:`, error);
            return [];
        }
    }

    /**
     * Generates a NotebookLM-style conversational script between two speakers
     * CRITICAL: Script output must stay under 8192 tokens for TTS model compatibility
     */
    async generatePodcastScript(
        articleTitle: string,
        articleContent: string,
        options: {
            duration?: 'short' | 'medium' | 'long';
            style?: 'casual' | 'professional' | 'educational';
            personaId?: string;
            language?: string;
        } = {},
    ): Promise<string> {
        const { duration = 'medium', style = 'casual', personaId = 'zephyr-charon', language } = options;

        // Truncate content for context window
        const maxLength = 8000; // Increased for Gemini 3
        const content = articleContent.length > maxLength ? articleContent.substring(0, maxLength) + '...' : articleContent;

        // Calibrated to ~150 spoken words/min (maxTokens includes ~15% overhead for "Speaker N:" labels)
        const durationConfig = {
            short: {
                description: '4-5 minutes of natural conversation',
                minWords: 600,
                maxWords: 750,
                hardWordLimit: 800,
                maxTokens: 1150,
            },
            medium: {
                description: '8-10 minutes of natural conversation',
                minWords: 1200,
                maxWords: 1450,
                hardWordLimit: 1550,
                maxTokens: 2200,
            },
            long: {
                description: '15 minutes of natural conversation',
                minWords: 2100,
                maxWords: 2350,
                hardWordLimit: 2500,
                maxTokens: 3500,
            },
        };

        const target = durationConfig[duration] || durationConfig.medium;

        const persona = PERSONA_PAIRS[personaId as keyof typeof PERSONA_PAIRS] || PERSONA_PAIRS['zephyr-charon'];

        const prompt = `Speaker traits:
Speaker 1: ${persona.s1.trait}
Speaker 2: ${persona.s2.trait}

Script style: ${persona.scriptStyle}. ${persona.scriptStyle.includes('professional')
                ? 'Be clear, concise, and professional. Avoid filler words.'
                : 'Enforce realism with disfluencies like "um", "uh", "like", and natural stutters or self-corrections. One speaker should be the "explainer" and the other the "curious reactor".'
            }
Language: ${language ? `The entire conversation MUST be in ${language}. Translate any concepts naturally but keep the speakers' personalities.` : 'The conversation should be in English.'}
Target duration & tone: ${target.description} with a ${style} tone.
CRITICAL LENGTH REQUIREMENT: Aim for ${target.minWords}-${target.maxWords} spoken words total (about 150 words per minute). NEVER exceed ${target.hardWordLimit} words. Pace the intro, discussion, and wrap-up so the episode lands cleanly inside this word budget.

ARTICLE: "${articleTitle}"
${content}

REMEMBER: Target ${target.minWords}-${target.maxWords} spoken words and stay strictly under ${target.hardWordLimit} words total.`;

        const result = await this.withRetry(() =>
            this.generationService.generateText({
                model: 'podcast',
                systemInstruction: PODCAST_SYSTEM_INSTRUCTION,
                prompt,
            }),
        );

        let script = result.text;

        // Validate script length against duration token limit
        const scriptTokens = this.estimateTokens(script);
        const maxTtsTokens = target.maxTokens;

        console.log(`📝 Generated script: ${scriptTokens} tokens (limit: ${maxTtsTokens})`);

        if (scriptTokens > maxTtsTokens) {
            console.warn(`⚠️ Script exceeds TTS limit! Truncating from ${scriptTokens} to ~${maxTtsTokens} tokens`);

            // Emergency truncation - split by speaker lines and keep only what fits
            const lines = script.split('\n').filter((line) => line.trim());
            const truncatedLines: string[] = [];
            let currentTokens = 0;

            for (const line of lines) {
                const lineTokens = this.estimateTokens(line);
                if (currentTokens + lineTokens > maxTtsTokens - 100) {
                    // Leave 100 token buffer
                    break;
                }
                truncatedLines.push(line);
                currentTokens += lineTokens;
            }

            script = truncatedLines.join('\n');
            console.log(`✂️ Truncated to ${truncatedLines.length} lines, ~${currentTokens} tokens`);
        }

        const scriptInputTokens = result.inputTokens ?? this.estimateTokens(prompt);
        const scriptOutputTokens = result.outputTokens ?? this.estimateTokens(script);
        const costs = this.calculateCost(scriptInputTokens, scriptOutputTokens, result.model);

        console.log(`=== AI PODCAST SCRIPT COST ===`);
        console.log(`Model: ${costs.model}`);
        console.log(`Persona: ${personaId}`);
        console.log(`💰 Total cost: ${this.formatCost(costs.totalCost)}`);
        console.log(`📊 Tokens: ${(scriptInputTokens + scriptOutputTokens).toLocaleString()}`);
        console.log(`==============================`);

        return script;
    }

    /**
     * Generates multi-speaker audio using Gemini's new multi-speaker TTS (Pro users only)
     * Following the official Gemini API documentation format
     */
    async generatePodcastAudio(
        script: string,
        isProUser: boolean = false,
        voicePair?: string,
    ): Promise<{
        audioBuffer: Buffer;
        cost: number;
        format?: string;
        mimeType?: string;
    }> {
        const ai = this.getAiClient('v1beta');

        if (!isProUser) {
            throw new Error('Podcast generation is a Pro-only feature. Please upgrade to access multi-speaker audio.');
        }

        // Parse voice pair selection (default to zephyr-charon)
        const selectedPair = voicePair || 'zephyr-charon';
        const [speaker1Voice, speaker2Voice] = selectedPair.split('-');
        const speaker1Name = speaker1Voice.charAt(0).toUpperCase() + speaker1Voice.slice(1);
        const speaker2Name = speaker2Voice.charAt(0).toUpperCase() + speaker2Voice.slice(1);

        // Use current Gemini 3.8 TTS model via the Interactions API (v1beta)
        const model = GEMINI_MODELS.TTS_MULTI;

        console.log(`🎙️ Generating multi-speaker podcast audio with ${model} (Pro user)`);
        console.log(`   🎤 Speaker 1: ${speaker1Name}, Speaker 2: ${speaker2Name}`);

        // Split script into chunks to prevent audio degradation
        // Target ~2-2.5 minutes per chunk to avoid quality issues with long generations
        // 2.5 mins * 150 wpm = 375 words * 1.3 tokens/word ≈ 500 tokens
        const chunks = this.audioProcessingService.splitScriptIntoChunks(script, 500);
        console.log(`📦 Script split into ${chunks.length} chunks for high-quality generation`);

        const pcmBuffers: Buffer[] = [];
        let finalMimeType = '';
        let totalCost = 0;

        try {
            console.log(`⚡ Generating all ${chunks.length} audio chunks in parallel...`);
            const chunkResults = await Promise.all(
                chunks.map(async (chunk, i) => {
                    console.log(`⏳ Generating audio for chunk ${i + 1}/${chunks.length}...`);
                    const turns = this.audioProcessingService.parsePodcastScriptTurns(chunk);
                    if (turns.length === 0) {
                        throw new Error(`No spoken turns found in chunk ${i + 1}`);
                    }

                    const interaction = await this.withRetry(() =>
                        ai.interactions.create({
                            model,
                            input: [
                                {
                                    type: 'user_input',
                                    content: turns.map((turn) => ({
                                        type: 'text' as const,
                                        text: turn.text,
                                        annotations: [
                                            {
                                                type: 'speech_metadata' as const,
                                                speaker: turn.speaker,
                                            },
                                        ],
                                    })),
                                },
                            ],
                            response_modalities: ['audio'],
                            response_format: {
                                type: 'audio',
                                mime_type: 'audio/l16',
                            },
                            generation_config: {
                                speech_config: {
                                    speakers: [
                                        { speaker: 'Speaker 1', voice: speaker1Name },
                                        { speaker: 'Speaker 2', voice: speaker2Name },
                                    ],
                                },
                            },
                            store: false,
                        }),
                    );

                    let audioData = interaction.output_audio?.data;
                    let mimeType = interaction.output_audio?.mime_type;

                    if (!audioData) {
                        for (const step of interaction.steps || []) {
                            if (step.type === 'model_output') {
                                for (const block of (step as any).content || []) {
                                    if (block.type === 'audio' && block.data) {
                                        audioData = block.data;
                                        mimeType = block.mime_type;
                                        break;
                                    }
                                }
                            }
                            if (audioData) break;
                        }
                    }

                    if (!audioData) {
                        throw new Error(`No audio data received for chunk ${i + 1}`);
                    }

                    return { i, pcm: Buffer.from(audioData, 'base64'), mimeType: mimeType || 'audio/l16', cost: this.calculateTTSCost(chunk.length, true) };
                }),
            );

            // Results arrive in order (Promise.all preserves order), but sort defensively
            chunkResults.sort((a, b) => a.i - b.i);
            for (const result of chunkResults) {
                pcmBuffers.push(result.pcm);
                if (!finalMimeType) finalMimeType = result.mimeType;
                totalCost += result.cost;
            }

            const audioBuffer = Buffer.concat(pcmBuffers);

            // Log audio format details
            console.log(`🎵 Audio format details:`);
            console.log(`   📄 MIME type: ${finalMimeType || 'unknown'}`);
            console.log(`   📦 Total Buffer size: ${(audioBuffer.length / 1024).toFixed(1)} KB`);
            console.log(`   🔍 First 16 bytes (hex): ${audioBuffer.slice(0, 16).toString('hex')}`);

            // Check if this is raw PCM audio that needs conversion
            const normalizedMimeType = finalMimeType.toLowerCase();
            const isPCM = normalizedMimeType.includes('pcm') || normalizedMimeType.includes('l16');

            if (isPCM) {
                console.log(`🔄 Detected raw PCM audio - conversion needed`);
                console.log(`   🔄 Converting PCM to AAC...`);

                // Extract PCM parameters from MIME type
                const pcmParams = this.audioProcessingService.parsePCMParams(finalMimeType || '');
                console.log(`   📊 PCM params:`, pcmParams);

                // Convert PCM to M4A
                const m4aBuffer = await this.audioProcessingService.convertPCMToFormat(audioBuffer, pcmParams, 'm4a');
                console.log(`   ✅ PCM converted to M4A: ${(m4aBuffer.length / 1024).toFixed(1)} KB`);

                return {
                    audioBuffer: m4aBuffer,
                    cost: totalCost,
                    format: 'm4a',
                    mimeType: 'audio/mp4',
                };
            } else {
                // Detect audio format by checking magic numbers for standard formats
                const audioFormat = this.audioProcessingService.detectAudioFormat(audioBuffer);
                console.log(`   🎧 Detected format: ${audioFormat}`);

                return {
                    audioBuffer,
                    cost: totalCost,
                    format: audioFormat,
                    mimeType: finalMimeType || this.audioProcessingService.getMimeTypeForFormat(audioFormat),
                };
            }
        } catch (error) {
            console.error('❌ Multi-speaker audio generation failed:', error);
            throw error;
        }
    }

    /**
     * Generates speech from text using Google Cloud TTS (Neural2) for high quality
     * or falls back to Gemini Flash TTS for cost efficiency.
     */
    async generateSpeech(
        text: string,
        isProUser: boolean = false,
        options: {
            voice?: 'Puck' | 'Charon' | 'Kore' | 'Fenrir';
            speed?: number; // 0.25 to 4.0
            format?: 'm4a' | 'wav';
        } = {},
    ): Promise<{
        audioBuffer: Buffer;
        format: string;
        duration?: number;
        cost: number;
        model: string;
    }> {
        // Default options
        const { voice = 'Puck', speed = 1.0, format = 'm4a' } = options;

        // Validate text length
        // Google Cloud TTS is available for ALL users (Pro gets higher limits if needed, but we keep it generous)
        const maxLength = isProUser ? 10000 : 5000;
        if (text.length > maxLength) {
            throw new Error(`Text too long for ${isProUser ? 'Pro' : 'Free'} tier. Maximum ${maxLength} characters allowed.`);
        }

        // Google Cloud TTS (Standard Voices) Implementation
        // Available for ALL users. No Gemini fallback.
        // Cost: $4.00/1M characters (Cheapest option)

        // Ensure we have TTS credentials configured (Base64/JSON env or local key file)
        if (!this.hasGoogleCloudTtsCredentials()) {
            throw new Error('Google Cloud TTS credentials are not configured. Cannot generate speech.');
        }

        try {
            const client = this.getGoogleCloudTtsClient();
            const config = this.getGoogleCloudVoice(voice);

            console.log(`🎙️ [Google Cloud TTS] Generating speech using STANDARD voices ($4/1M chars):`);
            console.log(`   📝 Text length: ${text.length} characters`);
            console.log(`   🎵 Voice: ${config.name} (${voice}), Speed: ${speed}x`);

            const request = {
                input: { text: text },
                voice: { languageCode: 'en-US', name: config.name, ssmlGender: config.ssmlGender },
                audioConfig: {
                    audioEncoding: format === 'wav' ? 'LINEAR16' : 'MP3',
                    speakingRate: speed,
                    pitch: 0,
                },
            };

            // @ts-ignore - types mismatch between loopback's injection and actual client sometimes
            const [response] = await client.synthesizeSpeech(request);
            const audioContent = response.audioContent;

            if (!audioContent) {
                throw new Error('No audio content received from Google Cloud TTS');
            }

            const audioBuffer = Buffer.from(audioContent);

            // Calculate cost: Standard is $4.00 per 1M characters
            const cost = (text.length / 1000000) * 4.0;

            // Estimate duration (rough calculation)
            const wordCount = text.split(/\s+/).length;
            const estimatedDuration = (wordCount / 150) * 60; // seconds

            console.log(`✅ [Google Cloud TTS] Generation completed using Standard voice:`);
            console.log(`   🔊 Audio size: ${(audioBuffer.length / 1024).toFixed(1)} KB`);
            console.log(`   💰 Cost: $${cost.toFixed(6)}`);

            return {
                audioBuffer,
                format: 'm4a',
                duration: estimatedDuration,
                cost,
                model: 'google-cloud-tts-standard',
            };
        } catch (error: any) {
            console.error('❌ Google Cloud TTS failed:', error);
            throw error; // Re-throw error, no fallback
        }
    }

    /**
     * Generates speech specifically for article summaries.
     * Optimizes text for better TTS output.
     */
    async generateSummaryAudio(
        articleId: string,
        summaryText: string,
        isProUser: boolean = false,
        options: {
            voice?: 'Puck' | 'Charon' | 'Kore' | 'Fenrir';
            speed?: number;
            language?: string; // Add language support
        } = {},
    ): Promise<{
        audioBuffer: Buffer;
        format: string;
        duration?: number;
        cost: number;
        model: string;
    }> {
        console.log(`🎙️[TTS] Generating audio for article ${articleId} summary`);

        const language = options.language || 'en';

        // Optimize summary text for TTS (pass language to avoid bad English fixes on Spanish text)
        const optimizedText = this.optimizeTextForTTS(summaryText, language);

        // Use default voice optimized for article reading
        const ttsOptions = {
            voice: options.voice || 'Charon', // Charon is good for longer content
            speed: options.speed || 0.9, // Slightly slower for better comprehension
            format: 'm4a' as const,
        };

        const result = await this.generateSpeech(optimizedText, isProUser, ttsOptions);

        console.log(`✅[TTS] Summary audio generated for article ${articleId}`);
        return result;
    }

    /**
     * Suggests existing collections that might be a good fit for a specific article.
     *
     * @param articleInfo - The title and content/summary of the article.
     * @param collectionNames - A list of the user's existing collection names.
     * @param isProUser - Whether the user is a Pro user (affects model choice).
     * @returns A promise that resolves to an array of suggested collection names.
     */
    async suggestCollectionsForArticle(
        articleInfo: { title: string; content: string },
        collectionNames: string[],
        isProUser: boolean = false,
    ): Promise<string[]> {
        if (!collectionNames || collectionNames.length === 0) {
            return [];
        }

        const ai = this.getAiClient();

        // Truncate content to avoid excessive token usage
        const maxContentLength = 1000;
        const truncatedContent =
            articleInfo.content.length > maxContentLength ? articleInfo.content.substring(0, maxContentLength) + '...' : articleInfo.content;

        const prompt = `
      I have an article and a list of existing collections.
      Please suggest which of the existing collections this article would fit into best.

      Article Title: "${articleInfo.title}"
      Article Content Snippet: "${truncatedContent}"

      Existing Collections:
      ${collectionNames.map((name) => `- ${name}`).join('\n')}

Instructions:
1. Select the most relevant collections from the list provided.
      2. If the article fits into multiple collections, list them all(up to 3).
      3. If it doesn't fit well into any, return an empty array.
4. Return ONLY a JSON array of strings(collection names).

      Example output: ["Tech News", "Reading List"]
  `;

        const inputTokens = this.estimateTokens(prompt);

        // Use FREE_TEXT model for efficiency as this is a simple classification task
        const model = GEMINI_MODELS.FREE_TEXT;

        try {
            const result = await this.withRetry(() =>
                this.generationService.generateText({
                    model: 'free',
                    prompt,
                }),
            );

            const responseText = result.text || '[]';
            const outputTokens = result.outputTokens ?? this.estimateTokens(responseText);
            const actualInputTokens = result.inputTokens ?? inputTokens;
            const costs = this.calculateCost(actualInputTokens, outputTokens, result.model);

            console.log(`=== AI COLLECTION SUGGESTION COST === `);
            console.log(`Model: ${costs.model} `);
            console.log(`💰 Total cost: ${this.formatCost(costs.totalCost)} `);
            console.log(`📊 Tokens: ${(actualInputTokens + outputTokens).toLocaleString()} `);
            console.log(`=====================================`);

            const cleanResponse = responseText.replace(/```json\n?/g, '').replace(/```\n?/g, '');
            const suggestions = JSON.parse(cleanResponse);

            return Array.isArray(suggestions) ? suggestions : [];
        } catch (error) {
            console.error('Failed to suggest collections:', error);
            return [];
        }
    }

    /**
     * Suggests new collections based on a list of articles.
     *
     * @param articles - A list of articles (title and optional summary).
     * @param isProUser - Whether the user is a Pro user.
     * @returns A promise that resolves to an array of suggested collections (name, emoji, reason).
     */
    async suggestNewCollections(
        articles: { title: string; summary?: string }[],
        isProUser: boolean = false,
    ): Promise<{ name: string; emoji: string; reason: string }[]> {
        if (!articles || articles.length === 0) {
            return [];
        }

        // Limit to last 20 articles to keep context manageable
        const recentArticles = articles.slice(0, 20);
        const articlesList = recentArticles
            .map((a) => `- "${a.title}"${a.summary ? `: ${a.summary.substring(0, 100)}...` : ''} `)
            .join('\n');

        const prompt = `
      Here is a list of articles a user has saved.
  Suggest 3 - 5 new collections that would help organize these articles effectively.

    Articles:
      ${articlesList}

Instructions:
1. Identify common themes or topics.
      2. Suggest collection names that are concise and descriptive.
      3. Choose a relevant emoji for each collection.
      4. Provide a brief reason for the suggestion.
      5. Return ONLY a JSON array of objects.

      Example format:
[
  {
    "name": "AI & Tech",
    "emoji": "🤖",
    "reason": "Several articles about artificial intelligence and technology trends."
  }
]
  `;

        const inputTokens = this.estimateTokens(prompt);
        const model = this.getModel(isProUser); // Use Pro model for better reasoning if available

        try {
            const result = await this.withRetry(() =>
                this.generationService.generateText({
                    model: isProUser ? 'pro' : 'free',
                    prompt,
                }),
            );

            const responseText = result.text || '[]';
            const outputTokens = result.outputTokens ?? this.estimateTokens(responseText);
            const actualInputTokens = result.inputTokens ?? inputTokens;
            const costs = this.calculateCost(actualInputTokens, outputTokens, result.model);

            console.log(`=== AI NEW COLLECTION SUGGESTION COST === `);
            console.log(`Model: ${costs.model} `);
            console.log(`💰 Total cost: ${this.formatCost(costs.totalCost)} `);
            console.log(`📊 Tokens: ${(actualInputTokens + outputTokens).toLocaleString()} `);
            console.log(`========================================= `);

            const cleanResponse = responseText.replace(/```json\n?/g, '').replace(/```\n?/g, '');
            const suggestions = JSON.parse(cleanResponse);

            return Array.isArray(suggestions) ? suggestions : [];
        } catch (error) {
            console.error('Failed to suggest new collections:', error);
            return [];
        }
    }

    /**
     * Calculates TTS costs based on character count and user tier.
     * Updated for Pro-only podcast feature using Flash model.
     */
    private calculateTTSCost(characterCount: number, isProUser: boolean): number {
        // Gemini 2.5 Flash Audio pricing: ~$10.00 per 1M audio tokens
        // 1M characters ≈ 1.6M audio tokens ≈ $16.00
        // We normalize to character count for easier comparison with Google Cloud TTS ($16.00)
        const ratePerCharacter = 16.0 / 1000000;

        return characterCount * ratePerCharacter;
    }

    /**
     * Gets available TTS voices for the user's tier.
     */
    getTTSVoices(isProUser: boolean = false): {
        voice: string;
        description: string;
        recommended: string;
    }[] {
        const voices = [
            {
                voice: 'Puck',
                description: 'Expressive and dynamic voice, good for engaging content',
                recommended: 'News articles, blog posts',
            },
            {
                voice: 'Charon',
                description: 'Clear and measured voice, ideal for longer content',
                recommended: 'Academic papers, detailed summaries',
            },
            {
                voice: 'Kore',
                description: 'Warm and friendly voice, great for casual content',
                recommended: 'Personal stories, informal articles',
            },
            {
                voice: 'Fenrir',
                description: 'Authoritative and professional voice',
                recommended: 'Business content, formal reports',
            },
        ];

        // Pro users get access to all voices, Free users get limited selection
        return isProUser ? voices : voices.slice(0, 2);
    }

    /**
     * Splits text into chunks of a specified size with overlap.
     * Useful for processing large texts that exceed token limits.
     *
     * @param text - The text to chunk.
     * @param chunkSize - The maximum number of characters per chunk (default: 4000).
     * @param overlap - The number of characters to overlap between chunks (default: 200).
     * @returns An array of text chunks.
     */
    public chunkText(text: string, chunkSize: number = 4000, overlap: number = 200): string[] {
        if (!text) return [];

        const chunks: string[] = [];
        let i = 0;

        while (i < text.length) {
            let limit = Math.min(i + chunkSize, text.length);

            // If we are not at the end, try to find a good break point
            if (limit < text.length) {
                // 1. Try to break at a paragraph or sentence end
                const lastSentenceEnd = Math.max(
                    text.lastIndexOf('.\n', limit),
                    text.lastIndexOf('. ', limit),
                    text.lastIndexOf('? ', limit),
                    text.lastIndexOf('! ', limit),
                );

                // If we found a sentence end reasonably close to the limit (e.g., within last 20%)
                if (lastSentenceEnd !== -1 && lastSentenceEnd > limit - chunkSize * 0.2) {
                    limit = lastSentenceEnd + 1;
                } else {
                    // 2. Fallback: Break at the last space to avoid splitting words
                    const lastSpace = text.lastIndexOf(' ', limit);
                    // Only use lastSpace if it's after the current start 'i'
                    if (lastSpace !== -1 && lastSpace > i) {
                        limit = lastSpace;
                    }
                    // If no space found (e.g. huge URL), we are forced to split hard at 'limit'
                }
            }

            const chunk = text.substring(i, limit).trim();
            if (chunk) chunks.push(chunk);

            // If we reached the end, stop
            if (limit >= text.length) break;

            // Calculate next start position with overlap
            // We want to start 'overlap' characters before the current 'limit'
            let nextStart = limit - overlap;

            // Ensure we don't get stuck or go backwards too far
            if (nextStart <= i) {
                // If overlap is larger than the chunk we just made, just advance by 1/2 chunk or something safe
                nextStart = i + Math.floor(chunk.length / 2);
            }

            // Align nextStart to the beginning of a word (find space before)
            const spaceBeforeNext = text.lastIndexOf(' ', nextStart);
            if (spaceBeforeNext !== -1 && spaceBeforeNext > i) {
                nextStart = spaceBeforeNext + 1;
            }

            i = nextStart;
        }

        return chunks;
    }

    /**
     * Optimizes text for better TTS pronunciation and flow.
     */
    private optimizeTextForTTS(text: string, language: string = 'en'): string {
        let optimized = text
            // Common cleanups (universal)
            .replace(/#{1,6}\s/g, '') // Remove markdown headers
            .replace(/\*\*(.*?)\*\*/g, '$1') // Remove bold markdown
            .replace(/\*(.*?)\*/g, '$1') // Remove italic markdown
            .replace(/\s+/g, ' ')
            .trim();

        // Only apply pronunciation fixes for English
        if (language.startsWith('en')) {
            optimized = optimized
                .replace(/\bAI\b/g, 'A.I.')
                .replace(/\bAPI\b/g, 'A.P.I.')
                .replace(/\bURL\b/g, 'U.R.L.')
                .replace(/\bCEO\b/g, 'C.E.O.')
                .replace(/\bCTO\b/g, 'C.T.O.')
                .replace(/\. /g, '. ... ') // Add pause after sentences
                .replace(/: /g, ': ... ') // Add pause after colons
                .replace(/(\d+)%/g, '$1 percent') // "50%" becomes "50 percent"
                .replace(/\$(\d+)/g, '$1 dollars'); // "$100" becomes "100 dollars"
        }

        return optimized;
    }

    /**
     * Generates a prompt for creating a technical visualization based on the provided text and context.
     *
     * @param text - The text to visualize.
     * @param context - The surrounding context.
     * @param style - The desired style (blueprint, hand-drawn, knolling).
     * @returns The generated prompt string.
     */
    async generateVisualPrompt(text: string, context: string, style: string): Promise<string> {
        const prompt = `
      You are an expert technical illustrator.
      Create a detailed image generation prompt for a technical visualization of the following concept.

      ** Concept to Visualize **: "${text}"
  ** Context **: "${context}"
    ** Target Style **: ${style}

      ** CRITICAL "ANTI-SLOP" CONSTRAINTS **:
1. NO photorealism.The image must look like a diagram, blueprint, or sketch.
      2. NO human faces or realistic human figures.Use abstract avatars or stick figures if necessary.
      3. NO text generation inside the image.Do not attempt to write labels.
      4. The style must be abstract, technical, or educational.
      5. ${style === 'blueprint' ? 'Use technical blueprint style with grid lines and white lines on blue background.' : ''}
6. ${style === 'hand-drawn' ? 'Use loose, hand-drawn whiteboard sketch style.' : ''}
7. ${style === 'knolling' ? 'Use flat-lay knolling photography style of objects arranged in parallel/90-degree angles.' : ''}

      Output ONLY the prompt string to be fed into the image generator.
    `;

        const result = await this.generateContent(prompt, false);
        return result || '';
    }

    /**
     * Generates an image using the Gemini Image model.
     *
     * @param prompt - The prompt to use.
     * @returns The image data buffer.
     */
    async generateVisualizationImage(prompt: string): Promise<Buffer> {
        const ai = this.getAiClient();
        try {
            const model = GEMINI_MODELS.IMAGE;

            const interaction = await this.withRetry(() =>
                ai.interactions.create({
                    model,
                    input: prompt,
                    store: false,
                }),
            );

            // SDK convenience property for image output
            if (interaction.output_image?.data) {
                return Buffer.from(interaction.output_image.data, 'base64');
            }

            // Fallback: iterate steps for image content
            for (const step of interaction.steps || []) {
                if (step.type === 'model_output') {
                    for (const block of (step as any).content || []) {
                        if (block.type === 'image' && block.data) {
                            return Buffer.from(block.data, 'base64');
                        }
                    }
                }
            }

            throw new Error('No image data found in interaction response');
        } catch (e: any) {
            console.error('Image generation failed:', e);
            throw new Error(`Image generation failed: ${e.message}`);
        }
    }

    /**
     * Sends a chat message within an article conversation.
     * On the first turn, sends the full context prompt (article + system instruction).
     * On subsequent turns, sends only the user message using server-side state via
     * previous_interaction_id — avoiding resending the full conversation history.
     */
    async generateChatMessage(params: {
        message: string;
        fullContextPrompt: string;
        systemInstruction?: string;
        history?: ChatTurnMessage[];
        userPrompt?: string;
        previousInteractionId?: string;
    }): Promise<{ response: string; interactionId: string }> {
        const result = await this.withRetry(() =>
            this.generationService.generateChatReply({
                ...params,
                model: 'free',
            }),
        );

        return {
            response: result.response,
            interactionId: result.interactionId || '',
        };
    }

    async generateResearchReport(
        query: string,
        articles: { id: string; title: string; excerpt?: string; content?: string }[],
        chunks?: { articleTitle: string; chunkText: string }[],
    ): Promise<string> {
        // Use retrieved chunks where available and document text for other sources.
        let sourceContext: string;
        if (chunks?.length) {
            const byArticle = new Map<string, string[]>();
            for (const c of chunks) {
                const existing = byArticle.get(c.articleTitle) || [];
                existing.push(c.chunkText.substring(0, 1500));
                byArticle.set(c.articleTitle, existing);
            }
            sourceContext = articles
                .map((article, index) => {
                    const retrievedChunks = byArticle.get(article.title);
                    const text = retrievedChunks?.length
                        ? retrievedChunks.join('\n\n')
                        : (article.content || article.excerpt || '').substring(0, 2000);
                    return `[Article ${index + 1}] "${article.title}" (id: ${article.id})\n${text}`;
                })
                .join('\n\n---\n\n');
        } else {
            const maxPerArticle = 2000;
            sourceContext = articles
                .map((a, i) => {
                    const snippet = (a.content || a.excerpt || '').substring(0, maxPerArticle);
                    return `[Article ${i + 1}] "${a.title}" (id: ${a.id})\n${snippet}`;
                })
                .join('\n\n---\n\n');
        }

        const prompt = `USER QUERY: "${query}"

ARTICLES FROM THE USER'S LIBRARY:
${sourceContext}`;

        const inputTokens = this.estimateTokens(`${RESEARCH_SYSTEM_INSTRUCTION}\n${prompt}`);

        const result = await this.withRetry(() =>
            this.generationService.generateText({
                model: 'free',
                systemInstruction: RESEARCH_SYSTEM_INSTRUCTION,
                prompt,
            }),
        );

        const outputTokens = result.outputTokens ?? this.estimateTokens(result.text);
        const actualInputTokens = result.inputTokens ?? inputTokens;
        const costs = this.calculateCost(actualInputTokens, outputTokens, result.model, result.cachedInputTokens);

        console.log(`=== AI RESEARCH REPORT COST ===`);
        console.log(`Model: ${costs.model}`);
        console.log(`Articles analyzed: ${articles.length}`);
        console.log(`Chunks used: ${chunks?.length ?? 0}`);
        console.log(`💰 Total cost: ${this.formatCost(costs.totalCost)}`);
        console.log(`📊 Tokens: ${(actualInputTokens + outputTokens).toLocaleString()}${result.cachedInputTokens ? ` (cached: ${result.cachedInputTokens.toLocaleString()})` : ''}`);
        console.log(`================================`);

        return result.text;
    }
}
