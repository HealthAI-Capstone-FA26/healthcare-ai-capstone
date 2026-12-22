import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Min } from 'class-validator';

export const ECG_RECORDING_TYPES = ['resting_12_lead', 'continuous_monitoring', 'holter', 'rhythm_strip'] as const;
export const ECG_SIGNAL_FORMATS = ['wfdb', 'edf', 'csv', 'json', 'npy', 'dicom_ecg', 'scp_ecg'] as const;

/**
 * Tải lên 1 bản ghi ECG hoàn chỉnh (recordingMode = file_upload) cho nhiệm vụ ECG đang 'in_progress'.
 * Gửi multipart/form-data: chỉ field `file`; các metadata ECG được backend cố định.
 */
export class CreateEcgRecordingDto {
    @ApiPropertyOptional({ description: 'Thời lượng bản ghi (ms)' })
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    durationMs?: number;
}
