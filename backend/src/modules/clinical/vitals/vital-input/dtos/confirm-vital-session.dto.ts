import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';

export class ConfirmVitalSessionDto {
  @ApiPropertyOptional({
    description: 'ID entry hàng đợi triage cần hoàn tất khi xác nhận sinh hiệu (nếu có).',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  queueEntryId?: string;
}
