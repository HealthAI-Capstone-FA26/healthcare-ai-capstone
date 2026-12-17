import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsUUID } from 'class-validator';

export enum AllergyStatus {
  ACTIVE = 'active',
  RESOLVED = 'resolved',
  ENTERED_IN_ERROR = 'entered_in_error',
}

// Chỉ cho sửa status — không có giới hạn ghi đè, chỉ thêm dòng mới hoặc đổi status
// (đúng nguyên tắc module3.md mục 5): allergyText không được sửa qua DTO này.
export class UpdatePatientAllergyStatusDto {
  @ApiProperty({ enum: AllergyStatus })
  @IsEnum(AllergyStatus)
  status: AllergyStatus;

  @ApiPropertyOptional({
    description: 'ID lượt khám hiện tại (dùng để kiểm tra khóa sinh hiệu/trạng thái lượt khám).',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  encounterId?: string;
}
