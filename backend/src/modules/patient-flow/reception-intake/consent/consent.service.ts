import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Request } from 'express';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { consentExpiresAt, SUPPORTED_CONSENT_POLICY_TYPES } from '../../../../common/constants/consent.constants';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import { attachConsentSigners } from './consent-signer.util';
import { CreateConsentDto } from './dto/create-consent.dto';
import { RevokeConsentDto } from './dto/revoke-consent.dto';
import { FindConsentsQueryDto } from './dto/find-consent-query.dto';

const CONSENT_STATUS_ACTIVE = 'active';
const CONSENT_STATUS_REVOKED = 'revoked';
const SUPPORTED_POLICY_TYPES = new Set<string>(SUPPORTED_CONSENT_POLICY_TYPES);

export interface SignConsentItemInput {
  policyId?: string;
  policyType?: string;
  accepted?: boolean;
  signatureType?: string;
  signatureDataUrl?: string;
  witnessedAtCounter?: boolean;
}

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
    if (!SUPPORTED_POLICY_TYPES.has(policy.policyType)) {
      throw new BadRequestException(`Không hỗ trợ consent policy '${policy.policyType}'`);
    }

    const signedAt = new Date();
    return this.prisma.consent.create({
      data: {
        patientId: dto.patientId,
        encounterId: dto.encounterId,
        policyId: dto.policyId,
        signatureType: dto.signatureType,
        signatureDataUrl: dto.signatureDataUrl,
        signedAt,
        expiresAt: consentExpiresAt(signedAt),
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
    if (consent.status !== CONSENT_STATUS_ACTIVE) {
      throw new BadRequestException('Consent này không còn hiệu lực');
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
    const policyFilter: Prisma.ConsentPolicyWhereInput | undefined = query.policyType
      ? SUPPORTED_POLICY_TYPES.has(query.policyType)
        ? { policyType: query.policyType }
        : { policyType: { in: [] } }
      : query.status === CONSENT_STATUS_ACTIVE
        ? { policyType: { in: [...SUPPORTED_CONSENT_POLICY_TYPES] } }
        : undefined;
    const consents = await this.prisma.consent.findMany({
      where: {
        patientId: query.patientId,
        status: query.status,
        ...(query.status === CONSENT_STATUS_ACTIVE ? { expiresAt: { gt: new Date() } } : {}),
        policy: policyFilter,
      },
      include: { policy: true },
      orderBy: { signedAt: 'desc' },
    });
    return attachConsentSigners(this.prisma, consents);
  }

  /**
   * Kiểm tra bệnh nhân có consent active cho policyType hay không.
   */
  async hasActivePolicyConsent(patientId: string, policyType: string): Promise<boolean> {
    const consent = await this.prisma.consent.findFirst({
      where: {
        patientId,
        status: CONSENT_STATUS_ACTIVE,
        expiresAt: { gt: new Date() },
        policy: { policyType },
      },
    });
    return Boolean(consent);
  }

  /**
   * Ghi nhận consent tự chọn được gửi trong lúc check-in online.
   */
  async signConsentsInTx(
    tx: Prisma.TransactionClient,
    params: {
      patientId: string;
      encounterId: string;
      signatureType: string;
      signatureDataUrl?: string | null;
      consents?: SignConsentItemInput[];
      witnessUserId: string;
      ipAddress?: string | null;
      deviceInfo?: string | null;
    },
  ) {
    const today = new Date();
    const created: any[] = [];

    const findEffectivePolicyByType = (policyType: string) =>
      tx.consentPolicy.findFirst({
        where: {
          policyType,
          effectiveFrom: { lte: today },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }],
        },
        orderBy: { effectiveFrom: 'desc' },
      });

    for (const item of params.consents ?? []) {
      if (!item.policyId && !item.policyType) {
        throw new BadRequestException('Mỗi mục trong consents phải truyền policyId hoặc policyType');
      }
      if (item.policyType && !SUPPORTED_POLICY_TYPES.has(item.policyType)) {
        throw new BadRequestException(`Không hỗ trợ consent policy '${item.policyType}'`);
      }
      if (item.accepted === false) {
        continue;
      }

      const policy = item.policyId
        ? await tx.consentPolicy.findUnique({ where: { policyId: item.policyId } })
        : await findEffectivePolicyByType(item.policyType!);

      if (!policy) {
        if (item.policyId) {
          throw new NotFoundException(`Không tìm thấy policy '${item.policyId}'`);
        }
        throw new BadRequestException(
          `Chưa có policy '${item.policyType}' đang hiệu lực — cần chạy seed consent policy`,
        );
      }
      if (!SUPPORTED_POLICY_TYPES.has(policy.policyType)) {
        throw new BadRequestException(`Không hỗ trợ consent policy '${policy.policyType}'`);
      }
      if (item.policyType && policy.policyType !== item.policyType) {
        throw new BadRequestException(
          `policyId '${item.policyId}' không khớp policyType '${item.policyType}'`,
        );
      }

      const signatureDataUrl = item.signatureDataUrl ?? params.signatureDataUrl ?? null;
      const existing = await tx.consent.findFirst({
        where: {
          patientId: params.patientId,
          status: CONSENT_STATUS_ACTIVE,
          expiresAt: { gt: today },
          policyId: policy.policyId,
          ...(signatureDataUrl ? { encounterId: params.encounterId } : {}),
        },
        select: { consentId: true },
      });
      if (existing) continue;

      const signedAt = new Date();
      created.push(
        await tx.consent.create({
          data: {
            patientId: params.patientId,
            encounterId: params.encounterId,
            policyId: policy.policyId,
            signatureType: item.signatureType ?? params.signatureType,
            signatureDataUrl,
            signedAt,
            expiresAt: consentExpiresAt(signedAt),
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