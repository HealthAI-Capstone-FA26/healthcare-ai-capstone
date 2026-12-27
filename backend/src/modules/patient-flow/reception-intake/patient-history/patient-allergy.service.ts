import { Injectable, NotFoundException } from '@nestjs/common';
import { Resource } from '../../../../common/constants/permissions.dictionary';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import { CreatePatientAllergyDto } from './dto/create-patient-allergy.dto';
import { assertPatientHistoryReadable } from './patient-history-access.util';
import { assertPatientHistoryEditableForEncounter } from './patient-history-lock.util';

@Injectable()
export class PatientAllergyService {
  constructor(private readonly prisma: PrismaService) { }

  private async assertPatientExists(patientId: string): Promise<void> {
    const patient = await this.prisma.patient.findUnique({ where: { patientId } });
    if (!patient) {
      throw new NotFoundException('Không tìm thấy bệnh nhân');
    }
  }

  // POST /patients/:patientId/allergies — hồ sơ dài hạn, không gắn với 1 lượt khám.
  async create(patientId: string, dto: CreatePatientAllergyDto, currentUser: RequestUser) {
    await this.assertPatientExists(patientId);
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

  async findByPatientId(patientId: string, currentUser: RequestUser) {
    await assertPatientHistoryReadable(this.prisma, patientId, currentUser, Resource.ALLERGY);

    return this.prisma.patientAllergy.findMany({
      where: { patientId },
      orderBy: { recordedAt: 'desc' },
    });
  }
}
