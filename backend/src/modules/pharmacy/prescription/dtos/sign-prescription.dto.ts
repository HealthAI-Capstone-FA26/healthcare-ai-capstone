import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

export class SignPrescriptionDto {
    @ApiProperty({ description: 'Mật khẩu tài khoản bác sĩ để xác nhận ký đơn thuốc' })
    @IsString()
    @IsNotEmpty({ message: 'Vui lòng nhập mật khẩu để xác nhận ký đơn thuốc' })
    password: string;
}
