import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { ActorRoleService } from '../../../identity-access/user/actor-role.service';
import { DoctorService } from '../../../identity-access/doctor/doctor.service';
import { ACTOR_ROLE } from '../../../../common/constants/actor-role.constant';
import { Icd10CatalogService } from '../../icd10-catalog/icd10-catalog.service';
import { assertEncounterAwaitingReview } from '../shared/encounter-lab-results.util';
import { CreateDiagnosisConclusionDto } from './dto/create-diagnosis-conclusion.dto';
import { UpdateDiagnosisConclusionDto } from './dto/update-diagnosis-conclusion.dto';
import { FindFinalDiagnosesQueryDto } from './dto/find-final-diagnoses-query.dto';

const DIAGNOSIS_TYPE_FINAL = 'final';

/**
 * SE05, "Kết luận chuyên môn (Bác sĩ)": ghi chẩn đoán CHÍNH THỨC (Diagnosis.diagnosisType='final') sau khi xem kết quả
 * cận lâm sàng. Danh mục bệnh lý chuẩn hoá ICD-10 (dùng chung Icd10CatalogService với SE02).
 *
 * Theo schema mới: Diagnosis.doctorId là Doctor.doctorId (không còn diagnosedByUserId) và không còn liên kết AI.
 *
 * CỔNG: chỉ ghi khi Encounter = 'awaiting_review' (lab-test đã báo mọi cận lâm sàng xong). Xem
 * assertEncounterAwaitingReview. Chẩn đoán final là căn cứ cho đơn thuốc ở SE06 (Prescription.diagnosisId).
 *
 * Quy tắc isPrimary: mỗi lượt khám tối đa 1 chẩn đoán final primary. Chẩn đoán final ĐẦU TIÊN tự là primary nếu bác sĩ
 * không nói gì; đặt isPrimary=true cho chẩn đoán mới sẽ hạ primary cũ (cùng transaction).
 */
@Injectable()
export class DiagnosisConclusionService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly actorRoleService: ActorRoleService,
        private readonly doctorService: DoctorService,
        private readonly icd10CatalogService: Icd10CatalogService,
    ) { }

    async create(encounterId: string, dto: CreateDiagnosisConclusionDto, currentUserId: string) {
        await this.actorRoleService.assertActorRole(currentUserId, [ACTOR_ROLE.DOCTOR]);
        const doctor = await this.doctorService.findByUserId(currentUserId);

        await assertEncounterAwaitingReview(this.prisma, encounterId);

        const icd10 = await this.icd10CatalogService.getByCode(dto.icd10Code);
        if (!icd10.isActive) {
            throw new BadRequestException(`Mã ICD-10 '${dto.icd10Code}' đã ngưng sử dụng, vui lòng chọn mã khác.`);
        }

        return this.prisma.$transaction(async (tx) => {
            // Chặn 2 request đồng thời cùng đặt primary.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`diagnosis:${encounterId}`}))`;

            const latestFinal = await tx.diagnosis.findFirst({
                where: { encounterId, diagnosisType: DIAGNOSIS_TYPE_FINAL },
                orderBy: [{ isPrimary: 'desc' }, { diagnosedAt: 'desc' }, { createdAt: 'desc' }],
                select: { diagnosisId: true, icd10Code: true },
            });
            if (latestFinal && latestFinal.icd10Code === dto.icd10Code) {
                throw new ConflictException(`Lượt khám đã có chẩn đoán chính thức gần nhất mã ${dto.icd10Code} (${latestFinal.diagnosisId}).`);
            }

            const existingPrimary = await tx.diagnosis.count({
                where: { encounterId, diagnosisType: DIAGNOSIS_TYPE_FINAL, isPrimary: true },
            });
            // Luôn có 1 ICD chính: chưa có primary thì chẩn đoán này là chính dù client gửi false.
            const isPrimary = existingPrimary === 0 ? true : (dto.isPrimary ?? false);

            if (isPrimary && existingPrimary > 0) {
                await tx.diagnosis.updateMany({
                    where: { encounterId, diagnosisType: DIAGNOSIS_TYPE_FINAL, isPrimary: true },
                    data: { isPrimary: false },
                });
            }

            return tx.diagnosis.create({
                data: {
                    encounterId,
                    icd10Code: dto.icd10Code,
                    diagnosisName: dto.diagnosisName ?? icd10.icd10Name,
                    diagnosisType: DIAGNOSIS_TYPE_FINAL,
                    doctorId: doctor.doctorId,
                    isPrimary,
                    notes: dto.notes,
                    diagnosedAt: dto.diagnosedAt ? new Date(dto.diagnosedAt) : new Date(),
                },
                include: { icd10: true },
            });
        });
    }

    async update(
        encounterId: string,
        diagnosisId: string,
        dto: UpdateDiagnosisConclusionDto,
        currentUserId: string,
    ) {
        await this.actorRoleService.assertActorRole(currentUserId, [ACTOR_ROLE.DOCTOR]);
        const doctor = await this.doctorService.findByUserId(currentUserId);

        await assertEncounterAwaitingReview(this.prisma, encounterId);

        const existing = await this.prisma.diagnosis.findFirst({
            where: { diagnosisId, encounterId, diagnosisType: DIAGNOSIS_TYPE_FINAL },
        });
        if (!existing) {
            throw new NotFoundException(`Không tìm thấy chẩn đoán chính thức ${diagnosisId} trong lượt khám này.`);
        }

        let resolvedIcd10Name: string | undefined;
        if (dto.icd10Code && dto.icd10Code !== existing.icd10Code) {
            const icd10 = await this.icd10CatalogService.getByCode(dto.icd10Code);
            if (!icd10.isActive) {
                throw new BadRequestException(`Mã ICD-10 '${dto.icd10Code}' đã ngưng sử dụng, vui lòng chọn mã khác.`);
            }
            resolvedIcd10Name = icd10.icd10Name;
        }

        return this.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`diagnosis:${encounterId}`}))`;

            if (dto.isPrimary === true) {
                await tx.diagnosis.updateMany({
                    where: {
                        encounterId,
                        diagnosisType: DIAGNOSIS_TYPE_FINAL,
                        isPrimary: true,
                        diagnosisId: { not: diagnosisId },
                    },
                    data: { isPrimary: false },
                });
            }

            return tx.diagnosis.update({
                where: { diagnosisId },
                data: {
                    ...(dto.icd10Code !== undefined ? { icd10Code: dto.icd10Code } : {}),
                    ...(dto.diagnosisName !== undefined
                        ? { diagnosisName: dto.diagnosisName }
                        : resolvedIcd10Name !== undefined
                        ? { diagnosisName: resolvedIcd10Name }
                        : {}),
                    ...(dto.isPrimary !== undefined ? { isPrimary: dto.isPrimary } : {}),
                    ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
                    diagnosedAt: dto.diagnosedAt ? new Date(dto.diagnosedAt) : new Date(),
                    doctorId: doctor.doctorId,
                },
                include: { icd10: true },
            });
        });
    }

    async findByEncounterId(encounterId: string, query: FindFinalDiagnosesQueryDto) {
        return this.prisma.diagnosis.findMany({
            where: { encounterId, diagnosisType: query.diagnosisType ?? DIAGNOSIS_TYPE_FINAL },
            orderBy: [{ isPrimary: 'desc' }, { diagnosedAt: 'desc' }],
            include: { icd10: true },
        });
    }
}
