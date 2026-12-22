import { ApiProperty } from '@nestjs/swagger';
import type { MedicalImageType } from '../chest-xray-classifier.port';

export class ImageClassificationDto {
    @ApiProperty({ enum: ['CHEST_XRAY', 'ECHOCARDIOGRAM', 'INVALID'] })
    category: MedicalImageType;

    @ApiProperty({ minimum: 0, maximum: 1, description: 'Độ tin cậy mô hình tự báo cáo cho category trả về' })
    confidence: number;
}
