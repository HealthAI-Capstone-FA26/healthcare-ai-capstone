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
  const patient = await prisma.patient.findUnique({
    where: { patientId },
    select: { userId: true },
  });
  if (!patient) {
    throw new NotFoundException('Không tìm thấy bệnh nhân');
  }

  const isStaff = hasPermissionScope(currentUser.permissions, resource, Action.READ, Scope.GROUP);
  if (!isStaff && patient.userId !== currentUser.userId) {
    throw new ForbiddenException('Bạn không có quyền xem hồ sơ bệnh nhân này');
  }
}
