import {
    ExecutionContext,
    Injectable,
    Optional,
    UnauthorizedException,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import {
    EXTENSION_TOKEN_PREFIX,
    ExtensionAuthService,
} from '../extension-auth.service';

/**
 * Primary route guard for authenticated LaterLeaf endpoints.
 * Accepts either:
 *  1. A WorkOS AuthKit RS256 Bearer JWT (verified via Passport `workos` strategy)
 *  2. A revocable browser-extension Bearer token (`ll_ext_<id>.<secret>`)
 */
@Injectable()
export class AppAuthGuard extends AuthGuard('workos') {
    constructor(
        @Optional()
        private readonly extensionAuthService?: ExtensionAuthService,
    ) {
        super();
    }

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const request = context.switchToHttp().getRequest();
        const authHeader = request?.headers?.authorization as string | undefined;

        if (authHeader?.startsWith(`Bearer ${EXTENSION_TOKEN_PREFIX}`)) {
            if (!this.extensionAuthService) {
                throw new UnauthorizedException('Extension authentication is unavailable.');
            }
            const rawToken = authHeader.slice('Bearer '.length).trim();
            const verified = await this.extensionAuthService.verifyExtensionToken(rawToken);
            if (!verified) {
                throw new UnauthorizedException('Invalid or revoked extension token.');
            }
            request.user = verified.profile;
            return true;
        }

        return (await super.canActivate(context)) as boolean;
    }
}
