import { Injectable, Logger } from '@nestjs/common';
import { ChestXrayClassification, ChestXrayClassifier } from '../chest-xray-classifier.port';
import { sanitizeMedicalImage } from './image-sanitize';
import { classifyImageType } from './vlm-image-type.client';
import { readVlmConfig } from './vlm.config';

/**
 * Phân loại X-quang ngực / siêu âm tim / không hợp lệ bằng VLM.
 * Ảnh được cắt mép và xoá metadata ngay trong NestJS trước khi gửi (xem image-sanitize.ts); chữ giữa ảnh KHÔNG bị che.
 * Xử lý ảnh lỗi -> không gọi VLM, trả null. Không log nội dung ảnh/phản hồi.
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
        let prepared;
        try {
            prepared = await sanitizeMedicalImage(image);
        } catch (e) {
            this.logger.warn(`Không xử lý được ảnh (${(e as Error).message}) -> KHÔNG gửi ảnh sang VLM.`);
            return null;
        }
        try {
            const r = await classifyImageType(cfg, prepared.imageBase64, prepared.mime);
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
