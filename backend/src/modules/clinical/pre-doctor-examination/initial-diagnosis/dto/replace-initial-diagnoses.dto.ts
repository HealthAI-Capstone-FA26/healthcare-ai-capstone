import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
    ArrayMaxSize,
    IsArray,
    IsDefined,
    IsNotEmpty,
    IsObject,
    IsOptional,
    IsString,
    MaxLength,
    ValidateNested,
} from 'class-validator';

export class DiagnosisInputDto {
    @ApiProperty({ example: 'I20.9' })
    @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
    @IsNotEmpty({ message: 'icd10Code không được để trống' })
    @IsString()
    @MaxLength(10)
    icd10Code: string;

    @ApiPropertyOptional({ maxLength: 255 })
    @IsOptional()
    @IsString()
    @MaxLength(255)
    diagnosisName?: string;

    @ApiPropertyOptional({ maxLength: 255 })
    @IsOptional()
    @IsString()
    @MaxLength(255)
    notes?: string;
}

/** Toàn bộ ICD của chẩn đoán ban đầu: 1 ICD chính + các ICD phụ (secondary). */
export class ReplaceInitialDiagnosesDto {
    @ApiProperty({ type: DiagnosisInputDto, description: 'ICD chính (isPrimary = true)' })
    @IsDefined()
    @IsObject()
    @ValidateNested()
    @Type(() => DiagnosisInputDto)
    primary: DiagnosisInputDto;

    @ApiPropertyOptional({ type: [DiagnosisInputDto], description: 'ICD phụ (isPrimary = false)' })
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(20)
    @ValidateNested({ each: true })
    @Type(() => DiagnosisInputDto)
    secondary?: DiagnosisInputDto[];
}
