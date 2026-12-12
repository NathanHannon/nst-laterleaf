/**
 * Shape of `req.user` attached by WorkosStrategy (WorkOS AuthKit JWT) or
 * AppAuthGuard (revocable browser-extension Bearer token).
 */
export interface AuthUserProfile {
    /** External identity ID (WorkOS `sub`, e.g. `user_01...`). */
    id: string;
    /** External identity ID matching `users.auth_id`. */
    authId: string;
    role?: string;
    roles?: string[];
    permissions?: string[];
    featureFlags?: string[];
    /** True when authenticated via a revocable browser-extension token. */
    isExtensionToken?: boolean;
    /** Row ID in `user_extension_tokens` when `isExtensionToken` is true. */
    extensionTokenId?: string;
    /** Full decoded JWT payload (or token metadata for extension tokens). */
    rawToken: Record<string, unknown>;
}
