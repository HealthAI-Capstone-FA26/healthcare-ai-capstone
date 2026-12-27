import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { Action, Resource, Scope } from '../../../../common/constants/permissions.dictionary';
import { hasPermissionScope } from '../../../../common/utils/permission.util';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';

/**
 * Nội bộ (scope >= group) xem được hồ sơ của mọi bệnh nhân.
 * Người chỉ có scope own chỉ xem được hồ sơ gắn với tài khoản của mình (Patient.userId).
 */
export async function assertPatientHistoryReadable(
  prisma: PrismaService,
  patientId: string,
  currentUser: RequestUser,
  resource: Resource,
): Promise<void> {
  return assertPatientHistoryAccess(prisma, patientId, currentUser, resource, Action.READ);
}

/**
 * Kiểm tra quyền thao tác (CREATE/UPDATE) trên hồ sơ dị ứng / tiền sử:
 * - Nhân viên có scope >= group thao tác được mọi bệnh nhân.
 * - Bệnh nhân (scope own) chỉ thao tác được hồ sơ gắn với tài khoản của mình.
 */
export async function assertPatientHistoryWritable(
  prisma: PrismaService,
  patientId: string,
  currentUser: RequestUser,
  resource: Resource,
  action: Action.CREATE | Action.UPDATE,
): Promise<void> {
  return assertPatientHistoryAccess(prisma, patientId, currentUser, resource, action);
}

async function assertPatientHistoryAccess(
  prisma: PrismaService,
  patientId: string,
  currentUser: RequestUser,
  resource: Resource,
  action: Action,
): Promise<void> {
  const patient = await prisma.patient.findUnique({
    where: { patientId },
    select: { userId: true },
  });
  if (!patient) {
    throw new NotFoundException('Không tìm thấy bệnh nhân');
  }

  const isStaff = hasPermissionScope(currentUser.permissions, resource, action, Scope.GROUP);
  if (!isStaff && patient.userId !== currentUser.userId) {
    throw new ForbiddenException('Bạn không có quyền truy cập hồ sơ bệnh nhân này');
  }
}
