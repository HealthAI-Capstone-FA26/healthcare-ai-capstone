import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional } from 'class-validator';
import { EXAMINATION_FEE_TYPES, type ExaminationFeeType } from './create-examination-fee.dto';

export class FindExaminationFeesQueryDto {
  @ApiPropertyOptional({
    example: 'standard',
    enum: EXAMINATION_FEE_TYPES,
    description: "'standard' | 'follow_up'",
  })
  @IsOptional()
  @IsIn(EXAMINATION_FEE_TYPES, { message: "Phân loại phí khám chỉ được là 'standard' hoặc 'follow_up'" })
  feeType?: ExaminationFeeType;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  isActive?: boolean;
}
