import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

export class LinkUserDto {
  @ApiProperty({ example: '079090001234', description: 'Số CCCD/CMND của hồ sơ bệnh nhân' })
  @IsString()
  @IsNotEmpty({ message: 'Vui lòng nhập số CCCD/CMND để xác thực liên kết hồ sơ' })
  identityNumber: string;

  @ApiProperty({ example: '0901234567', description: 'Số điện thoại của hồ sơ bệnh nhân' })
  @IsString()
  @IsNotEmpty({ message: 'Vui lòng nhập số điện thoại để xác thực liên kết hồ sơ' })
  phoneNumber: string;
}
