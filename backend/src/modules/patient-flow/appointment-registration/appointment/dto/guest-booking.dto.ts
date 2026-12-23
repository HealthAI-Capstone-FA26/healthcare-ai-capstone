import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsDateString,
  IsEmail,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import { IsNotFutureDate } from '../../../../../common/validators/is-not-future-date.validator';
import { PatientGender } from '../../patient/dto/create-patient.dto';
import { AppointmentPriority } from './create-appointment.dto';

const VN_PHONE_REGEX = /^(0|\+84)[0-9]{8,10}$/;

// Khách vãng lai đặt lịch trả trước (không OTP).
export class GuestBookingDto {
  @ApiProperty({ example: '0901234567' })
  @IsString()
  @IsNotEmpty()
  @Matches(VN_PHONE_REGEX, { message: 'Số điện thoại không đúng định dạng' })
  @MaxLength(20)
  phoneNumber: string;

  // Bắt buộc: nơi nhận hoá đơn + giấy hẹn sau khi thanh toán.
  @ApiProperty({ example: 'guest@example.com' })
  @IsEmail()
  email: string;

  @ApiProperty({ example: '079090001234', description: 'Số CCCD — dùng cùng họ tên để khớp hồ sơ cũ' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  identityNumber: string;

  @ApiProperty({ example: 'Nguyễn Văn A' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  fullName: string;

  @ApiProperty({ example: '1990-05-20' })
  @IsDateString()
  @IsNotFutureDate({ message: 'Ngày sinh không được ở tương lai' })
  dateOfBirth: string;

  @ApiProperty({ enum: PatientGender, example: PatientGender.MALE })
  @IsEnum(PatientGender)
  gender: PatientGender;

  @ApiPropertyOptional({
    description:
      'Bác sĩ được chọn để đặt lịch (tuỳ chọn); nếu chọn thì slot phải thuộc bác sĩ này. Nếu bỏ trống, hệ thống sẽ tự điều phối bác sĩ khi vào hàng đợi khám.',
    example: '8b7e2f7d-3a2a-4f5f-8f0c-123456789abc',
  })
  @IsOptional()
  @IsUUID()
  doctorId?: string;

  @ApiProperty()
  @IsUUID()
  slotId: string;

  @ApiProperty({ example: 'Đau bụng 2 ngày' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  reasonForVisit: string;

  @ApiPropertyOptional({ enum: AppointmentPriority, default: AppointmentPriority.NORMAL })
  @IsOptional()
  @IsEnum(AppointmentPriority)
  priority?: AppointmentPriority;
}
