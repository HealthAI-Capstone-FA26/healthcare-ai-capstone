import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { SignatureType } from '../../../reception-intake/consent/dto/create-consent.dto';

const VN_PHONE_REGEX = /^(0|\+84)[0-9]{8,10}$/;

/**
 * Chi tiết đồng ý từng chính sách khi check-in online (đồng bộ các field với POST /consents ở reception-intake).
 */
export class CheckInConsentItemDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'UUID của ConsentPolicy (lấy từ GET /consent-policies); truyền policyId hoặc policyType',
  })
  @IsOptional()
  @IsUUID()
  policyId?: string;

  @ApiPropertyOptional({
    example: 'data_processing',
    description:
      'Loại policy: data_processing | treatment_consent | sensitive_data_processing | electronic_medical_record | ai_assisted_analysis | ai_model_training',
  })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  policyType?: string;

  @ApiPropertyOptional({
    default: true,
    description: 'true = đồng ý ký policy này; false = từ chối (nếu là policy bắt buộc sẽ báo lỗi 400)',
  })
  @IsOptional()
  @IsBoolean()
  accepted?: boolean;

  @ApiPropertyOptional({ enum: SignatureType, default: SignatureType.CHECKBOX_CLICK })
  @IsOptional()
  @IsEnum(SignatureType)
  signatureType?: SignatureType;

  @ApiPropertyOptional({ description: 'Ảnh/dữ liệu chữ ký điện tử (URL hoặc base64)' })
  @IsOptional()
  @IsString()
  signatureDataUrl?: string;

  @ApiPropertyOptional({ default: true, description: 'Xác nhận ký tại quầy có lễ tân làm chứng' })
  @IsOptional()
  @IsBoolean()
  witnessedAtCounter?: boolean;
}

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
    description:
      'true = đồng ý nhanh tất cả chính sách bắt buộc (data_processing, treatment_consent) nếu chưa ký; hoặc truyền chi tiết từng policy ở field consents bên dưới',
  })
  @IsOptional()
  @IsBoolean()
  consentAccepted?: boolean;

  @ApiPropertyOptional({ enum: SignatureType, default: SignatureType.CHECKBOX_CLICK })
  @IsOptional()
  @IsEnum(SignatureType)
  consentSignatureType?: SignatureType;

  @ApiPropertyOptional({ description: 'Ảnh/dữ liệu chữ ký điện tử dùng chung khi gửi consentAccepted = true (URL hoặc base64)' })
  @IsOptional()
  @IsString()
  consentSignatureDataUrl?: string;

  @ApiPropertyOptional({
    type: [CheckInConsentItemDto],
    description:
      'Danh sách nhiều consent policy (giống reception intake: data_processing, treatment_consent, sensitive_data_processing, electronic_medical_record, ai_assisted_analysis, ai_model_training)',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CheckInConsentItemDto)
  consents?: CheckInConsentItemDto[];
}
