import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../../prisma/prisma.service';
import { AI_TRAINING_CONSENT_POLICY_TYPE } from '../../../common/constants/consent.constants';

export const AI_MODEL_TRAINING_POLICY_TYPE = AI_TRAINING_CONSENT_POLICY_TYPE;
export const AI_TRAINING_ELIGIBLE_VERDICTS = ['true_positive', 'false_positive'] as const;

/**
 * Cổng DUY NHẤT để trích xuất dữ liệu gán nhãn (reviewVerdict) phục vụ huấn luyện lại mô hình AI.
 * Bắt buộc lọc theo consent `ai_model_training` đang ở trạng thái 'active' (DEF-CON-02).
 */
@Injectable()
export class AiTrainingDataService {
    constructor(private readonly prisma: PrismaService) {}

    /** Danh sách patientId (distinct) đang có consent 'active' cho policyType = 'ai_model_training'. */
    async consentedPatientIds(): Promise<string[]> {
        const rows = await this.prisma.consent.findMany({
            where: {
                status: 'active',
                expiresAt: { gt: new Date() },
                policy: { policyType: AI_MODEL_TRAINING_POLICY_TYPE },
            },
            select: { patientId: true },
            distinct: ['patientId'],
        });
        return rows.map((row) => row.patientId);
    }

    /**
     * Xuất các EcgAnomalyEvent đã được bác sĩ xác nhận (true_positive | false_positive)
     * và CHỈ thuộc những bệnh nhân có consent 'ai_model_training' đang active.
     */
    async exportConsentedLabels() {
        const patientIds = await this.consentedPatientIds();
        if (patientIds.length === 0) {
            return [];
        }

        return this.prisma.ecgAnomalyEvent.findMany({
            where: {
                reviewVerdict: { in: [...AI_TRAINING_ELIGIBLE_VERDICTS] },
                analysis: {
                    ecgRecording: {
                        encounter: {
                            patientId: { in: patientIds },
                        },
                    },
                },
            },
            include: {
                analysis: {
                    select: {
                        analysisId: true,
                        modelVersionId: true,
                        ecgRecordingId: true,
                        ecgRecording: {
                            select: {
                                encounterId: true,
                                signalFileUrl: true,
                                signalFormat: true,
                                sampleRateHz: true,
                                numLeads: true,
                                leadNames: true,
                                encounter: { select: { patientId: true } },
                            },
                        },
                    },
                },
            },
            orderBy: { reviewedAt: 'desc' },
        });
    }
}
