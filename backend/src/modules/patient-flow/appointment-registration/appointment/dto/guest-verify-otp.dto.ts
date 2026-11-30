import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';

const VN_PHONE_REGEX = /^(0|\+84)[0-9]{8,10}$/;

// Bước 2: nhập OTP và thông tin email (nếu có) để xác nhận yêu cầu đã lưu ở bước 1.
export class GuestVerifyOtpDto {
  @ApiProperty({ example: '0901234567', description: 'Phải trùng SĐT đã dùng ở bước request-otp' })
  @IsString()
  @IsNotEmpty()
  @Matches(VN_PHONE_REGEX, { message: 'Số điện thoại không đúng định dạng' })
  @MaxLength(20)
  phoneNumber: string;

  @ApiProperty({ example: '123456' })
  @IsString()
  @IsNotEmpty()
  @Length(6, 6, { message: 'OTP gồm đúng 6 chữ số' })
  @Matches(/^\d{6}$/, { message: 'OTP gồm đúng 6 chữ số' })
  otp: string;

  @ApiPropertyOptional({ example: 'guest@example.com' })
  @IsOptional()
  @IsEmail()
  email?: string;
}
