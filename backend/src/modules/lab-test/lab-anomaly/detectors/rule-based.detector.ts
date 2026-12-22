import { Injectable } from '@nestjs/common';
import { ResultParameterThreshold } from '@prisma/client';
import {
    LabDetectionResult,
    LabResultDetector,
    LabResultWithValues,
    LabRiskLevel,
} from '../interfaces/lab-result-detector.interface';
import { ResultThresholdResolver } from '../../lab-reference-range/result-threshold.resolver';

/**
 * Phát hiện bất thường theo ResultParameterThreshold (tra theo tuổi + giới tính tại thời điểm có kết quả). Một tham số
 * có thể có nhiều dòng ngưỡng (mỗi dòng 1 riskLevel: normal | low | medium | high | critical); giá trị được đối chiếu để
 * tìm dòng có [rangeMin, rangeMax] chứa nó.
 *
 * Phạm vi theo dataType:
 *   - numeric : đối chiếu ngưỡng.
 *   - boolean : `true` = bất thường (mức 'high') — quy ước: tham số boolean mô tả "có dấu hiệu bệnh lý"
 *               (vd: "Phình thất trái = true"). Tham số có ý nghĩa ngược lại cần cấu hình riêng.
 *   - text | enum : KHÔNG tự đánh giá — để bác sĩ đọc trực tiếp.
 */
@Injectable()
export class RuleBasedLabDetector implements LabResultDetector {
    constructor(private readonly thresholdResolver: ResultThresholdResolver) {}

    private evaluateNumeric(
        value: number,
        rows: ResultParameterThreshold[],
    ): { isAbnormal: boolean; riskLevel: LabRiskLevel | null; matchedRow: ResultParameterThreshold | null } {
        const matchedRow = rows.find((r) => {
            const min = r.rangeMin !== null ? Number(r.rangeMin) : -Infinity;
            const max = r.rangeMax !== null ? Number(r.rangeMax) : Infinity;
            return value >= min && value <= max;
        });

        if (!matchedRow) {
            return { isAbnormal: false, riskLevel: null, matchedRow: null };
        }

        const isAbnormal = matchedRow.riskLevel !== 'normal';
        return {
            isAbnormal,
            riskLevel: isAbnormal ? (matchedRow.riskLevel as LabRiskLevel) : null,
            matchedRow,
        };
    }

    private buildReason(params: {
        parameterName: string;
        unit: string | null;
        value: number | string;
        isAbnormal: boolean;
        riskLevel: LabRiskLevel | null;
        row: ResultParameterThreshold | null;
    }): string {
        const { parameterName, unit, value, isAbnormal, riskLevel, row } = params;
        const unitStr = unit ? ` ${unit}` : '';
        if (!row) {
            return `${parameterName} đo được ${value}${unitStr}, không khớp dải ngưỡng áp dụng nên chưa thể xác định bình thường hay bất thường.`;
        }
        if (!isAbnormal) {
            return `${parameterName} đo được ${value}${unitStr}, trong khoảng an toàn.`;
        }
        const rangeStr = row ? ` (khoảng tham chiếu: ${row.rangeMin ?? '−∞'}–${row.rangeMax ?? '+∞'}${unitStr})` : '';
        return `${parameterName} đo được ${value}${unitStr}, mức độ nguy cơ: ${riskLevel}${rangeStr}.`;
    }

