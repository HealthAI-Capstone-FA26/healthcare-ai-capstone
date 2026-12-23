import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsObject, IsOptional } from 'class-validator';

export class SaveIntakeDraftDto {
  @ApiPropertyOptional({
    description:
      'Nháp dữ liệu tiếp đón tại quầy (chiefComplaint, identityVerification, consents); truyền null để xóa sau khi đã áp dụng lên Encounter',
    nullable: true,
    type: Object,
  })
  @IsOptional()
  @IsObject()
  intakeData?: Record<string, unknown> | null;
}
