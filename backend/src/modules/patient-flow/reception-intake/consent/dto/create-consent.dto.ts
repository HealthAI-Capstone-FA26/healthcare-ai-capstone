import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsEnum, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export enum SignatureType {
  E_SIGNATURE_DRAW = 'e_signature_draw',
  OTP_CONFIRMED = 'otp_confirmed',
  CHECKBOX_CLICK = 'checkbox_click',
}

export const CONSENT_DURATION_MONTHS = [3, 6] as const;
export const DEFAULT_CONSENT_DURATION_MONTHS = 6;

export class CreateConsentDto {
  @ApiProperty()
  @IsUUID()
  patientId: string;

  @ApiPropertyOptional({
    description: 'NULL khi ký ngoài ngữ cảnh 1 lượt khám cụ thể (vd: ký trước qua app khi đặt lịch online)',
  })
  @IsOptional()
  @IsUUID()
  encounterId?: string;

  @ApiProperty()
  @IsUUID()
  policyId: string;

  @ApiProperty({ enum: SignatureType })
  @IsEnum(SignatureType)
  signatureType: SignatureType;

  @ApiPropertyOptional({ description: 'Ảnh/dữ liệu chữ ký (URL hoặc base64)' })
  @IsOptional()
  @IsString()
  signatureDataUrl?: string;

  // true nếu ký tại quầy có lễ tân đứng làm chứng (witnessedByUserId sẽ lấy từ CurrentUser);
  // false/omit nếu bệnh nhân tự ký qua app -> witnessedByUserId = null. Không nhận thẳng
  // witnessedByUserId từ client để tránh giả mạo người làm chứng.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  witnessedAtCounter?: boolean;

  @ApiPropertyOptional({ enum: CONSENT_DURATION_MONTHS, default: DEFAULT_CONSENT_DURATION_MONTHS })
  @IsOptional()
  @IsIn(CONSENT_DURATION_MONTHS)
  durationMonths?: (typeof CONSENT_DURATION_MONTHS)[number];
}
