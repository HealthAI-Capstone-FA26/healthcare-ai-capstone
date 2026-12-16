import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class RejectStuckPaymentDto {
  @ApiProperty({
    example: 'Không tìm thấy giao dịch khớp trên sao kê ngân hàng',
    maxLength: 200,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  reason: string;
}
