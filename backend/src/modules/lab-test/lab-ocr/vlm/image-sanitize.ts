/**
 * Chuẩn bị ảnh X-quang / siêu âm tim trước khi gửi VLM, chạy ngay trong NestJS (không qua sidecar):
 * xoay theo EXIF, cắt dải mép, chuyển xám, thu về <= 1024px, mã hoá JPEG mới (không giữ EXIF/metadata).
 *
 * LƯU Ý: KHÔNG dò và KHÔNG che chữ nằm giữa ảnh. Chỉ dùng khi nguồn ảnh không in thông tin định danh lên vùng ảnh.
 */
import { createHash } from 'crypto';
import sharp = require('sharp');

const MIN_SIDE = 64;
const MAX_PIXELS = 80_000_000; // chặn ảnh "bom giải nén"
const OUT_SIDE = 1024;

export interface SanitizedImage {
    imageBase64: string;
    mime: 'image/jpeg';
}

/** Kiểm tra ảnh gốc trước khi nhận/lưu; kích thước trả về đã tính hướng EXIF. */
export async function inspectMedicalImage(image: Buffer): Promise<{ width: number; height: number; sha256: string; wasColor: boolean }> {
    let data: Buffer, info: sharp.OutputInfo, means: number[];
    try {
        const { format } = await sharp(image, { limitInputPixels: MAX_PIXELS }).metadata();
        if (!format || !['jpeg', 'png', 'webp'].includes(format)) throw new Error('format');
        ({ data, info } = await sharp(image, { limitInputPixels: MAX_PIXELS }).rotate().png().toBuffer({ resolveWithObject: true }));
        means = (await sharp(data).stats()).channels.slice(0, 3).map((c) => c.mean);
    } catch {
        throw new Error('Không đọc được ảnh (chỉ nhận JPEG/PNG/WebP, tệp hỏng hoặc quá lớn).');
    }
    if (Math.min(info.width, info.height) < 400 || Math.max(info.width, info.height) > 12000) {
        throw new Error(`Kích thước ảnh không hợp lệ (${info.width}×${info.height}); cạnh ngắn tối thiểu 400px, cạnh dài tối đa 12000px.`);
    }
    return {
        width: info.width,
        height: info.height,
        sha256: createHash('sha256').update(image).digest('hex'),
        wasColor: means.length === 3 && Math.max(...means) - Math.min(...means) > 2,
    };
}

/** Tỉ lệ cắt mép đọc từ env; giá trị ngoài [0, 0.4] dùng mặc định. 0 = không cắt. */
function fraction(value: string | undefined, fallback: number): number {
    const n = value?.trim() ? Number(value) : NaN;
    return n >= 0 && n <= 0.4 ? n : fallback;
}

/** Ném lỗi nếu ảnh hỏng/quá nhỏ/quá lớn -> caller KHÔNG gửi gì đi. */
export async function sanitizeMedicalImage(image: Buffer): Promise<SanitizedImage> {
    const { data, info } = await sharp(image, { limitInputPixels: MAX_PIXELS }).rotate().png().toBuffer({ resolveWithObject: true });
    if (Math.min(info.width, info.height) < MIN_SIDE) throw new Error('IMAGE_TOO_SMALL');

    const side = Math.round(info.width * fraction(process.env.LAB_IMG_EDGE_SIDE, 0.05));
    const top = Math.round(info.height * fraction(process.env.LAB_IMG_EDGE_TOP, 0.12));
    const bottom = Math.round(info.height * fraction(process.env.LAB_IMG_EDGE_BOTTOM, 0.1));

    const jpeg = await sharp(data)
        .extract({ left: side, top, width: info.width - 2 * side, height: info.height - top - bottom })
        .flatten({ background: '#000000' })
        .greyscale()
        .resize({ width: OUT_SIDE, height: OUT_SIDE, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toBuffer();
    return { imageBase64: jpeg.toString('base64'), mime: 'image/jpeg' };
}
