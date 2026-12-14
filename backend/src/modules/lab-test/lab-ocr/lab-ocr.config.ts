import { BadRequestException } from '@nestjs/common';
import { memoryStorage } from 'multer';
import { join } from 'path';

/** Cấu hình OCR phiếu xét nghiệm — đọc từ env, có mặc định an toàn. */
export const LAB_OCR_MAX_BYTES = 10 * 1024 * 1024; // 10MB: ảnh chụp điện thoại
export const LAB_OCR_ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp'];

export interface LabOcrConfig {
    langPath: string;
    langs: string[];
    timeoutMs: number;
    maxQueue: number;
}

export function readLabOcrConfig(env: NodeJS.ProcessEnv = process.env): LabOcrConfig {
    return {
        // tessdata (vie + eng) đóng gói sẵn trong repo (assets/tessdata) để chạy offline/air-gapped, không tải từ CDN lúc chạy.
        langPath: env.LAB_OCR_LANG_PATH ?? join(process.cwd(), 'assets', 'tessdata'),
        langs: (env.LAB_OCR_LANGS ?? 'vie+eng').split('+').map((l) => l.trim()).filter(Boolean),
        timeoutMs: Number(env.LAB_OCR_TIMEOUT_MS ?? 60_000),
        maxQueue: Number(env.LAB_OCR_MAX_QUEUE ?? 4),
    };
}

export const labOcrUploadConfig = {
    storage: memoryStorage(),
    limits: { fileSize: LAB_OCR_MAX_BYTES, files: 1 },
    fileFilter: (_req: unknown, file: Express.Multer.File, cb: (err: Error | null, accept: boolean) => void) => {
        if (LAB_OCR_ALLOWED_MIME.includes(file.mimetype)) cb(null, true);
        else cb(new BadRequestException(`Chỉ nhận ảnh phiếu xét nghiệm: ${LAB_OCR_ALLOWED_MIME.join(', ')}`), false);
    },
};

/** Ảnh X-quang xuất từ máy/PACS lớn hơn ảnh chụp phiếu. */
export const XRAY_MAX_BYTES = 20 * 1024 * 1024;
export const xrayUploadConfig = { ...labOcrUploadConfig, limits: { fileSize: XRAY_MAX_BYTES, files: 1 } };
