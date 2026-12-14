import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/** Ký chốt kết quả: KTV nhập lại mật khẩu tài khoản (so khớp bcrypt hash) — cùng cơ chế ký đơn thuốc. */
export class SignLabResultDto {
    @ApiProperty({ description: 'Mật khẩu tài khoản KTV để xác nhận ký kết quả' })
    @IsString()
    @IsNotEmpty({ message: 'Vui lòng nhập mật khẩu để xác nhận ký kết quả' })
    @MaxLength(128)
    password: string;
}
