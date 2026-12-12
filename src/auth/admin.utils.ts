export function parseAdminClerkIds(csv?: string | null): string[] {
    const raw = csv ?? process.env.ADMIN_CLERK_IDS ?? '';
    return raw
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
}

export function isAdminClerkId(
    clerkId: string | null | undefined,
    csv?: string | null,
): boolean {
    if (!clerkId) return false;
    return parseAdminClerkIds(csv).includes(clerkId);
}
