import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsEnum, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import { MedicalHistoryType } from './create-patient-medical-history.dto';
import { MedicalHistoryStatus } from './update-patient-medical-history-status.dto';

export class UpdatePatientMedicalHistoryDto {
  @ApiPropertyOptional({ enum: MedicalHistoryType })
  @IsOptional()
  @IsEnum(MedicalHistoryType)
  historyType?: MedicalHistoryType;

  @ApiPropertyOptional({ maxLength: 255 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  conditionName?: string;

  @ApiPropertyOptional({ example: '2020-05-01' })
  @IsOptional()
  @IsDateString()
  onsetDate?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  notes?: string | null;

  @ApiPropertyOptional({ enum: MedicalHistoryStatus })
  @IsOptional()
  @IsEnum(MedicalHistoryStatus)
  status?: MedicalHistoryStatus;

  @ApiPropertyOptional({
    description: 'ID lượt khám hiện tại (dùng để kiểm tra khóa sinh hiệu/trạng thái lượt khám).',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  encounterId?: string;
}
