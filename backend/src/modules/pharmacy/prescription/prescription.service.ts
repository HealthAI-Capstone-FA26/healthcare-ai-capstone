import {
    BadRequestException,
    ForbiddenException,
    Injectable,
    NotFoundException,
    UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../../../prisma/prisma.service';
import { generateUniqueCode } from '../../../common/utils/code-generator.util';
import { EncounterStatus } from '../../../common/utils/encounter-status.util';
import { ACTOR_ROLE } from '../../../common/constants/actor-role.constant';
import { RequestUser } from '../../identity-access/auth/strategies/jwt.strategy';
import { DoctorService } from '../../identity-access/doctor/doctor.service';
import { ActorRoleService } from '../../identity-access/user/actor-role.service';
import { CreatePrescriptionDto } from './dtos/create-prescription.dto';
import { UpdatePrescriptionItemsDto } from './dtos/update-prescription-items.dto';
import { PrescriptionItemDto } from './dtos/prescription-item.dto';
import { UpdatePrescriptionItemDto } from './dtos/update-prescription-item.dto';
import { FindPrescriptionsQueryDto } from './dtos/find-prescriptions-query.dto';
import { SignPrescriptionDto } from './dtos/sign-prescription.dto';

const PRESCRIPTION_CODE_PREFIX = 'DT'; // "Đơn Thuốc"

export const PRESCRIPTION_INCLUDE = {
    items: {
        include: {
            drug: true,
        },
    },
    doctor: true,
    diagnosis: {
        include: { icd10: true },
    },
    encounter: {
        include: { patient: true },
    },
} satisfies Prisma.PrescriptionInclude;

@Injectable()
export class PrescriptionService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly doctorService: DoctorService,
        private readonly actorRoleService: ActorRoleService,
    ) {}

    private generatePrescriptionCode(): Promise<string> {
        return generateUniqueCode(PRESCRIPTION_CODE_PREFIX, async (code) => {
            const existing = await this.prisma.prescription.findUnique({
                where: { prescriptionCode: code },
            });
            return Boolean(existing);
        });
    }

    private async resolveCurrentDoctor(currentUser: RequestUser) {
        await this.actorRoleService.assertActorRole(currentUser.userId, [ACTOR_ROLE.DOCTOR]);
        return this.doctorService.findByUserId(currentUser.userId);
    }

    private async validateDrugItems(items: PrescriptionItemDto[]) {
        const drugIds = [...new Set(items.map((item) => item.drugId))];
        const drugs = await this.prisma.drugCatalog.findMany({
            where: { drugId: { in: drugIds } },
        });
        const drugMap = new Map(drugs.map((d) => [d.drugId, d]));

        for (const item of items) {
            const drug = drugMap.get(item.drugId);
            if (!drug) {
                throw new BadRequestException(`Thuốc với ID "${item.drugId}" không tồn tại trong danh mục`);
            }
            if (!drug.isActive) {
                throw new BadRequestException(`Thuốc "${drug.drugName}" (${drug.drugCode}) đã ngừng lưu hành`);
            }
        }
    }

    // POST /prescriptions
    async create(dto: CreatePrescriptionDto, currentUser: RequestUser) {
        const doctor = await this.resolveCurrentDoctor(currentUser);

        const diagnosis = await this.prisma.diagnosis.findUnique({ where: { diagnosisId: dto.diagnosisId } });
        if (!diagnosis) {
            throw new NotFoundException('Không tìm thấy chẩn đoán');
        }
        if (diagnosis.encounterId !== dto.encounterId) {
            throw new BadRequestException('Chẩn đoán không thuộc lượt khám (encounter) đã truyền');
        }
        if (diagnosis.doctorId && diagnosis.doctorId !== doctor.doctorId) {
            throw new ForbiddenException('Bạn chỉ có thể kê đơn dựa trên chẩn đoán do chính mình ghi nhận');
        }
        if (diagnosis.diagnosisType !== 'final' && diagnosis.diagnosisType !== 'initial') {
            throw new BadRequestException(
                `Chẩn đoán để kê đơn phải là chẩn đoán hợp lệ (chính thức hoặc ban đầu), hiện tại là '${diagnosis.diagnosisType}'.`,
            );
        }

        const encounter = await this.prisma.encounter.findUnique({ where: { encounterId: dto.encounterId } });
        if (!encounter) {
            throw new NotFoundException('Không tìm thấy lượt khám');
        }
        if (encounter.doctorId && encounter.doctorId !== doctor.doctorId) {
            throw new ForbiddenException('Bạn chỉ có thể kê đơn cho lượt khám do chính mình phụ trách');
        }
        const validStatuses = [EncounterStatus.AWAITING_REVIEW, EncounterStatus.IN_PROGRESS];
        if (!validStatuses.includes(encounter.status as EncounterStatus)) {
            throw new ForbiddenException(
                `Chỉ có thể kê đơn khi lượt khám ở trạng thái '${EncounterStatus.AWAITING_REVIEW}' hoặc '${EncounterStatus.IN_PROGRESS}', hiện tại là '${encounter.status}'.`,
            );
        }

        await this.validateDrugItems(dto.items);
        const prescriptionCode = await this.generatePrescriptionCode();

        return this.prisma.$transaction(async (tx) => {
            return tx.prescription.create({
                data: {
                    prescriptionCode,
                    encounterId: dto.encounterId,
                    diagnosisId: dto.diagnosisId,
                    doctorId: doctor.doctorId,
                    status: 'draft',
                    items: {
                        create: dto.items.map((item) => ({
                            drugId: item.drugId,
                            quantity: new Prisma.Decimal(item.quantity),
                            dosage: item.dosage,
                            routeCode: item.routeCode,
                            routeSystem: item.routeSystem,
                            routeDisplay: item.routeDisplay,
                            frequency: item.frequency,
                            durationDays: item.durationDays,
                            instruction: item.instruction,
                        })),
                    },
                },
                include: PRESCRIPTION_INCLUDE,
            });
        });
    }

    // PATCH /prescriptions/:id/items — thay toàn bộ danh sách item, chỉ cho phép khi status=draft
    async updateItems(prescriptionId: string, dto: UpdatePrescriptionItemsDto, currentUser: RequestUser) {
        const doctor = await this.resolveCurrentDoctor(currentUser);
        const prescription = await this.prisma.prescription.findUnique({ where: { prescriptionId } });

        if (!prescription) {
            throw new NotFoundException('Không tìm thấy đơn thuốc');
        }
        if (prescription.doctorId !== doctor.doctorId) {
            throw new ForbiddenException('Bạn chỉ có thể chỉnh sửa đơn thuốc do chính mình kê');
        }
        if (prescription.status !== 'draft') {
            throw new ForbiddenException(
                `Đơn thuốc đang ở trạng thái "${prescription.status}", chỉ có thể chỉnh sửa khi còn ở trạng thái nháp (draft)`,
            );
        }

        await this.validateDrugItems(dto.items);

        return this.prisma.$transaction(async (tx) => {
            await tx.prescriptionItem.deleteMany({ where: { prescriptionId } });
            return tx.prescription.update({
                where: { prescriptionId },
                data: {
                    items: {
                        create: dto.items.map((item) => ({
                            drugId: item.drugId,
                            quantity: new Prisma.Decimal(item.quantity),
                            dosage: item.dosage,
                            routeCode: item.routeCode,
                            routeSystem: item.routeSystem,
                            routeDisplay: item.routeDisplay,
                            frequency: item.frequency,
                            durationDays: item.durationDays,
                            instruction: item.instruction,
                        })),
                    },
                },
                include: PRESCRIPTION_INCLUDE,
            });
        });
    }

    private async assertEditableDraftPrescription(prescriptionId: string, currentUser: RequestUser) {
        const doctor = await this.resolveCurrentDoctor(currentUser);
        const prescription = await this.prisma.prescription.findUnique({ where: { prescriptionId } });

        if (!prescription) {
            throw new NotFoundException('Không tìm thấy đơn thuốc');
        }
        if (prescription.doctorId !== doctor.doctorId) {
            throw new ForbiddenException('Bạn chỉ có thể chỉnh sửa đơn thuốc do chính mình kê');
        }
        if (prescription.status !== 'draft') {
            throw new ForbiddenException(
                `Không thể chỉnh sửa đơn thuốc đã ở trạng thái "${prescription.status}"`,
            );
        }

        return prescription;
    }

    // POST /prescriptions/:id/items — thêm 1 dòng thuốc vào đơn nháp
    async addItem(prescriptionId: string, dto: PrescriptionItemDto, currentUser: RequestUser) {
        await this.assertEditableDraftPrescription(prescriptionId, currentUser);
        await this.validateDrugItems([dto]);

        await this.prisma.prescriptionItem.create({
            data: {
                prescriptionId,
                drugId: dto.drugId,
                quantity: new Prisma.Decimal(dto.quantity),
                dosage: dto.dosage,
                routeCode: dto.routeCode,
                routeSystem: dto.routeSystem,
                routeDisplay: dto.routeDisplay,
                frequency: dto.frequency,
                durationDays: dto.durationDays,
                instruction: dto.instruction,
            },
        });

        return this.findById(prescriptionId);
    }

    // PATCH /prescriptions/:id/items/:itemId — sửa 1 dòng thuốc trong đơn nháp
    async updateItem(
        prescriptionId: string,
        itemId: string,
        dto: UpdatePrescriptionItemDto,
        currentUser: RequestUser,
    ) {
        await this.assertEditableDraftPrescription(prescriptionId, currentUser);

        const existingItem = await this.prisma.prescriptionItem.findUnique({
            where: { prescriptionItemId: itemId },
        });
        if (!existingItem || existingItem.prescriptionId !== prescriptionId) {
            throw new NotFoundException('Không tìm thấy dòng thuốc trong đơn thuốc này');
        }

        if (dto.drugId !== undefined) {
            const drug = await this.prisma.drugCatalog.findUnique({ where: { drugId: dto.drugId } });
            if (!drug) {
                throw new BadRequestException(`Thuốc với ID "${dto.drugId}" không tồn tại trong danh mục`);
            }
            if (!drug.isActive) {
                throw new BadRequestException(`Thuốc "${drug.drugName}" đã ngừng sử dụng, không thể kê đơn`);
            }
        }

        await this.prisma.prescriptionItem.update({
            where: { prescriptionItemId: itemId },
            data: {
                ...(dto.drugId !== undefined ? { drugId: dto.drugId } : {}),
                ...(dto.quantity !== undefined ? { quantity: new Prisma.Decimal(dto.quantity) } : {}),
                ...(dto.dosage !== undefined ? { dosage: dto.dosage } : {}),
                ...(dto.routeCode !== undefined ? { routeCode: dto.routeCode } : {}),
                ...(dto.routeSystem !== undefined ? { routeSystem: dto.routeSystem } : {}),
                ...(dto.routeDisplay !== undefined ? { routeDisplay: dto.routeDisplay } : {}),
                ...(dto.frequency !== undefined ? { frequency: dto.frequency } : {}),
                ...(dto.durationDays !== undefined ? { durationDays: dto.durationDays } : {}),
                ...(dto.instruction !== undefined ? { instruction: dto.instruction } : {}),
            },
        });

        return this.findById(prescriptionId);
    }

    // DELETE /prescriptions/:id/items/:itemId — xoá 1 dòng thuốc khỏi đơn nháp
    async removeItem(prescriptionId: string, itemId: string, currentUser: RequestUser) {
        await this.assertEditableDraftPrescription(prescriptionId, currentUser);

        const existingItem = await this.prisma.prescriptionItem.findUnique({
            where: { prescriptionItemId: itemId },
        });
        if (!existingItem || existingItem.prescriptionId !== prescriptionId) {
            throw new NotFoundException('Không tìm thấy dòng thuốc trong đơn thuốc này');
        }

        await this.prisma.prescriptionItem.delete({
            where: { prescriptionItemId: itemId },
        });

        return this.findById(prescriptionId);
    }

    // POST /prescriptions/:id/sign — bác sĩ kê đơn xác thực mật khẩu và ký xác nhận (draft -> signed)
    async sign(prescriptionId: string, dto: SignPrescriptionDto, currentUser: RequestUser) {
        const doctor = await this.resolveCurrentDoctor(currentUser);

        if (!dto?.password) {
            throw new UnauthorizedException('Vui lòng nhập mật khẩu để xác nhận ký đơn thuốc');
        }
        const userAccount = await this.prisma.user.findUnique({
            where: { userId: currentUser.userId },
            select: { passwordHash: true },
        });
        if (!userAccount?.passwordHash) {
            throw new UnauthorizedException('Mật khẩu xác nhận không chính xác');
        }
        const isPasswordValid = await bcrypt.compare(dto.password, userAccount.passwordHash);
        if (!isPasswordValid) {
            throw new UnauthorizedException('Mật khẩu xác nhận không chính xác');
        }

        const prescription = await this.prisma.prescription.findUnique({
            where: { prescriptionId },
            include: { _count: { select: { items: true } } },
        });

        if (!prescription) {
            throw new NotFoundException('Không tìm thấy đơn thuốc');
        }
        if (prescription.doctorId !== doctor.doctorId) {
            throw new ForbiddenException('Bạn chỉ có thể ký đơn thuốc do chính mình kê');
        }
        if (prescription.status !== 'draft') {
            throw new BadRequestException(
                `Đơn thuốc đang ở trạng thái "${prescription.status}", chỉ có thể ký khi còn ở trạng thái nháp (draft)`,
            );
        }
        if (prescription._count.items === 0) {
            throw new BadRequestException('Đơn thuốc chưa có thuốc nào, không thể ký');
        }

        return this.prisma.prescription.update({
            where: { prescriptionId },
            data: {
                status: 'signed',
                signedAt: new Date(),
            },
            include: PRESCRIPTION_INCLUDE,
        });
    }

    // POST /prescriptions/:id/cancel
    async cancel(prescriptionId: string, currentUser: RequestUser) {
        const doctor = await this.resolveCurrentDoctor(currentUser);
        const prescription = await this.prisma.prescription.findUnique({ where: { prescriptionId } });

        if (!prescription) {
            throw new NotFoundException('Không tìm thấy đơn thuốc');
        }
        if (prescription.doctorId !== doctor.doctorId) {
            throw new ForbiddenException('Bạn chỉ có thể huỷ đơn thuốc do chính mình kê');
        }
        if (prescription.status === 'cancelled') {
            throw new BadRequestException('Đơn thuốc này đã ở trạng thái huỷ');
        }

        return this.prisma.prescription.update({
            where: { prescriptionId },
            data: { status: 'cancelled' },
            include: PRESCRIPTION_INCLUDE,
        });
    }

    // PATCH /prescriptions/:id/printed
    async markAsPrinted(prescriptionId: string) {
        const prescription = await this.prisma.prescription.findUnique({ where: { prescriptionId } });
        if (!prescription) {
            throw new NotFoundException('Không tìm thấy đơn thuốc');
        }

        return this.prisma.prescription.update({
            where: { prescriptionId },
            data: { printedAt: new Date() },
            include: PRESCRIPTION_INCLUDE,
        });
    }

    // GET /prescriptions/:id
    async findById(prescriptionId: string) {
        const prescription = await this.prisma.prescription.findUnique({
            where: { prescriptionId },
            include: PRESCRIPTION_INCLUDE,
        });

        if (!prescription) {
            throw new NotFoundException('Không tìm thấy đơn thuốc');
        }
        return prescription;
    }

    // GET /prescriptions
    // ownerUserId: chỉ trả đơn thuốc thuộc hồ sơ bệnh nhân của user này
    findMany(query: FindPrescriptionsQueryDto, ownerUserId?: string) {
        const where: Prisma.PrescriptionWhereInput = {};
        if (query.encounterId) {
            where.encounterId = query.encounterId;
        }
        if (query.doctorId) {
            where.doctorId = query.doctorId;
        }
        if (query.patientId || ownerUserId) {
            where.encounter = {
                ...(query.patientId ? { patientId: query.patientId } : {}),
                ...(ownerUserId ? { patient: { userId: ownerUserId } } : {}),
            };
        }
        if (query.status) {
            where.status = query.status;
        }

        return this.prisma.prescription.findMany({
            where,
            include: PRESCRIPTION_INCLUDE,
            orderBy: { createdAt: 'desc' },
        });
    }
}
