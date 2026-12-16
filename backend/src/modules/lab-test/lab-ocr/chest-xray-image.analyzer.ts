import sharp = require('sharp');

/**
 * Đặc trưng thống kê của ảnh để nhận diện phim X-quang ngực thẳng (PA/AP). THUẦN ẢNH (không OCR, không DB).
 * Đây là kiểm tra HÌNH HỌC/THỐNG KÊ — không phải mô hình chẩn đoán: nó trả lời "ảnh này có CẤU TRÚC của phim ngực thẳng không"
 * (xám, không phải trang tài liệu, đối xứng trái–phải, hai phế trường tối kẹp trung thất sáng), không phân tích bệnh lý.
 */
export interface ChestXrayFeatures {
    width: number;
    height: number;
    aspect: number; // width / height
    /** Tỉ lệ pixel có độ chênh kênh màu lớn (ảnh màu). */
    chromaFraction: number;
    /** Tỉ lệ pixel rất sáng (>235) — trang giấy/tài liệu/slide. */
    whiteFraction: number;
    /** Tỉ lệ pixel rất tối (<25). */
    darkFraction: number;
    mean: number;
    std: number;
    /** Tương quan Pearson giữa nửa trái và nửa phải đã lật (vùng giữa ảnh). */
    symmetry: number;
    /** Trung thất/cột sống (giữa) sáng hơn 2 phế trường hai bên bao nhiêu mức xám (đã chuẩn hoá theo độ lệch chuẩn). Dương = đúng chiều phim ngực. */
    lungContrast: number;
    /** Mức tối của từng phế trường so với trung thất (min của hai bên) / std — hai bên đều phải đủ tối. */
    lungContrastMin: number;
    /** Cân bằng trái/phải của độ sáng 2 phế trường (|L-R|/std) — thấp = cân bằng. */
    lungBalance: number;
    /** Số góc ảnh (trong 4) gần như đen hoàn toàn: CT lát cắt/ảnh chụp màn hình có nền đen 4 góc, phim ngực thường có vai/bụng ở các góc. */
    darkCorners: number;
    /** Tỉ lệ pixel sáng (>45) ở dải mép trái+phải, hàng 25–70%: thành ngực/xương sườn phải chạm mép phim, CT thì mép là nền đen. */
    lateralFill: number;
    /** Hàng 78–95% sáng hơn phế trường (hàng 25–55%) bao nhiêu độ lệch chuẩn: bụng trên dưới hoành sáng hơn phổi. */
    diaphragmStep: number;
}

const N = 256;

export async function extractChestXrayFeatures(buffer: Buffer): Promise<ChestXrayFeatures> {
    const meta = await sharp(buffer, { limitInputPixels: 80_000_000 }).rotate().toBuffer({ resolveWithObject: true });
    const { width, height } = meta.info;

    // ảnh xám NxN (kéo giãn theo percentile để bỏ ảnh hưởng viền trắng/đen & text burned-in)
    const grey = await sharp(meta.data).greyscale().resize(N, N, { fit: 'fill' }).raw().toBuffer();
    const rgb = await sharp(meta.data).removeAlpha().resize(128, 128, { fit: 'fill' }).raw().toBuffer();

    let chroma = 0;
    for (let i = 0; i < rgb.length; i += 3) {
        const mx = Math.max(rgb[i], rgb[i + 1], rgb[i + 2]);
        const mn = Math.min(rgb[i], rgb[i + 1], rgb[i + 2]);
        if (mx - mn > 30) chroma++;
    }
    const chromaFraction = chroma / (rgb.length / 3);

    let sum = 0, sumSq = 0, white = 0, dark = 0;
    for (const v of grey) { sum += v; sumSq += v * v; if (v > 235) white++; if (v < 25) dark++; }
    const total = grey.length;
    const mean = sum / total;
    const std = Math.sqrt(Math.max(sumSq / total - mean * mean, 1e-9));

    const at = (x: number, y: number) => grey[y * N + x];

    // đối xứng trái–phải (vùng giữa: cột 8–92%, hàng 12–88%)
    const x0 = Math.round(N * 0.08), x1 = Math.round(N * 0.92), y0 = Math.round(N * 0.12), y1 = Math.round(N * 0.88);
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < N / 2; x++) {
            const a = at(x, y);
            const b = at(N - 1 - x, y);
            sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++;
        }
    }
    const cov = sab / n - (sa / n) * (sb / n);
    const va = saa / n - (sa / n) ** 2;
    const vb = sbb / n - (sb / n) ** 2;
    const symmetry = va > 1e-6 && vb > 1e-6 ? cov / Math.sqrt(va * vb) : 0;

    // profile cột trên vùng ngực (hàng 25–70%)
    const ry0 = Math.round(N * 0.25), ry1 = Math.round(N * 0.7);
    const col = new Array<number>(N).fill(0);
    for (let x = 0; x < N; x++) {
        let s = 0;
        for (let y = ry0; y < ry1; y++) s += at(x, y);
        col[x] = s / (ry1 - ry0);
    }
    const avg = (a: number, b: number) => {
        let s = 0, c = 0;
        for (let x = Math.round(N * a); x < Math.round(N * b); x++) { s += col[x]; c++; }
        return s / c;
    };
    const central = avg(0.44, 0.56);
    const left = avg(0.16, 0.38);
    const right = avg(0.62, 0.84);
    const lungContrast = (central - (left + right) / 2) / std;
    const lungContrastMin = Math.min(central - left, central - right) / std;
    const lungBalance = Math.abs(left - right) / std;

    // 4 góc (mỗi góc 14%×14%)
    const cs = Math.round(N * 0.14);
    const corner = (cx: number, cy: number) => {
        let dk = 0;
        for (let y = cy; y < cy + cs; y++) for (let x = cx; x < cx + cs; x++) if (at(x, y) < 30) dk++;
        return dk / (cs * cs);
    };
    const darkCorners = [corner(0, 0), corner(N - cs, 0), corner(0, N - cs), corner(N - cs, N - cs)].filter((f) => f > 0.6).length;

    let lat = 0, latN = 0;
    for (let y = ry0; y < ry1; y++) {
        for (let x = 0; x < Math.round(N * 0.07); x++) { if (at(x, y) > 45) lat++; if (at(N - 1 - x, y) > 45) lat++; latN += 2; }
    }
    const lateralFill = lat / latN;

    const rowMean = (a: number, b: number) => {
        let s = 0, c = 0;
        for (let y = Math.round(N * a); y < Math.round(N * b); y++) for (let x = Math.round(N * 0.2); x < Math.round(N * 0.8); x++) { s += at(x, y); c++; }
        return s / c;
    };
    const diaphragmStep = (rowMean(0.78, 0.95) - rowMean(0.25, 0.55)) / std;

    return { darkCorners, lateralFill, diaphragmStep, width, height, aspect: width / height, chromaFraction, whiteFraction: white / total, darkFraction: dark / total, mean, std, symmetry, lungContrast, lungContrastMin, lungBalance };
}

