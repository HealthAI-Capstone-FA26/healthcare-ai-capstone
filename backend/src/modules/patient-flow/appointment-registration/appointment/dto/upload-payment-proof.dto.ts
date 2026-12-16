import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class UploadPaymentProofDto {
  @ApiProperty({ description: 'accessToken ký HMAC nhận được khi đặt lịch online' })
  @IsString()
  @IsNotEmpty()
  token: string;

  @ApiPropertyOptional({
    example: 'Đã chuyển khoản qua VietQR nhưng màn hình báo lỗi kết nối',
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
