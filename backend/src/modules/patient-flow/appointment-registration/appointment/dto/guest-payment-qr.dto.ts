import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

export class GuestPaymentQrDto {
  @ApiProperty({ description: 'accessToken trả về lúc đặt lịch' })
  @IsString()
  @IsNotEmpty()
  token: string;
}
