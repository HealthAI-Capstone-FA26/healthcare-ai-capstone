import { BadRequestException } from '@nestjs/common';
import { createHash } from 'crypto';
import sharp = require('sharp');

export interface PreparedImage {
    /** Ảnh đã tiền xử lý cho OCR (xám, chuẩn hoá tương phản, kích thước ~2200px chiều ngang). */
    processed: Buffer;
    processedWidth: number;
    processedHeight: number;
    /** Kích thước ảnh gốc SAU khi xoay theo EXIF — toạ độ trả cho FE thuộc hệ này. */
    originalWidth: number;
    originalHeight: number;
    /** processed -> original: nhân toạ độ với scale. */
    scale: number;
    sha256: string;
    /** Phương sai Laplacian (càng thấp càng mờ). */
    sharpness: number;
}

const MIN_SIDE = 600;
const MAX_SIDE = 12000;
const MIN_SHARPNESS = 20;
const TARGET_WIDTH = 2200;

/**
 * Kiểm tra + tiền xử lý ảnh trước OCR. Chặn sớm (trước khi tốn CPU OCR): không giải mã được, quá nhỏ/quá lớn (zip-bomb),
 * quá mờ. Magic bytes được kiểm bởi sharp khi giải mã (không tin MIME client).
 */
export async function prepareLabSheetImage(buffer: Buffer): Promise<PreparedImage> {
    const sha256 = createHash('sha256').update(buffer).digest('hex');

    let rotated: { data: Buffer; info: sharp.OutputInfo };
    try {
        const meta = await sharp(buffer, { limitInputPixels: 80_000_000 }).metadata();
        if (!meta.format || !['jpeg', 'png', 'webp'].includes(meta.format)) {
            throw new BadRequestException('Tệp không phải ảnh JPEG/PNG/WebP hợp lệ.');
        }
        rotated = await sharp(buffer, { limitInputPixels: 80_000_000 }).rotate().toBuffer({ resolveWithObject: true });
    } catch (e) {
        if (e instanceof BadRequestException) throw e;
        throw new BadRequestException('Không giải mã được ảnh (tệp hỏng hoặc quá lớn).');
    }

    const { width: ow, height: oh } = rotated.info;
    if (Math.min(ow, oh) < MIN_SIDE) {
        throw new BadRequestException(`Ảnh quá nhỏ (${ow}×${oh}). Cần cạnh ngắn tối thiểu ${MIN_SIDE}px để đọc được chữ.`);
    }
    if (Math.max(ow, oh) > MAX_SIDE) {
        throw new BadRequestException(`Ảnh quá lớn (${ow}×${oh}).`);
    }

    // Độ nét: phương sai Laplacian trên bản xám thu nhỏ
    const small = await sharp(rotated.data).greyscale().resize({ width: 1000, withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true });
    const lap = await sharp(small.data, { raw: { width: small.info.width, height: small.info.height, channels: 1 } })
        .convolve({ width: 3, height: 3, kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0], scale: 1, offset: 128 })
        .stats();
    const sharpness = lap.channels[0].stdev ** 2;
    if (sharpness < MIN_SHARPNESS) {
        throw new BadRequestException('Ảnh quá mờ để đọc chữ. Giữ chắc tay, lấy nét và chụp lại.');
    }

    const width = ow < 1600 ? TARGET_WIDTH : ow > 3200 ? 3200 : ow;
    const processed = await sharp(rotated.data)
        .greyscale()
        .normalise()
        .resize({ width, kernel: 'lanczos3' })
        .sharpen({ sigma: 1 })
        .png()
        .toBuffer({ resolveWithObject: true });

    return {
        processed: processed.data,
        processedWidth: processed.info.width,
        processedHeight: processed.info.height,
        originalWidth: ow,
        originalHeight: oh,
        scale: ow / processed.info.width,
        sha256,
        sharpness: Math.round(sharpness),
    };
}