export interface PreparedXrayImage {
    /** Bản xám đã chuẩn hoá cho OCR chữ cháy (chữ trắng trên nền đen được đảo thành chữ đen nền trắng). */
    processed: Buffer;
    processedWidth: number;
    processedHeight: number;
    originalWidth: number;
    originalHeight: number;
    sha256: string;
}

const XRAY_MIN_SIDE = 400;
const XRAY_MAX_SIDE = 12000;

/** Kiểm tra + tiền xử lý ảnh X-quang. Không dùng độ nét Laplacian (phim mịn là bình thường). Ném Error('XRAY_IMAGE_INVALID:<lý do>'). */
export async function prepareXrayImage(buffer: Buffer): Promise<PreparedXrayImage> {
    const { createHash } = await import('crypto');
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    let rotated: { data: Buffer; info: sharp.OutputInfo };
    try {
        const meta = await sharp(buffer, { limitInputPixels: 80_000_000 }).metadata();
        if (!meta.format || !['jpeg', 'png', 'webp'].includes(meta.format)) throw new Error('XRAY_IMAGE_INVALID:Tệp không phải ảnh JPEG/PNG/WebP hợp lệ.');
        rotated = await sharp(buffer, { limitInputPixels: 80_000_000 }).rotate().toBuffer({ resolveWithObject: true });
    } catch (e) {
        if ((e as Error).message.startsWith('XRAY_IMAGE_INVALID')) throw e;
        throw new Error('XRAY_IMAGE_INVALID:Không giải mã được ảnh (tệp hỏng hoặc quá lớn).');
    }
    const { width: ow, height: oh } = rotated.info;
    if (Math.min(ow, oh) < XRAY_MIN_SIDE) throw new Error(`XRAY_IMAGE_INVALID:Ảnh quá nhỏ (${ow}×${oh}); cần cạnh ngắn tối thiểu ${XRAY_MIN_SIDE}px.`);
    if (Math.max(ow, oh) > XRAY_MAX_SIDE) throw new Error(`XRAY_IMAGE_INVALID:Ảnh quá lớn (${ow}×${oh}).`);

    const grey = sharp(rotated.data).greyscale().normalise().resize({ width: 2000, withoutEnlargement: false, kernel: 'lanczos3' });
    const stats = await sharp(rotated.data).greyscale().stats();
    const dark = stats.channels[0].mean < 120;
    const out = await (dark ? grey.negate() : grey).png().toBuffer({ resolveWithObject: true });
    return { processed: out.data, processedWidth: out.info.width, processedHeight: out.info.height, originalWidth: ow, originalHeight: oh, sha256 };
}
