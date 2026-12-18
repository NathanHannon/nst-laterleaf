import { AudioProcessingService } from './audio-processing.service';
import { GEMINI_MODELS } from './constants/ai-models';
import { GenAiService } from './gen-ai.service';
import type { GenerationService } from './generation.service';

describe('GenAiService', () => {
    it('uses the shared summary prompt and model for all subscription tiers', async () => {
        const generationService = {
            generateTextWithProvider: jest.fn().mockResolvedValue({
                text: 'OpenAI summary',
                model: 'gpt-6-luna',
                inputTokens: 1_000,
                outputTokens: 1_000,
            }),
        } as unknown as GenerationService;
        const service = new GenAiService({} as AudioProcessingService, generationService);
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

        await expect(service.generateSummary('Article content', false, undefined, 'en', 'openai-compatible'))
            .resolves.toBe('OpenAI summary');
        await expect(service.generateSummary('Article content', true, undefined, 'en', 'openai-compatible'))
            .resolves.toBe('OpenAI summary');

        expect(generationService.generateTextWithProvider).toHaveBeenCalledWith(
            'openai-compatible',
            expect.objectContaining({ model: 'free' }),
        );
        const firstRequest = (generationService.generateTextWithProvider as jest.Mock).mock.calls[0][1];
        const secondRequest = (generationService.generateTextWithProvider as jest.Mock).mock.calls[1][1];
        expect(secondRequest).toEqual(firstRequest);
        expect(firstRequest.systemInstruction).toContain('## Key claims');
        expect(firstRequest.systemInstruction).toContain('## Keep in mind');
        expect(firstRequest.systemInstruction).toContain('## Reading map');
        expect(firstRequest.prompt).toContain('Article content');
        expect(logSpy).toHaveBeenCalledWith('Model: gpt-6-luna');

        logSpy.mockRestore();
    });

    it('generates multi-speaker podcast audio with Gemini 3.8 TTS Interactions API', async () => {
        const audioProcessingService = new AudioProcessingService();
        const convertSpy = jest
            .spyOn(audioProcessingService, 'convertPCMToFormat')
            .mockResolvedValue(Buffer.from('fake-m4a-audio'));
        const service = new GenAiService(audioProcessingService, {} as GenerationService);
        const createInteraction = jest.fn().mockResolvedValue({
            output_audio: {
                data: Buffer.from('raw-pcm-chunk').toString('base64'),
                mime_type: 'audio/l16;rate=24000',
            },
        });
        const getAiClientSpy = jest
            .spyOn(service as any, 'getAiClient')
            .mockReturnValue({ interactions: { create: createInteraction } });
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

        const script = [
            'Speaker 1: Welcome back! Today we are talking about compilers.',
            'Speaker 2: Wait, compilers are way cooler than people think.',
        ].join('\n');

        const result = await service.generatePodcastAudio(script, true, 'puck-kore');

        expect(getAiClientSpy).toHaveBeenCalledWith('v1beta');
        expect(createInteraction).toHaveBeenCalledWith({
            model: GEMINI_MODELS.TTS_MULTI,
            input: [
                {
                    type: 'user_input',
                    content: [
                        {
                            type: 'text',
                            text: 'Welcome back! Today we are talking about compilers.',
                            annotations: [{ type: 'speech_metadata', speaker: 'Speaker 1' }],
                        },
                        {
                            type: 'text',
                            text: 'Wait, compilers are way cooler than people think.',
                            annotations: [{ type: 'speech_metadata', speaker: 'Speaker 2' }],
                        },
                    ],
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
                        { speaker: 'Speaker 1', voice: 'Puck' },
                        { speaker: 'Speaker 2', voice: 'Kore' },
                    ],
                },
            },
            store: false,
        });
        expect(convertSpy).toHaveBeenCalledWith(
            Buffer.from('raw-pcm-chunk'),
            { sampleRate: 24000, bitDepth: 16, channels: 1 },
            'm4a',
        );
        expect(result.format).toBe('m4a');
        expect(result.mimeType).toBe('audio/mp4');
        expect(result.audioBuffer).toEqual(Buffer.from('fake-m4a-audio'));

        logSpy.mockRestore();
    });

    it('calibrates podcast script word targets and truncation limits to duration', async () => {
        const generateText = jest.fn().mockResolvedValue({
            text: 'Speaker 1: Hello.\nSpeaker 2: Hi there.',
            model: GEMINI_MODELS.PODCAST,
            inputTokens: 200,
            outputTokens: 20,
        });
        const service = new GenAiService(new AudioProcessingService(), {
            generateText,
        } as unknown as GenerationService);
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

        await service.generatePodcastScript('Test Article', 'Some body text.', { duration: 'medium' });

        const mediumPrompt = generateText.mock.calls[0][0].prompt as string;
        expect(mediumPrompt).toContain('1200-1450 spoken words');
        expect(mediumPrompt).toContain('1550 words');

        await service.generatePodcastScript('Test Article', 'Some body text.', { duration: 'short' });

        const shortPrompt = generateText.mock.calls[1][0].prompt as string;
        expect(shortPrompt).toContain('600-750 spoken words');
        expect(shortPrompt).toContain('800 words');

        logSpy.mockRestore();
    });
});

describe('AudioProcessingService.parsePodcastScriptTurns', () => {
    it('strips speaker labels, merges consecutive speaker lines, and handles continuations', () => {
        const service = new AudioProcessingService();
        const turns = service.parsePodcastScriptTurns([
            'Speaker 1: First line.',
            'Continuation of first speaker.',
            '**Speaker 2:** Second speaker responds.',
            'Speaker2: And adds another thought.',
        ].join('\n'));

        expect(turns).toEqual([
            { speaker: 'Speaker 1', text: 'First line. Continuation of first speaker.' },
            { speaker: 'Speaker 2', text: 'Second speaker responds. And adds another thought.' },
        ]);
    });
});