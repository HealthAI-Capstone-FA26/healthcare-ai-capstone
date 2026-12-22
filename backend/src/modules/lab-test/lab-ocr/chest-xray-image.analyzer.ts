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

const BASE = 640; // cạnh dài của ảnh làm việc khi thử các góc xoay

interface WorkImage {
    grey: Buffer; // ảnh xám, giữ tỉ lệ, cạnh dài = BASE
    rgb: Buffer; // ảnh màu cùng kích thước (để đo mức "ảnh màu")
    width: number;
    height: number;
    origWidth: number;
    origHeight: number;
}

async function loadWorkImage(buffer: Buffer): Promise<WorkImage> {
    const meta = await sharp(buffer, { limitInputPixels: 80_000_000 }).rotate().toBuffer({ resolveWithObject: true });
    const base = sharp(meta.data).removeAlpha();
    // ảnh màu -> xám 1 kênh (sharp .greyscale() vẫn xuất 3 kênh nếu không ép b-w)
    const grey = await base.clone().greyscale().resize({ width: BASE, height: BASE, fit: 'inside' }).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
    const rgb = await base.clone().resize({ width: BASE, height: BASE, fit: 'inside' }).raw().toBuffer();
    return { grey: grey.data, rgb, width: grey.info.width, height: grey.info.height, origWidth: meta.info.width, origHeight: meta.info.height };
}

interface RawGrey { data: Buffer; width: number; height: number }

/** Xoay ảnh xám theo chiều kim đồng hồ. Bội số 90°: xoay chính xác (đổi kích thước). Góc nhỏ: xoay + cắt về đúng kích thước cũ, góc trống tô bằng
 *  giá trị trung vị 4 góc để không tạo cạnh giả làm sai lệch đặc trưng. */
async function rotateRaw(img: RawGrey, deg: number): Promise<RawGrey> {
    const d = ((deg % 360) + 360) % 360;
    if (d === 0) return img;
    const src = sharp(img.data, { raw: { width: img.width, height: img.height, channels: 1 } });
    if (d % 90 === 0) {
        const out = await src.rotate(d).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
        return { data: out.data, width: out.info.width, height: out.info.height };
    }
    const edge = [img.data[0], img.data[img.width - 1], img.data[(img.height - 1) * img.width], img.data[img.height * img.width - 1]].sort((a, b) => a - b);
    const bg = Math.round((edge[1] + edge[2]) / 2);
    const rotated = await src.rotate(d, { background: { r: bg, g: bg, b: bg } }).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
    const rw = rotated.info.width, rh = rotated.info.height;
    const left = Math.max(0, Math.round((rw - img.width) / 2)), top = Math.max(0, Math.round((rh - img.height) / 2));
    const out = await sharp(rotated.data, { raw: { width: rw, height: rh, channels: 1 } })
        .extract({ left, top, width: Math.min(img.width, rw - left), height: Math.min(img.height, rh - top) }).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
    return { data: out.data, width: out.info.width, height: out.info.height };
}

/** Đặc trưng trên 1 ảnh xám (kích thước bất kỳ). */
async function featuresFromGrey(g: RawGrey, chromaFraction: number, orig: { w: number; h: number }): Promise<ChestXrayFeatures> {
    const grey = await sharp(g.data, { raw: { width: g.width, height: g.height, channels: 1 } }).resize(N, N, { fit: 'fill' }).toColourspace('b-w').raw().toBuffer();
    return computeFeatures(grey, chromaFraction, orig.w, orig.h);
}

