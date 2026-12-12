import {
    BadRequestException,
    Body,
    Controller,
    ForbiddenException,
    HttpCode,
    HttpStatus,
    Post,
    UseGuards,
} from '@nestjs/common';
import { AppAuthGuard } from './guards/auth.guard';
import { CurrentUser } from './decorators/current-user.decorator';
import type { AuthUserProfile } from './interfaces/auth-user-profile.interface';
import { ExtensionAuthService } from './extension-auth.service';

@Controller('auth/extension')
export class ExtensionAuthController {
    constructor(private readonly extensionAuthService: ExtensionAuthService) { }

    /**
     * Mints a short-lived single-use exchange code for the browser extension.
     * Requires a live WorkOS user JWT (cannot be called with an existing extension token).
     */
    @Post('code')
    @UseGuards(AppAuthGuard)
    async createExchangeCode(
        @CurrentUser() currentUser: AuthUserProfile,
        @Body() body?: { label?: string },
    ): Promise<{ code: string; expiresAt: string }> {
        if (currentUser.isExtensionToken) {
            throw new ForbiddenException('Extension tokens cannot mint new authorization codes.');
        }

        const label =
            typeof body?.label === 'string' && body.label.trim().length > 0
                ? body.label.trim()
                : 'Browser Extension';

        return this.extensionAuthService.createExchangeCode(currentUser.authId, label);
    }

    /**
     * Public endpoint called by the browser extension background worker to redeem
     * a single-use code for a revocable Bearer token (`ll_ext_...`).
     */
    @Post('exchange')
    @HttpCode(HttpStatus.OK)
    async exchangeCode(@Body() body?: { code?: string }) {
        if (!body?.code || typeof body.code !== 'string') {
            throw new BadRequestException('Authorization code is required.');
        }
        return this.extensionAuthService.exchangeCodeForToken(body.code);
    }

    /**
     * Revokes the calling extension token (when invoked by the extension on sign-out)
     * or revokes all extension tokens for the signed-in web user.
     */
    @Post('revoke')
    @HttpCode(HttpStatus.OK)
    @UseGuards(AppAuthGuard)
    async revoke(
        @CurrentUser() currentUser: AuthUserProfile,
        @Body() body?: { revokeAll?: boolean },
    ): Promise<{ revoked: boolean; count?: number }> {
        if (currentUser.isExtensionToken && currentUser.extensionTokenId && !body?.revokeAll) {
            await this.extensionAuthService.revokeTokenById(currentUser.extensionTokenId);
            return { revoked: true, count: 1 };
        }

        const count = await this.extensionAuthService.revokeAllForAuthId(currentUser.authId);
        return { revoked: true, count };
    }
}
