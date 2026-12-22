import { extractChestXrayFeatures, findBestOrientation, OrientationResult, prepareXrayImage, PreparedXrayImage } from './chest-xray-image.analyzer';
import { validateChestXray, XrayContext, XrayValidation } from './chest-xray.validator';
import { OcrDocument } from './lab-ocr.types';

/** Cổng OCR tối thiểu — LabOcrEngine (service) và engine giả (test) đều thoả. */
export interface XrayOcr {
    recognize(image: Buffer, opts?: { psm?: 3 | 4 | 6 | 11 }): Promise<OcrDocument>;
}

export interface XrayPipelineResult {
    verdict: XrayValidation;
    orientation: OrientationResult;
    prep: PreparedXrayImage;
    doc: OcrDocument;
    /** Góc xoay cuối cùng (cùng chiều kim đồng hồ) để ảnh đứng thẳng; ảnh gốc không bị đổi. */
    rotationDeg: number;
}

const norm180 = (d: number) => {
    const x = ((d % 360) + 360) % 360;
    return x > 180 ? x - 360 : x;
};

/** Số từ OCR có độ tin cậy cao — dùng so sánh các hướng đọc. */
export function confidentWordCount(doc: OcrDocument): number {
    return doc.lines.flatMap((l) => l.words).filter((w) => w.confidence >= 75 && /[A-Za-z]{2,}/.test(w.text)).length;
}

/**
 * Toàn bộ chuỗi xác thực ảnh X-quang ngực (dùng chung cho LabXrayScanService và test):
 *   ảnh màu -> xám · thử nhiều góc xoay (4 hướng × độ nghiêng) · OCR chữ cháy ở hướng tìm được (nếu chưa phân định được 0°/180° và chưa đọc được chữ,
 *   thử thêm hướng ngược) · validator.
 * `isDuplicate(sha256)` do bên gọi cung cấp (cần DB). Ném Error('XRAY_IMAGE_INVALID:…') nếu ảnh hỏng/quá nhỏ/quá lớn.
 */
export async function runChestXrayPipeline(
    buffer: Buffer,
    ocr: XrayOcr,
    ctx: Omit<XrayContext, 'imageUsedByOtherTask' | 'rotationDeg' | 'wasColor'>,
    isDuplicate: (sha256: string) => Promise<boolean> = async () => false,
): Promise<XrayPipelineResult> {
    const orientation = await findBestOrientation(buffer);
    let rotationDeg = orientation.rotationDeg;
    let prep = await prepareXrayImage(buffer, rotationDeg);
    // Không thể "cứu" bằng chữ (validator chỉ cho phép khi đối xứng ≥0.2 và tương phản phổi ≥0.1) hoặc là trang giấy: bỏ qua OCR — tiết kiệm CPU
    // (OCR trên ảnh nhiễu/ảnh tự nhiên mất 30s+) và tránh bị dùng để làm nghẽn hàng đợi OCR.
    const f0 = orientation.features;
    const hopeless = f0.symmetry < 0.2 || f0.lungContrastMin < 0.1 || f0.whiteFraction > 0.4;
    let doc: OcrDocument = hopeless
        ? { text: '', lines: [], avgConfidence: 0, width: prep.processedWidth, height: prep.processedHeight }
        : await ocr.recognize(prep.processed, { psm: 11 });

    // 0° và 180° có cùng độ đối xứng; nếu cấu trúc chưa phân định được chiều (bụng/hoành) và OCR chưa đọc được chữ, thử lật 180°.
    if (!hopeless && Math.abs(orientation.features.diaphragmStep) < 0.4 && confidentWordCount(doc) < 3) {
        const flipped = norm180(rotationDeg + 180);
        const prep2 = await prepareXrayImage(buffer, flipped);
        const doc2 = await ocr.recognize(prep2.processed, { psm: 11 });
        if (confidentWordCount(doc2) > confidentWordCount(doc) + 2) {
            doc = doc2;
            prep = prep2;
            rotationDeg = flipped;
        }
    }
    doc.width = prep.processedWidth;
    doc.height = prep.processedHeight;

    const features = rotationDeg === orientation.rotationDeg ? orientation.features : await extractChestXrayFeatures(buffer, rotationDeg);
    const duplicate = await isDuplicate(prep.sha256);
    const verdict = validateChestXray(features, doc, { ...ctx, imageUsedByOtherTask: duplicate, rotationDeg, wasColor: orientation.wasColor });
    return { verdict, orientation, prep, doc, rotationDeg };
}
