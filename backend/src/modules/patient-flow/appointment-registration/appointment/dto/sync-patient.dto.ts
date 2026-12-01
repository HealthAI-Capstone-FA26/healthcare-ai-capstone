import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, IsUUID, Matches, MaxLength } from 'class-validator';

const VN_PHONE_REGEX = /^(0|\+84)[0-9]{8,10}$/;

// POST /appointments/sync-patient — chỉ áp dụng cho appointment có suggestedPatientId.
// Lễ tân đối chiếu họ tên và số điện thoại với patient được gợi ý.
export class SyncPatientDto {
  @ApiProperty()
  @IsUUID()
  appointmentId: string;

  @ApiProperty({ example: 'Nguyễn Văn A', description: 'Họ tên cần đối chiếu với hồ sơ được gợi ý' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  fullName: string;

  @ApiProperty({ example: '0901234567', description: 'Số điện thoại cần đối chiếu với hồ sơ được gợi ý' })
  @IsString()
  @IsNotEmpty()
  @Matches(VN_PHONE_REGEX, { message: 'Số điện thoại không đúng định dạng' })
  @MaxLength(20)
  phoneNumber: string;

  @ApiProperty({ example: '079090001234', description: 'Số CCCD/CMND cần đối chiếu với hồ sơ được gợi ý' })
  @IsString()
  @IsNotEmpty({ message: 'Vui lòng nhập số CCCD/CMND để đối chiếu' })
  @MaxLength(20)
  identityNumber: string;
}
