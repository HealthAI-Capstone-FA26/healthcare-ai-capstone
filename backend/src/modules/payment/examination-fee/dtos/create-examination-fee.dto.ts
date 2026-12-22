import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  MaxLength,
} from 'class-validator';

export const EXAMINATION_FEE_TYPES = ['standard', 'follow_up'] as const;
export type ExaminationFeeType = (typeof EXAMINATION_FEE_TYPES)[number];

export class CreateExaminationFeeDto {
  @ApiProperty({ example: 'Khám Tim mạch ban đầu' })
  @IsString()
  @MaxLength(100)
  feeName: string;

  @ApiPropertyOptional({
    example: 'standard',
    enum: EXAMINATION_FEE_TYPES,
    description: "'standard' (tại quầy & đặt lịch online) | 'follow_up' (lịch tái khám)",
  })
  @IsOptional()
  @IsIn(EXAMINATION_FEE_TYPES, { message: "Phân loại phí khám chỉ được là 'standard' hoặc 'follow_up'" })
  feeType?: ExaminationFeeType;

  @ApiProperty({ example: 150000 })
  @IsNumber()
  @IsPositive()
  price: number;

  @ApiPropertyOptional({ example: '2026-09-09', description: 'Ngày mức phí bắt đầu có hiệu lực' })
  @IsOptional()
  @IsDateString()
  effectiveFrom?: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
