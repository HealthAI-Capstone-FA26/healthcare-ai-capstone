import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class CancelQueueTicketDto {
  @ApiProperty({ example: 'Bệnh nhân đổi ý, không khám nữa', description: 'Lý do huỷ số (bắt buộc)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  reason: string;
}
