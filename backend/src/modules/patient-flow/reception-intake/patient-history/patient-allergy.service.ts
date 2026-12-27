import { Injectable, NotFoundException } from '@nestjs/common';
import { Action, Resource } from '../../../../common/constants/permissions.dictionary';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import { CreatePatientAllergyDto } from './dto/create-patient-allergy.dto';
import {
  assertPatientHistoryReadable,
  assertPatientHistoryWritable,
} from './patient-history-access.util';
import { assertPatientHistoryEditableForEncounter } from './patient-history-lock.util';

@Injectable()
export class PatientAllergyService {
  constructor(private readonly prisma: PrismaService) { }

  // POST /patients/:patientId/allergies — hồ sơ dài hạn, không gắn với 1 lượt khám.
  async create(patientId: string, dto: CreatePatientAllergyDto, currentUser: RequestUser) {
    await assertPatientHistoryWritable(
      this.prisma,
      patientId,
      currentUser,
      Resource.ALLERGY,
      Action.CREATE,
    );
    await assertPatientHistoryEditableForEncounter(this.prisma, patientId, currentUser, dto.encounterId);

    return this.prisma.patientAllergy.create({
      data: {
        patientId,
        allergyText: dto.allergyText.trim(),
        recordedByUserId: currentUser.userId,
        recordedAt: new Date(),
      },
    });
  }

  // PATCH /patients/:patientId/allergies/:allergyId — cập nhật bản ghi dị ứng hiện có.
  async update(
    patientId: string,
    allergyId: string,
    dto: CreatePatientAllergyDto,
    currentUser: RequestUser,
  ) {
    await assertPatientHistoryWritable(
      this.prisma,
      patientId,
      currentUser,
      Resource.ALLERGY,
      Action.UPDATE,
    );
    await assertPatientHistoryEditableForEncounter(this.prisma, patientId, currentUser, dto.encounterId);

    const existing = await this.prisma.patientAllergy.findFirst({
      where: { allergyId, patientId },
    });
    if (!existing) {
      throw new NotFoundException('Không tìm thấy bản ghi dị ứng của bệnh nhân');
    }

    return this.prisma.patientAllergy.update({
      where: { allergyId },
      data: {
        allergyText: dto.allergyText.trim(),
        recordedByUserId: currentUser.userId,
        recordedAt: new Date(),
      },
    });
  }

  async findByPatientId(patientId: string, currentUser: RequestUser) {
    await assertPatientHistoryReadable(this.prisma, patientId, currentUser, Resource.ALLERGY);

    return this.prisma.patientAllergy.findMany({
      where: { patientId },
      orderBy: { recordedAt: 'desc' },
    });
  }
}
