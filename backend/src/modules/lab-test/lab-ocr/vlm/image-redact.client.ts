/** Gọi sidecar /redact-image: che PII nhiều lớp. CHỈ ảnh đã che mới được phép rời máy chủ. */
import { Logger } from '@nestjs/common';

const logger = new Logger('ImageRedactClient');
const DEFAULT_TIMEOUT_MS = 120_000;

export interface RedactedImage {
    imageBase64: string;
    mime: 'image/jpeg';
    stats: Record<string, number>;
}

/** Không che được an toàn (sidecar lỗi/từ chối/còn chữ đọc được) -> caller KHÔNG gửi ảnh ra ngoài. */
export class ImageRedactionError extends Error {
    constructor(readonly reason: 'PII_REDACTION_FAILED' | 'IMAGE_INVALID' | 'UNAVAILABLE', detail?: string) {
        super(`${reason}${detail ? `: ${detail}` : ''}`);
    }
}

export async function redactMedicalImage(image: Buffer): Promise<RedactedImage> {
    const url = process.env.LAB_OCR_SIDECAR_URL ?? 'http://127.0.0.1:8100';
    const token = process.env.LAB_OCR_SIDECAR_TOKEN;
    const timeoutMs = Number(process.env.LAB_OCR_SIDECAR_TIMEOUT_MS) > 0 ? Number(process.env.LAB_OCR_SIDECAR_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
    const body = new FormData();
    body.append('file', new Blob([new Uint8Array(image)]), 'image');
    let res: Response;
    try {
        res = await fetch(`${url}/redact-image`, {
            method: 'POST', body, signal: AbortSignal.timeout(timeoutMs),
            headers: token ? { 'x-internal-token': token } : {},
        });
    } catch (e) {
        throw new ImageRedactionError('UNAVAILABLE', (e as Error).name);
    }
    if (res.status === 422) throw new ImageRedactionError('PII_REDACTION_FAILED');
    if (res.status === 400) throw new ImageRedactionError('IMAGE_INVALID');
    if (!res.ok) throw new ImageRedactionError('UNAVAILABLE', `status ${res.status}`);
    const json = (await res.json()) as Partial<RedactedImage>;
    if (!json.imageBase64 || json.mime !== 'image/jpeg') throw new ImageRedactionError('UNAVAILABLE', 'phản hồi không hợp lệ');
    logger.log(`Đã che PII: ${JSON.stringify(json.stats ?? {})}`); // chỉ số đếm, không có nội dung
    return json as RedactedImage;
}
