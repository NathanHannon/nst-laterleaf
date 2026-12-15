import type { AuthUserProfile } from './interfaces/auth-user-profile.interface';

export function parseAdminUserIds(csv?: string | null): string[] {
    const raw = csv ?? process.env.ADMIN_USER_IDS ?? '';
    return raw
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
}

export function isAdminUserId(
    authId: string | null | undefined,
    adminIdsCsv?: string | null,
): boolean {
    if (!authId) return false;
    return parseAdminUserIds(adminIdsCsv).includes(authId);
}

export function isAdminProfile(
    profile: AuthUserProfile | undefined,
    adminIdsCsv?: string | null,
): boolean {
    if (!profile) return false;
    if (profile.role === 'admin' || profile.roles?.includes('admin')) {
        return true;
    }
    const adminIds = parseAdminUserIds(adminIdsCsv);
    return adminIds.includes(profile.authId);
}

export function isModeratorOrAdminProfile(
    profile: AuthUserProfile | undefined,
    adminIdsCsv?: string | null,
): boolean {
    if (!profile) return false;
    if (isAdminProfile(profile, adminIdsCsv)) return true;
    return profile.role === 'moderator' || Boolean(profile.roles?.includes('moderator'));
}

export function hasProOrAdminAccess(
    userIsPro: boolean | undefined,
    profile: AuthUserProfile | undefined,
    adminIdsCsv?: string | null,
): boolean {
    if (userIsPro) return true;
    if (!profile) return false;
    if (isAdminProfile(profile, adminIdsCsv)) return true;
    if (profile.featureFlags?.includes('research_grade_ai')) return true;
    return false;
}
