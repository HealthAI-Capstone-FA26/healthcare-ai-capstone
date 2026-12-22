import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsDateString, IsOptional, IsString, Matches } from 'class-validator';

/**
 * Dùng cho: PATCH /queue-tickets/extra-slots/lock
 * Admin khoá hoặc mở khoá extra slot đã cấp cho 1 khung giờ cụ thể (khi truyền startTime)
 * hoặc toàn bộ các khung đã cấp trong ngày (khi bỏ trống startTime).
 */
export class LockExtraSlotDto {
  @ApiProperty({ example: '2026-12-17', description: 'Ngày cần khoá/mở (YYYY-MM-DD)' })
  @IsDateString()
  date: string;

  @ApiPropertyOptional({
    example: '07:30',
    description: 'Giờ bắt đầu khung giờ (HH:mm). Nếu bỏ trống sẽ khoá/mở toàn bộ khung đã cấp trong ngày',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{2}:\d{2}$/, { message: 'startTime phải có định dạng HH:mm (vd: 07:30)' })
  startTime?: string;

  @ApiProperty({ example: true, description: 'true = khoá (không cấp thêm vé extra), false = mở lại' })
  @IsBoolean({ message: 'isLocked phải là boolean' })
  isLocked: boolean;
}
