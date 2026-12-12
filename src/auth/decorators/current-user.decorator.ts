import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { AuthUserProfile } from '../interfaces/auth-user-profile.interface';

/**
 * Extracts the authenticated user profile attached by WorkosStrategy or AppAuthGuard.
 * Usage: `getCurrentUser(@CurrentUser() user: AuthUserProfile)`
 */
export const CurrentUser = createParamDecorator(
    (_data: unknown, ctx: ExecutionContext): AuthUserProfile => {
        const request = ctx.switchToHttp().getRequest();
        return request.user;
    },
);
