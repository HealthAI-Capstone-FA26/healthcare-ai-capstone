import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { SignatureType } from '../../../reception-intake/consent/dto/create-consent.dto';

const VN_PHONE_REGEX = /^(0|\+84)[0-9]{8,10}$/;

/**
 * Body của PATCH /appointments/:id/check-in (lễ tân). `identityNumber` + `phoneNumber` luôn bắt buộc để đối chiếu hồ sơ.
 * Các field consent / lý do khám chỉ dùng cho lịch ONLINE (tái khám đi tiếp luồng walk-in sau khi trả tiền).
 */
export class CheckInAppointmentDto {
  @ApiProperty({ example: '079090001234', description: 'Số CCCD/CMND bệnh nhân xuất trình, đối chiếu với hồ sơ' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  identityNumber: string;

  @ApiProperty({ example: '0901234567', description: 'SĐT bệnh nhân đọc tại quầy, đối chiếu với hồ sơ' })
  @IsString()
  @IsNotEmpty()
  @Matches(VN_PHONE_REGEX, { message: 'Số điện thoại không đúng định dạng' })
  @MaxLength(20)
  phoneNumber: string;

  @ApiPropertyOptional({ example: 'Quầy 2' })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  counterNumber?: string;

  // ===== Chỉ lịch ONLINE =====
  @ApiPropertyOptional({ description: 'Mặc định lấy reasonForVisit của lịch hẹn', maxLength: 255 })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reasonForVisit?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  symptoms?: string;

  @ApiPropertyOptional({ example: '2026-12-10' })
  @IsOptional()
  @IsDateString()
  symptomOnsetDate?: string;

  @ApiPropertyOptional({ minimum: 0, maximum: 10 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10)
  painLevel?: number;

  @ApiPropertyOptional({
    description: 'true = bệnh nhân đồng ý các chính sách bắt buộc (data_processing, treatment_consent) chưa ký trước đó',
  })
  @IsOptional()
  @IsBoolean()
  consentAccepted?: boolean;

  @ApiPropertyOptional({ enum: SignatureType, default: SignatureType.CHECKBOX_CLICK })
  @IsOptional()
  @IsEnum(SignatureType)
  consentSignatureType?: SignatureType;
}
