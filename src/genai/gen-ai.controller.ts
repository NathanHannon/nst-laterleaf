import { BadRequestException, Body, Controller, ForbiddenException, Get, Post, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppAuthGuard } from '../auth/guards/auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthUserProfile } from '../auth/interfaces/auth-user-profile.interface';
import { isAdminProfile } from '../auth/auth.utils';
import { UsersService } from '../users/users.service';
import { GenAiService } from './gen-ai.service';
import { GenerationService } from './generation.service';
import type { GenerationModel, GenerationProviderName } from './providers/generation-provider.interface';

interface CompareGenerationRequest {
    prompt: string;
    model: GenerationModel;
    providers: GenerationProviderName[];
}

interface CompareGenerationResult {
    provider: GenerationProviderName;
    model?: string;
    text?: string;
    inputTokens?: number;
    outputTokens?: number;
    estimatedCostUsd?: number;
    durationMs: number;
    error?: string;
}

/**
 */
@UseGuards(AppAuthGuard)
@Controller('ai')
export class GenAiController {
    constructor(
        private readonly genAiService: GenAiService,
        private readonly generationService: GenerationService,
        private readonly usersService: UsersService,
        private readonly configService: ConfigService,
    ) { }

    private requireAdmin(currentUser: AuthUserProfile): void {
        const adminUserIds = this.configService.get<string>('ADMIN_USER_IDS');
        if (isAdminProfile(currentUser, adminUserIds)) {
            return;
        }

        throw new ForbiddenException('Admin access required');
    }

    @Get('tts-voices')
    async getTtsVoices(@CurrentUser() currentUser: AuthUserProfile): Promise<object[]> {
        const dbUser = await this.usersService.findByAuthId(currentUser.authId);
        const isAdmin = isAdminProfile(
            currentUser,
            this.configService.get<string>('ADMIN_USER_IDS'),
        );
        const isProUser = Boolean(dbUser?.isPro || isAdmin);

        return this.genAiService.getTTSVoices(isProUser);
    }

    @Post('compare')
    async compareProviders(
        @CurrentUser() currentUser: AuthUserProfile,
        @Body() body: CompareGenerationRequest,
    ): Promise<{ results: CompareGenerationResult[] }> {
        this.requireAdmin(currentUser);

        const prompt = body.prompt?.trim();
        const allowedModels: GenerationModel[] = ['free', 'pro', 'podcast'];
        const providers = [...new Set(body.providers || [])].filter(
            (provider): provider is GenerationProviderName => provider === 'gemini' || provider === 'openai-compatible',
        );

        if (!prompt || prompt.length > 20_000) {
            throw new BadRequestException('Prompt must contain between 1 and 20,000 characters');
        }
        if (!allowedModels.includes(body.model) || providers.length === 0) {
            throw new BadRequestException('A valid model tier and at least one provider are required');
        }

        const results = await Promise.all(
            providers.map(async (provider): Promise<CompareGenerationResult> => {
                const startedAt = performance.now();
                try {
                    const result = await this.generationService.generateTextWithProvider(provider, {
                        prompt,
                        model: body.model,
                    });
                    return {
                        provider,
                        ...result,
                        durationMs: Math.round(performance.now() - startedAt),
                    };
                } catch (error) {
                    return {
                        provider,
                        durationMs: Math.round(performance.now() - startedAt),
                        error: error instanceof Error ? error.message : 'Provider request failed',
                    };
                }
            }),
        );

        return { results };
    }
}