function computeFeatures(grey: Buffer, chromaFraction: number, width: number, height: number): ChestXrayFeatures {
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
    // bỏ pixel gần đen tuyệt đối (viền collimation, góc trống sau khi xoay): chúng không phải mô phổi và làm lệch profile
    for (let x = 0; x < N; x++) {
        let s = 0, c = 0;
        for (let y = ry0; y < ry1; y++) { const v = at(x, y); if (v > 6) { s += v; c++; } }
        col[x] = c >= (ry1 - ry0) * 0.3 ? s / c : 0;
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

function chromaOf(rgb: Buffer): number {
    let chroma = 0;
    const px = rgb.length / 3;
    for (let i = 0; i < rgb.length; i += 3) {
        if (Math.max(rgb[i], rgb[i + 1], rgb[i + 2]) - Math.min(rgb[i], rgb[i + 1], rgb[i + 2]) > 30) chroma++;
    }
    return chroma / px;
}

/**
 * Ngưỡng "có cấu trúc phim ngực thẳng": dùng chung cho chọn góc xoay và cho validator.
 * mean>=40 && darkFraction<=0.65 loại phần lớn phim bộ phận khác (tay/cổ tay: nền đen chiếm đa số).
 */
export function chestStructureOk(f: ChestXrayFeatures, rotated = false): boolean {
    // Khi phải XOAY ảnh mới đạt, ta đã thử nhiều góc nên dễ "trúng" ngẫu nhiên (tay, phim nghiêng...) -> đòi ngưỡng chặt hơn và phần bụng/hoành phải ở dưới.
    const sym = rotated ? 0.3 : 0.25;
    const lcm = rotated ? 0.3 : 0.25;
    return (
        f.symmetry >= sym && f.lungContrastMin >= lcm && f.lungBalance <= 1.3 && f.aspect >= 0.6 && f.aspect <= 1.6 &&
        f.std >= 12 && f.mean >= 40 && f.mean <= 215 && f.darkFraction <= 0.65 && (!rotated || f.diaphragmStep >= -0.1)
    );
}

/** Điểm "giống phim ngực thẳng đúng chiều" dùng để chọn góc xoay (không phải ngưỡng chấp nhận). */
export function orientationScore(f: ChestXrayFeatures): number {
    const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
    return clamp(f.symmetry, -1, 1) + 0.5 * clamp(f.lungContrastMin, -1, 2) + 0.3 * clamp(f.diaphragmStep, -1, 1) - 0.3 * Math.max(0, f.lungBalance - 1);
}

export interface OrientationResult {
    features: ChestXrayFeatures;
    /** Xoay CÙNG chiều kim đồng hồ bao nhiêu độ để ảnh đứng thẳng (-180..180]. 0 = giữ nguyên. */
    rotationDeg: number;
    score: number;
    scoreAtZero: number;
    /** Ảnh gốc là ảnh màu (đã chuyển xám để phân tích/OCR). */
    wasColor: boolean;
    candidatesTried: number;
}

const QUARTERS = [0, 90, 180, 270];
const COARSE_TILTS = [0, -25, -12, 12, 25];
const REFINE_TILTS = [-6, -3, 3, 6];
/** Chỉ xoay khi tốt hơn góc 0 đủ rõ — tránh xoay nhầm ảnh đã đứng thẳng. */
const MIN_GAIN_TO_ROTATE = 0.2;

const norm180 = (d: number) => {
    const x = ((d % 360) + 360) % 360;
    return x > 180 ? x - 360 : x;
};

/**
 * Thử nhiều góc xoay (4 hướng × các độ nghiêng, rồi tinh chỉnh ±3/±6°) trên bản thu nhỏ và chọn góc làm ảnh giống phim ngực thẳng đứng nhất.
 * Ảnh gốc KHÔNG bị thay đổi — chỉ trả `rotationDeg` để dùng khi OCR/hiển thị. Ảnh màu được chuyển xám ngay từ đầu.
 */
export async function findBestOrientation(buffer: Buffer): Promise<OrientationResult> {
    const w = await loadWorkImage(buffer);
    const wasColorFraction = chromaOf(w.rgb);
    const base: RawGrey = { data: w.grey, width: w.width, height: w.height };
    const evalAt = async (q: number, tilt: number) => {
        const quarter = await rotateRaw(base, q);
        const rotated = tilt === 0 ? quarter : await rotateRaw(quarter, tilt);
        const f = await featuresFromGrey(rotated, wasColorFraction, { w: w.origWidth, h: w.origHeight });
        return { f, score: orientationScore(f), deg: norm180(q + tilt) };
    };
    type Cand = Awaited<ReturnType<typeof evalAt>>;
    // ưu tiên ứng viên ĐẠT cấu trúc ngực; trong cùng nhóm chọn điểm cao hơn
    const better = (a: Cand, b: Cand) => {
        const pa = chestStructureOk(a.f, Math.abs(a.deg) >= 3), pb = chestStructureOk(b.f, Math.abs(b.deg) >= 3);
        return pa !== pb ? pa : a.score > b.score;
    };
    let best = await evalAt(0, 0);
    const zero = best;
    let tried = 1;
    for (const q of QUARTERS) {
        for (const t of COARSE_TILTS) {
            if (q === 0 && t === 0) continue;
            const c = await evalAt(q, t);
            tried++;
            if (better(c, best)) best = c;
        }
    }
    // tinh chỉnh quanh ứng viên tốt nhất
    const bestQ = Math.round(best.deg / 90) * 90;
    const bestTilt = best.deg - bestQ;
    for (const dt of REFINE_TILTS) {
        const c = await evalAt(bestQ, bestTilt + dt);
        tried++;
        if (better(c, best)) best = c;
    }
    // chỉ xoay khi tốt hơn góc 0 đủ rõ (hoặc góc 0 không đạt mà góc mới đạt)
    const zeroOk = chestStructureOk(zero.f);
    const bestOk = chestStructureOk(best.f, Math.abs(best.deg) >= 3);
    if (zeroOk ? best.score < zero.score + MIN_GAIN_TO_ROTATE : !bestOk) best = zero;
    return { features: best.f, rotationDeg: best.deg, score: best.score, scoreAtZero: zero.score, wasColor: wasColorFraction > 0.5, candidatesTried: tried };
}

/** Đặc trưng tại một góc xoay cụ thể (dùng sau khi OCR đổi quyết định 0°/180°). */
export async function extractChestXrayFeatures(buffer: Buffer, rotationDeg = 0): Promise<ChestXrayFeatures> {
    const w = await loadWorkImage(buffer);
    const base: RawGrey = { data: w.grey, width: w.width, height: w.height };
    const q = Math.round(rotationDeg / 90) * 90;
    const quarter = await rotateRaw(base, q);
    const rotated = rotationDeg - q === 0 ? quarter : await rotateRaw(quarter, rotationDeg - q);
    return featuresFromGrey(rotated, chromaOf(w.rgb), { w: w.origWidth, h: w.origHeight });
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
export async function prepareXrayImage(buffer: Buffer, rotationDeg = 0): Promise<PreparedXrayImage> {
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

    // ảnh màu -> xám (tăng độ nhận diện OCR); xoay theo góc đã tìm được (nền trống tô trung tính, mở rộng khung để không cắt chữ)
    const stats = await sharp(rotated.data).greyscale().stats();
    const dark = stats.channels[0].mean < 120;
    const bg = dark ? 0 : 255;
    let pipeline = sharp(rotated.data).removeAlpha().greyscale();
    if (rotationDeg % 360 !== 0) pipeline = sharp(await pipeline.png().toBuffer()).rotate(rotationDeg, { background: { r: bg, g: bg, b: bg } });
    const grey = pipeline.normalise().resize({ width: 2000, withoutEnlargement: false, kernel: 'lanczos3' });
    const out = await (dark ? grey.negate() : grey).png().toBuffer({ resolveWithObject: true });
    return { processed: out.data, processedWidth: out.info.width, processedHeight: out.info.height, originalWidth: ow, originalHeight: oh, sha256 };
}
