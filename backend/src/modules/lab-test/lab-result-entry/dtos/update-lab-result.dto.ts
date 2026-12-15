import { ArrayMinSize, IsArray, IsIn, IsOptional, IsString, IsUUID, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { LabResultValueDto } from './lab-result-value.dto';
import { LAB_RESULT_STATUSES, LabResultStatus } from './submit-lab-result.dto';

/**
 * Sửa/bổ sung kết quả đã lưu, hoặc xác nhận kết quả cuối (preliminary -> final). Chỉ field được gửi lên mới đổi.
 * Kết quả CHƯA KÝ được sửa tự do (sửa nội dung sẽ huỷ trạng thái Complete, phải Complete lại). Kết quả ĐÃ KÝ bị khoá.
 */
export class UpdateLabResultDto {
    @ApiPropertyOptional({ description: 'Danh sách chỉ số cần sửa/bổ sung', type: [LabResultValueDto] })
    @IsOptional()
    @IsArray()
    @ArrayMinSize(1)
    @ValidateNested({ each: true })
    @Type(() => LabResultValueDto)
    values?: LabResultValueDto[];

    @ApiPropertyOptional({ description: 'Mô tả chi tiết (báo cáo)' })
    @IsOptional()
    @IsString()
    findings?: string;

    @ApiPropertyOptional({ description: 'Kết luận tổng quát', maxLength: 255 })
    @IsOptional()
    @IsString()
    @MaxLength(255)
    overallConclusion?: string;

    @ApiPropertyOptional({ description: 'ID lần quét OCR làm nguồn của lần sửa này', format: 'uuid' })
    @IsOptional()
    @IsUUID()
    ocrScanId?: string;

    @ApiPropertyOptional({ description: "Trạng thái kết quả (chỉ 'preliminary'/'cancelled' — 'final' do bước ký đặt)", enum: LAB_RESULT_STATUSES })
    @IsOptional()
    @IsIn(LAB_RESULT_STATUSES)
    resultStatus?: LabResultStatus;
}
