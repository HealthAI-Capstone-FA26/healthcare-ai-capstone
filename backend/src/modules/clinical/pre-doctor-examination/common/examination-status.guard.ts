import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export const EXAMINATION_STATUS = { DRAFT: 'draft', COMPLETED: 'completed', SIGNED: 'signed' } as const;

export function assertExaminationStatusEditable(status: string | null | undefined): void {
    if (status && status !== EXAMINATION_STATUS.DRAFT) {
        throw new ConflictException('Phiếu khám đã hoàn tất, không thể chỉnh sửa.');
    }
}

/** Chặn sửa chẩn đoán ban đầu sau khi phiếu khám đã hoàn tất. Gọi trong transaction đã khoá `diagnosis:{id}`. */
export async function assertExaminationEditable(tx: Prisma.TransactionClient, encounterId: string): Promise<void> {
    const examination = await tx.clinicalExamination.findUnique({ where: { encounterId }, select: { status: true } });
    assertExaminationStatusEditable(examination?.status);
}
