import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Request } from 'express';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { MANDATORY_CONSENT_POLICY_TYPES } from '../../../../common/constants/triage-queue.constants';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import { CreateConsentDto } from './dto/create-consent.dto';
import { RevokeConsentDto } from './dto/revoke-consent.dto';
import { FindConsentsQueryDto } from './dto/find-consent-query.dto';

const CONSENT_STATUS_ACTIVE = 'active';
const CONSENT_STATUS_REVOKED = 'revoked';

@Injectable()
export class ConsentService {
  constructor(private readonly prisma: PrismaService) { }

  // POST /consents — ipAddress/deviceInfo lấy TỪ REQUEST, không nhận từ body người dùng gửi lên,
  // để tránh giả mạo nguồn gốc chữ ký (giá trị pháp lý dùng để đối soát sau này).
  async create(dto: CreateConsentDto, currentUser: RequestUser, req: Request) {
    const patient = await this.prisma.patient.findUnique({ where: { patientId: dto.patientId } });
    if (!patient) {
      throw new NotFoundException('Không tìm thấy bệnh nhân');
    }
    const policy = await this.prisma.consentPolicy.findUnique({ where: { policyId: dto.policyId } });
    if (!policy) {
      throw new NotFoundException('Không tìm thấy policy');
    }

    return this.prisma.consent.create({
      data: {
        patientId: dto.patientId,
        encounterId: dto.encounterId,
        policyId: dto.policyId,
        signatureType: dto.signatureType,
        signatureDataUrl: dto.signatureDataUrl,
        signedAt: new Date(),
        // Schema v2: witnessedByUserId NOT NULL -> luôn ghi user thực hiện thao tác (lễ tân tại quầy hoặc chính
        // tài khoản bệnh nhân khi ký online). `witnessedAtCounter` trong body chỉ còn mang tính thông tin.
        witnessedByUserId: currentUser.userId,
        ipAddress: req.ip,
        deviceInfo: req.headers['user-agent'],
        status: CONSENT_STATUS_ACTIVE,
      },
    });
  }

  // PATCH /consents/:id/revoke — bệnh nhân có quyền rút lại sự đồng ý theo luật; giữ lại lịch sử
  // (không xoá dòng), chỉ đổi status + ghi lại thời điểm/lý do.
  async revoke(consentId: string, dto: RevokeConsentDto) {
    const consent = await this.prisma.consent.findUnique({ where: { consentId } });
    if (!consent) {
      throw new NotFoundException('Không tìm thấy consent');
    }
    if (consent.status === CONSENT_STATUS_REVOKED) {
      throw new BadRequestException('Consent này đã được thu hồi trước đó');
    }

    return this.prisma.consent.update({
      where: { consentId },
      data: {
        status: CONSENT_STATUS_REVOKED,
        revokedAt: new Date(),
        revokeReason: dto.revokeReason,
      },
    });
  }

  async findMany(query: FindConsentsQueryDto) {
    return this.prisma.consent.findMany({
      where: {
        patientId: query.patientId,
        status: query.status,
        policy: query.policyType ? { policyType: query.policyType } : undefined,
      },
      include: { policy: true },
      orderBy: { signedAt: 'desc' },
    });
  }

  /**
   * Helper nội bộ (KHÔNG phải HTTP endpoint) — dùng ở Phase 7 (EncounterService.completeRegistration)
   * để kiểm tra bệnh nhân mới đã có consent active loại `policyType` (vd 'data_processing') chưa,
   * trước khi cho phép ENCOUNTERS.status chuyển sang 'registered'. Dùng index
   * Consent(patientId, status) đã thêm ở Phase 0 để tra nhanh.
   */
  async hasActivePolicyConsent(patientId: string, policyType: string): Promise<boolean> {
    const consent = await this.prisma.consent.findFirst({
      where: {
        patientId,
        status: CONSENT_STATUS_ACTIVE,
        policy: { policyType },
      },
    });
    return Boolean(consent);
  }

  /**
   * Biến thể nhận `tx` (check-in online, phase 5): ký các policy BẮT BUỘC mà bệnh nhân CHƯA có consent active,
   * cùng transaction với tạo Encounter. Policy đã có consent active thì bỏ qua (không ký trùng).
   * Còn thiếu mà `accepted` = false -> 400 (bệnh nhân chưa đồng ý). Không có policy hiệu lực -> 400 (cần seed).
   */
  async signMandatoryPoliciesInTx(
    tx: Prisma.TransactionClient,
    params: {
      patientId: string;
      encounterId: string;
      accepted: boolean;
      signatureType: string;
      witnessUserId: string;
      ipAddress?: string | null;
      deviceInfo?: string | null;
    },
  ) {
    const today = new Date();
    const created: any[] = [];
    for (const policyType of MANDATORY_CONSENT_POLICY_TYPES) {
      const existing = await tx.consent.findFirst({
        where: { patientId: params.patientId, status: CONSENT_STATUS_ACTIVE, policy: { policyType } },
        select: { consentId: true },
      });
      if (existing) continue;

      if (!params.accepted) {
        throw new BadRequestException(
          `Bệnh nhân chưa đồng ý chính sách bắt buộc: ${policyType} (cần consentAccepted = true)`,
        );
      }
      const policy = await tx.consentPolicy.findFirst({
        where: {
          policyType,
          effectiveFrom: { lte: today },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }],
        },
        orderBy: { effectiveFrom: 'desc' },
      });
      if (!policy) {
        throw new BadRequestException(`Chưa có policy '${policyType}' đang hiệu lực — cần chạy seed consent policy`);
      }
      created.push(
        await tx.consent.create({
          data: {
            patientId: params.patientId,
            encounterId: params.encounterId,
            policyId: policy.policyId,
            signatureType: params.signatureType,
            signedAt: new Date(),
            witnessedByUserId: params.witnessUserId,
            ipAddress: params.ipAddress ?? null,
            deviceInfo: params.deviceInfo ?? null,
            status: CONSENT_STATUS_ACTIVE,
          },
        }),
      );
    }
    return created;
  }
}