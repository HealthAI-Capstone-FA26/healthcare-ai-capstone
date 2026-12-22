import { Injectable, Logger } from '@nestjs/common';
import { ChestXrayClassification, ChestXrayClassifier } from '../chest-xray-classifier.port';
import { redactMedicalImage } from './image-redact.client';
import { classifyImageType } from './vlm-image-type.client';
import { readVlmConfig } from './vlm.config';

/**
 * Phân loại X-quang ngực / siêu âm tim / không hợp lệ bằng VLM, SAU khi che PII cục bộ.
 * Bất biến an toàn: ảnh gốc KHÔNG BAO GIỜ được gửi đi. Che thất bại ở bất kỳ lý do nào -> không gọi VLM, trả null
 * (service gắn cảnh báo "chưa kiểm tra bằng mô hình" để KTV đối chiếu bằng mắt). Không log nội dung ảnh/phản hồi.
 */
@Injectable()
export class VlmChestXrayClassifier extends ChestXrayClassifier {
    private readonly logger = new Logger(VlmChestXrayClassifier.name);

    override get enabled(): boolean {
        return readVlmConfig().enabled;
    }

    async classify(image: Buffer): Promise<ChestXrayClassification | null> {
        const cfg = readVlmConfig();
        if (!cfg.enabled) return null;
        let redacted;
        try {
            redacted = await redactMedicalImage(image);
        } catch (e) {
            this.logger.warn(`Không che được PII (${(e as Error).message}) -> KHÔNG gửi ảnh sang VLM.`);
            return null;
        }
        try {
            const r = await classifyImageType(cfg, redacted.imageBase64, redacted.mime);
            return {
                isChestXray: r.imageType === 'CHEST_XRAY' && r.view !== 'LATERAL',
                confidence: r.confidence,
                imageType: r.imageType,
                view: r.view,
            };
        } catch (e) {
            this.logger.warn(`Gọi VLM lỗi (${(e as Error).message}) -> bỏ qua bước mô hình.`);
            return null;
        }
    }
}
