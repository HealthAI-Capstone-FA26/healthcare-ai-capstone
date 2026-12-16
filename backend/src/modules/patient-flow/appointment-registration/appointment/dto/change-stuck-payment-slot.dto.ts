import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

export class ChangeStuckPaymentSlotDto {
  @ApiProperty({ description: 'ID của slot mới còn chỗ để chuyển lịch bị kẹt thanh toán sang' })
  @IsUUID()
  newSlotId: string;
}
