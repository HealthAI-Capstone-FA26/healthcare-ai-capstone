import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Action, Resource } from '../../../../common/constants/permissions.dictionary';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import { CreatePatientMedicalHistoryDto } from './dto/create-patient-medical-history.dto';
import { UpdatePatientMedicalHistoryDto } from './dto/update-patient-medical-history.dto';
import { UpdatePatientMedicalHistoryStatusDto } from './dto/update-patient-medical-history-status.dto';
import { FindPatientMedicalHistoryQueryDto } from './dto/find-patient-medical-history-query.dto';
import {
  assertPatientHistoryReadable,
  assertPatientHistoryWritable,
} from './patient-history-access.util';
import { assertPatientHistoryEditableForEncounter } from './patient-history-lock.util';

@Injectable()
export class PatientMedicalHistoryService {
  constructor(private readonly prisma: PrismaService) { }

  // POST /patients/:patientId/medical-history — hồ sơ dài hạn, không gắn cứng vào 1 lượt khám:
  // mỗi lần khai báo tạo 1 dòng mới (không upsert theo patientId vì 1 bệnh nhân có thể có nhiều
  // bệnh nền/tiền sử phẫu thuật/tiền sử gia đình khác nhau).
  async create(
    patientId: string,
    dto: CreatePatientMedicalHistoryDto,
    currentUser: RequestUser,
  ) {
    await assertPatientHistoryWritable(
      this.prisma,
      patientId,
      currentUser,
      Resource.CONDITION,
      Action.CREATE,
    );
    await assertPatientHistoryEditableForEncounter(this.prisma, patientId, currentUser, dto.encounterId);

    return this.prisma.patientMedicalHistory.create({
      data: {
        patientId,
        historyType: dto.historyType,
        conditionName: dto.conditionName.trim(),
        onsetDate: dto.onsetDate ? new Date(dto.onsetDate) : undefined,
        notes: dto.notes?.trim() || undefined,
        recordedByUserId: currentUser.userId,
        recordedAt: new Date(),
      },
    });
  }

  // PATCH /patients/:patientId/medical-history/:historyId — cập nhật tiền sử bệnh nền hiện có.
  async update(
    patientId: string,
    historyId: string,
    dto: UpdatePatientMedicalHistoryDto,
    currentUser: RequestUser,
  ) {
    await assertPatientHistoryWritable(
      this.prisma,
      patientId,
      currentUser,
      Resource.CONDITION,
      Action.UPDATE,
    );
    await assertPatientHistoryEditableForEncounter(this.prisma, patientId, currentUser, dto.encounterId);

    const existing = await this.prisma.patientMedicalHistory.findFirst({
      where: { historyId, patientId },
    });
    if (!existing) {
      throw new NotFoundException('Không tìm thấy tiền sử bệnh đã ghi nhận của bệnh nhân');
    }

    return this.prisma.patientMedicalHistory.update({
      where: { historyId },
      data: {
        ...(dto.historyType !== undefined ? { historyType: dto.historyType } : {}),
        ...(dto.conditionName !== undefined ? { conditionName: dto.conditionName.trim() } : {}),
        ...(dto.onsetDate !== undefined
          ? { onsetDate: dto.onsetDate ? new Date(dto.onsetDate) : null }
          : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes?.trim() || null } : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
        recordedByUserId: currentUser.userId,
        recordedAt: new Date(),
      },
    });
  }

  async findByPatientId(
    patientId: string,
    query: FindPatientMedicalHistoryQueryDto,
    currentUser: RequestUser,
  ) {
    await assertPatientHistoryReadable(this.prisma, patientId, currentUser, Resource.CONDITION);

    return this.prisma.patientMedicalHistory.findMany({
      where: { patientId, historyType: query.historyType },
      orderBy: { recordedAt: 'desc' },
    });
  }

  // PATCH /medical-history/:id/status — CHỈ cho đổi status (active/resolved/inactive), không cho
  // sửa conditionName/... (đúng nguyên tắc "không có giới hạn ghi đè, chỉ thêm dòng mới
  // hoặc đổi status" trong module3.md mục 5).
  async updateStatus(
    historyId: string,
    dto: UpdatePatientMedicalHistoryStatusDto,
    currentUser: RequestUser,
  ) {
    const history = await this.prisma.patientMedicalHistory.findUnique({ where: { historyId } });
    if (!history) {
      throw new NotFoundException('Không tìm thấy tiền sử bệnh đã ghi nhận');
    }
    await assertPatientHistoryWritable(
      this.prisma,
      history.patientId,
      currentUser,
      Resource.CONDITION,
      Action.UPDATE,
    );
    await assertPatientHistoryEditableForEncounter(
      this.prisma,
      history.patientId,
      currentUser,
      dto.encounterId,
    );
    if (history.status === dto.status) {
      throw new BadRequestException(`Tiền sử bệnh này đã ở trạng thái '${dto.status}'`);
    }

    return this.prisma.patientMedicalHistory.update({
      where: { historyId },
      data: { status: dto.status },
    });
  }
}
