import {
    CanActivate,
    ExecutionContext,
    ForbiddenException,
    Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { TURNSTILE_ACTION_KEY } from './turnstile.decorator';
import { TurnstileService } from './turnstile.service';

@Injectable()
export class TurnstileGuard implements CanActivate {
    constructor(
        private readonly reflector: Reflector,
        private readonly turnstileService: TurnstileService,
    ) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const expectedAction = this.reflector.getAllAndOverride<string>(
            TURNSTILE_ACTION_KEY,
            [context.getHandler(), context.getClass()],
        );
        if (!expectedAction) {
            throw new ForbiddenException('forbidden');
        }

        const request = context.switchToHttp().getRequest<Request>();
        const body = request.body as Record<string, unknown> | undefined;
        const token =
            body?.['cf-turnstile-response'] ??
            request.headers['x-turnstile-response'];

        const clientIp = this.extractClientIp(request);
        await this.turnstileService.verify(token, expectedAction, clientIp);
        return true;
    }

    private extractClientIp(request: Request): string | undefined {
        const cfConnectingIp = request.headers['cf-connecting-ip'];
        if (typeof cfConnectingIp === 'string' && cfConnectingIp.trim()) {
            return cfConnectingIp.trim();
        }

        const forwardedFor = request.headers['x-forwarded-for'];
        if (typeof forwardedFor === 'string' && forwardedFor.trim()) {
            const firstIp = forwardedFor.split(',')[0]?.trim();
            if (firstIp) return firstIp;
        } else if (Array.isArray(forwardedFor) && forwardedFor[0]?.trim()) {
            return forwardedFor[0].trim();
        }

        return request.ip || undefined;
    }
}
