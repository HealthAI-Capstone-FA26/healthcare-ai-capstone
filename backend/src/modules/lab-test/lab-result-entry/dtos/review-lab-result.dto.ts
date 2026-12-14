import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/** Bác sĩ đọc/duyệt kết quả ĐÃ KÝ (vd: ECG, siêu âm). Ghi reviewedByUserId/reviewedAt; `finalize` không còn tác dụng (final do bước ký). */
export class ReviewLabResultDto {
    @ApiPropertyOptional({ description: 'Chỉ chấp nhận khi trùng kết luận KTV đã ký (không ghi đè được kết quả đã ký)', maxLength: 255 })
    @IsOptional()
    @IsString()
    @MaxLength(255)
    overallConclusion?: string;

    @ApiPropertyOptional({ description: "Chốt kết quả cuối ('preliminary'/'corrected' -> 'final')", default: false })
    @IsOptional()
    @IsBoolean()
    finalize?: boolean;
}
