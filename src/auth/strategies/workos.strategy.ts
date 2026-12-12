import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import * as jwksRsa from 'jwks-rsa';
import { AuthUserProfile } from '../interfaces/auth-user-profile.interface';

/**
 * Passport strategy verifying WorkOS AuthKit RS256 JWTs against the
 * WorkOS JWKS endpoint (`https://api.workos.com/sso/jwks/<clientId>`).
 */
@Injectable()
export class WorkosStrategy extends PassportStrategy(Strategy, 'workos') {
    constructor(configService: ConfigService) {
        const clientId = configService.get<string>('WORKOS_CLIENT_ID')?.trim();
        const configuredJwksUri = configService.get<string>('WORKOS_JWKS_URL')?.trim();
        const jwksUri =
            configuredJwksUri ||
            (clientId ? `https://api.workos.com/sso/jwks/${clientId}` : undefined);

        if (!jwksUri) {
            throw new Error(
                'WORKOS_CLIENT_ID or WORKOS_JWKS_URL environment variable must be set',
            );
        }

        const issuer = configService.get<string>('WORKOS_ISSUER')?.trim();

        super({
            jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
            algorithms: ['RS256'],
            ...(issuer ? { issuer } : {}),
            secretOrKeyProvider: jwksRsa.passportJwtSecret({
                cache: true,
                rateLimit: true,
                jwksRequestsPerMinute: 10,
                jwksUri,
            }),
        });
    }

    validate(payload: Record<string, unknown>): AuthUserProfile {
        const authId = String(payload.sub ?? '');
        const role = typeof payload.role === 'string' ? payload.role : undefined;
        const roles = Array.isArray(payload.roles)
            ? payload.roles.filter((r): r is string => typeof r === 'string')
            : undefined;
        const permissions = Array.isArray(payload.permissions)
            ? payload.permissions.filter((p): p is string => typeof p === 'string')
            : undefined;
        const featureFlags = Array.isArray(payload.feature_flags)
            ? payload.feature_flags.filter((f): f is string => typeof f === 'string')
            : undefined;

        return {
            id: authId,
            authId,
            role,
            roles,
            permissions,
            featureFlags,
            rawToken: payload,
        };
    }
}
