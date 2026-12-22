import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { EncounterStatus } from '../../../../common/utils/encounter-status.util';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';

const DOCTOR_OR_ADMIN_ROLE_CODES = new Set(['cardiologist', 'doctor', 'admin']);

const NURSE_LOCKED_ENCOUNTER_STATUSES = new Set<string>([
  EncounterStatus.WAITING_FOR_DOCTOR,
  EncounterStatus.IN_PROGRESS,
  EncounterStatus.AWAITING_DIAGNOSTICS,
  EncounterStatus.DIAGNOSTICS_IN_PROGRESS,
  EncounterStatus.AWAITING_REVIEW,
  EncounterStatus.FINISHED,
  EncounterStatus.CANCELLED,
]);

/**
 * Kiểm tra quyền chỉnh sửa dị ứng / tiền sử bệnh gắn với 1 lượt khám:
 * - Luôn chặn nếu lượt khám đã `finished` hoặc `cancelled`.
 * - Nếu người thực hiện KHÔNG phải bác sĩ/admin: chặn khi phiên sinh hiệu đã `isLocked = true`
 *   hoặc lượt khám đã rời trạng thái `registered`.
 * - Bác sĩ vẫn được phép bổ sung/cập nhật trạng thái dị ứng & tiền sử bệnh trong lúc khám (`in_progress`, ...).
 */
export async function assertPatientHistoryEditableForEncounter(
  prisma: PrismaService,
  patientId: string,
  currentUser: RequestUser,
  encounterId?: string,
): Promise<void> {
  if (!encounterId) {
    return;
  }

  const encounter = await prisma.encounter.findUnique({
    where: { encounterId },
    select: { encounterId: true, patientId: true, status: true },
  });

  if (!encounter || encounter.patientId !== patientId) {
    throw new NotFoundException('Không tìm thấy lượt khám hợp lệ của bệnh nhân.');
  }

  if (
    encounter.status === EncounterStatus.FINISHED ||
    encounter.status === EncounterStatus.CANCELLED
  ) {
    throw new BadRequestException(
      `Lượt khám đã ở trạng thái '${encounter.status}', không thể chỉnh sửa dị ứng / tiền sử bệnh.`,
    );
  }

  const user = await prisma.user.findUnique({
    where: { userId: currentUser.userId },
    select: { role: { select: { roleCode: true } } },
  });
  const roleCode = user?.role?.roleCode?.toLowerCase() ?? '';
  if (DOCTOR_OR_ADMIN_ROLE_CODES.has(roleCode)) {
    return;
  }

  const lockedSession = await prisma.vitalSignSession.findFirst({
    where: { encounterId, isLocked: true },
    select: { vitalSessionId: true },
  });

  if (lockedSession || NURSE_LOCKED_ENCOUNTER_STATUSES.has(encounter.status)) {
    throw new BadRequestException(
      'Sinh hiệu của lượt khám đã được xác nhận hoàn tất, điều dưỡng không thể chỉnh sửa dị ứng hoặc tiền sử bệnh.',
    );
  }
}
