import { ForbiddenException } from '@nestjs/common';
import type { RequestUser } from '../../modules/identity-access/auth/strategies/jwt.strategy';
import { Action, Resource, Scope } from '../constants/permissions.dictionary';
import { hasPermissionScope } from './permission.util';

/** Có quyền đọc scope group/all (nhân viên) thì không bị giới hạn theo chủ hồ sơ. */
export function canReadBeyondOwn(user: RequestUser, resource: Resource): boolean {
    return hasPermissionScope(user.permissions, resource, Action.READ, Scope.GROUP);
}

/** Chỉ có scope own thì dữ liệu phải thuộc hồ sơ bệnh nhân của chính user. */
export function assertOwnerOrStaff(user: RequestUser, resource: Resource, ownerUserId: string | null | undefined): void {
    if (canReadBeyondOwn(user, resource)) return;
    if (!ownerUserId || ownerUserId !== user.userId) {
        throw new ForbiddenException('Bạn không có quyền truy cập dữ liệu này');
    }
}
