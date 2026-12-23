import { ApiProperty } from '@nestjs/swagger';
import { IsDateString, IsInt, IsString, Matches, Min } from 'class-validator';

/**
 * Dùng cho: POST /queue-tickets/extra-slots/allocate
 * Admin phân bổ số chỗ extra walk-in cho 1 khung giờ cụ thể trong ngày, nằm trong tổng k (extraSlotCapacity).
 */
export class AllocateExtraSlotDto {
  @ApiProperty({ example: '2026-12-17', description: 'Ngày cần phân bổ (YYYY-MM-DD)' })
  @IsDateString()
  date: string;

  @ApiProperty({
    example: '07:30',
    description: 'Giờ bắt đầu khung giờ (HH:mm), thuộc 6 khung hợp lệ trong ngày: 07:30, 09:30, 11:30, 13:30, 15:30, 17:30',
  })
  @IsString()
  @Matches(/^\d{2}:\d{2}$/, { message: 'startTime phải có định dạng HH:mm (vd: 07:30)' })
  startTime: string;

  @ApiProperty({
    example: 2,
    minimum: 0,
    description: 'Số chỗ extra cấp cho khung giờ này (tổng tất cả khung trong ngày không được vượt extraSlotCapacity)',
  })
  @IsInt({ message: 'allocatedCount phải là số nguyên' })
  @Min(0, { message: 'allocatedCount phải >= 0' })
  allocatedCount: number;
}
