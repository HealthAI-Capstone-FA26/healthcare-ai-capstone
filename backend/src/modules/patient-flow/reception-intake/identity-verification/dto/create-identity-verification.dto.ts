import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsNotEmpty, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';

export enum VerificationMethod {
  NATIONAL_ID_CARD = 'national_id_card',
  BIRTH_CERTIFICATE = 'birth_certificate',
}

export enum VerificationStatus {
  VERIFIED = 'verified',
  FAILED = 'failed',
  PENDING = 'pending',
}

export class CreateIdentityVerificationDto {
  @ApiProperty({ enum: VerificationMethod })
  @IsEnum(VerificationMethod)
  verificationMethod: VerificationMethod;

  @ApiProperty({ enum: VerificationStatus })                                                                                                                                                                                                    
  @IsEnum(VerificationStatus)
  verificationStatus: VerificationStatus;

  // Bắt buộc phải giải thích lý do khi verify thất bại (đối chiếu không khớp), để ReceptionStaff
  // sau xem log biết vì sao — validate ở đây thay vì chỉ optional chung chung.
  @ApiPropertyOptional({ maxLength: 255 })
  @ValidateIf((dto: CreateIdentityVerificationDto) => dto.verificationStatus === VerificationStatus.FAILED)
  @IsString()
  @MaxLength(255)
  mismatchNotes?: string;

  @ApiProperty({ example: '079090001234', description: 'Số CCCD/CMND đối chiếu với hồ sơ bệnh nhân khi xác minh (bắt buộc)' })
  @IsNotEmpty({ message: 'Số CCCD/CMND là bắt buộc' })
  @IsString()
  @MaxLength(20)
  identityNumber: string;

  @ApiPropertyOptional({ example: 'HS4010123456789', description: 'Số BHYT đối chiếu với hồ sơ bệnh nhân khi xác minh (không bắt buộc, nếu có phải khớp)' })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  insuranceNumber?: string;
}