    /**
     * Đánh giá NHANH 1 giá trị số chưa lưu (preview realtime cho kết quả OCR) bằng ĐÚNG logic/ngưỡng của detect():
     * cùng ResultThresholdResolver, cùng evaluateNumeric, cùng buildReason. `noMatchingBand` đánh dấu giá trị không được
     * phân loại bởi bất kỳ dải ngưỡng nào để giao diện không mặc định kết luận là bình thường.
     */
    async previewNumeric(params: {
        parameterId: string;
        parameterName: string;
        unit: string | null;
        value: number;
        age: number | null;
        gender: string | null;
        at: Date;
    }): Promise<{
        isAbnormal: boolean;
        riskLevel: LabRiskLevel | null;
        expectedMin: number | null;
        expectedMax: number | null;
        reason: string;
        hasThresholds: boolean;
        noMatchingBand: boolean;
    }> {
        const rows = await this.thresholdResolver.findApplicableRows(params.parameterId, params.age, params.gender, params.at);
        if (rows.length === 0) {
            return {
                isAbnormal: false, riskLevel: null, expectedMin: null, expectedMax: null, hasThresholds: false, noMatchingBand: false,
                reason: 'Chưa cấu hình ngưỡng tham chiếu áp dụng cho chỉ số này ở nhóm tuổi/giới tính của bệnh nhân.',
            };
        }
        const { isAbnormal, riskLevel, matchedRow } = this.evaluateNumeric(params.value, rows);
        const normalRow = rows.find((r) => r.riskLevel === 'normal') ?? null;
        return {
            isAbnormal,
            riskLevel,
            expectedMin: normalRow?.rangeMin != null ? Number(normalRow.rangeMin) : null,
            expectedMax: normalRow?.rangeMax != null ? Number(normalRow.rangeMax) : null,
            hasThresholds: true,
            noMatchingBand: matchedRow === null,
            reason: this.buildReason({ parameterName: params.parameterName, unit: params.unit, value: params.value, isAbnormal, riskLevel, row: matchedRow }),
        };
    }

    async detect(labResult: LabResultWithValues): Promise<LabDetectionResult[]> {
        const { dateOfBirth, gender } = labResult.patientContext;
        const at = labResult.resultedAt ?? new Date();
        const age = dateOfBirth ? this.thresholdResolver.calculateAge(dateOfBirth, at) : null;

        const results: LabDetectionResult[] = [];

        for (const value of labResult.values) {
            const parameterName = value.parameter.parameterName ?? value.parameter.parameterCode;

            if (value.parameter.dataType === 'numeric') {
                if (value.valueNumeric === null || value.valueNumeric === undefined) continue;

                const numericValue = Number(value.valueNumeric);
                const rows = await this.thresholdResolver.findApplicableRows(value.parameterId, age, gender, at);

                if (rows.length === 0) {
                    results.push({
                        resultValueId: value.resultValueId,
                        parameterId: value.parameterId,
                        isAbnormal: false,
                        riskLevel: null,
                        thresholdId: null,
                        expectedMin: null,
                        expectedMax: null,
                        reason: 'Chưa cấu hình ngưỡng tham chiếu áp dụng cho chỉ số này ở nhóm tuổi/giới tính của bệnh nhân.',
                    });
                    continue;
                }

                const { isAbnormal, riskLevel, matchedRow } = this.evaluateNumeric(numericValue, rows);
                const normalRow = rows.find((r) => r.riskLevel === 'normal') ?? null;

                results.push({
                    resultValueId: value.resultValueId,
                    parameterId: value.parameterId,
                    isAbnormal,
                    riskLevel,
                    thresholdId: matchedRow?.thresholdId ?? null,
                    expectedMin: normalRow?.rangeMin != null ? Number(normalRow.rangeMin) : null,
                    expectedMax: normalRow?.rangeMax != null ? Number(normalRow.rangeMax) : null,
                    reason: this.buildReason({
                        parameterName,
                        unit: value.parameter.unit,
                        value: numericValue,
                        isAbnormal,
                        riskLevel,
                        row: matchedRow,
                    }),
                });
                continue;
            }

            if (value.parameter.dataType === 'boolean') {
                if (value.valueBoolean === null || value.valueBoolean === undefined) continue;

                const isAbnormal = value.valueBoolean === true;
                results.push({
                    resultValueId: value.resultValueId,
                    parameterId: value.parameterId,
                    isAbnormal,
                    riskLevel: isAbnormal ? 'high' : null,
                    thresholdId: null,
                    expectedMin: null,
                    expectedMax: null,
                    reason: isAbnormal ? `${parameterName} ghi nhận dấu hiệu bất thường — cần bác sĩ xem xét.` : undefined,
                });
            }
            // text | enum: không tự đánh giá.
        }

        return results;
    }
}
