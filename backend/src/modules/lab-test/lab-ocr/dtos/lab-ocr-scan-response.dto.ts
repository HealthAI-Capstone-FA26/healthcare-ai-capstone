import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/** Chỉ để tài liệu Swagger — payload thật được dựng trong LabOcrService. */
export class LabOcrFieldAlertDto {
    @ApiProperty() isAbnormal: boolean;
    @ApiPropertyOptional({ enum: ['low', 'medium', 'high', 'critical'], nullable: true }) riskLevel: string | null;
    @ApiPropertyOptional({ nullable: true }) expectedMin: number | null;
    @ApiPropertyOptional({ nullable: true }) expectedMax: number | null;
    @ApiProperty() reason: string;
}

export class LabOcrFieldDto {
    @ApiProperty({ format: 'uuid' }) parameterId: string;
    @ApiProperty({ example: 'HGB' }) parameterCode: string;
    @ApiProperty() parameterName: string;
    @ApiProperty({ enum: ['ok', 'needs_review', 'rejected'], description: "rejected: KHÔNG điền (valueNumeric = null) — KTV nhập tay; needs_review: điền nhưng cần đối chiếu ảnh" })
    status: string;
    @ApiPropertyOptional({ nullable: true, description: 'Giá trị đã quy đổi về đơn vị chuẩn của hệ thống' }) valueNumeric: number | null;
    @ApiProperty({ description: 'Đơn vị chuẩn (ResultParameter.unit)' }) unit: string;
    @ApiPropertyOptional({ nullable: true, description: 'Gợi ý khi nghi mất dấu thập phân — KHÔNG tự điền' }) suggestedValue: number | null;
    @ApiProperty({ description: 'Độ tin cậy OCR 0–100' }) confidence: number;
    @ApiProperty({ description: 'Toạ độ (px) trên ẢNH GỐC đã xoay theo EXIF: {x0,y0,x1,y1}' }) bbox: Record<string, number>;
    @ApiProperty({ description: 'Giá trị/đơn vị gốc trên phiếu + hệ số quy đổi' }) source: Record<string, unknown>;
    @ApiPropertyOptional({ nullable: true }) referenceOnSheet: Record<string, unknown> | null;
    @ApiPropertyOptional({ type: LabOcrFieldAlertDto, nullable: true, description: 'Cảnh báo realtime (cùng ngưỡng với detector khi lưu)' }) alert: LabOcrFieldAlertDto | null;
    @ApiProperty({ type: [Object] }) issues: Record<string, unknown>[];
}
