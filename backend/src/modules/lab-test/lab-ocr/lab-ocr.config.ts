import { BadRequestException } from '@nestjs/common';
import { memoryStorage } from 'multer';

/** Cấu hình OCR phiếu xét nghiệm — đọc từ env, có mặc định an toàn. */
export const LAB_OCR_MAX_BYTES = 10 * 1024 * 1024; // 10MB: ảnh chụp điện thoại
export const LAB_OCR_ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp'];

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
