/**
 * Chuẩn bị ảnh X-quang / siêu âm tim trước khi gửi VLM, chạy ngay trong NestJS (không qua sidecar):
 * xoay theo EXIF, cắt dải mép, chuyển xám, thu về <= 1024px, mã hoá JPEG mới (không giữ EXIF/metadata).
 *
 * LƯU Ý: KHÔNG dò và KHÔNG che chữ nằm giữa ảnh. Chỉ dùng khi nguồn ảnh không in thông tin định danh lên vùng ảnh.
 */
import sharp = require('sharp');

const MIN_SIDE = 64;
const MAX_PIXELS = 60_000_000; // chặn ảnh "bom giải nén"
const OUT_SIDE = 1024;

export interface SanitizedImage {
    imageBase64: string;
    mime: 'image/jpeg';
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
