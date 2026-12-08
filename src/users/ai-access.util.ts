import { ForbiddenException } from '@nestjs/common';
import type { User } from './entities/user.entity';

export const AI_DISABLED_ERROR_MESSAGE =
    'AI features are turned off in your Settings. Enable Cloud AI in Settings to use this feature.';

export function isAiEnabled(user?: Pick<User, 'aiEnabled'> | null): boolean {
    return user?.aiEnabled !== false;
}

export function assertAiEnabled(user?: Pick<User, 'aiEnabled'> | null): void {
    if (!isAiEnabled(user)) {
        throw new ForbiddenException(AI_DISABLED_ERROR_MESSAGE);
    }
}
