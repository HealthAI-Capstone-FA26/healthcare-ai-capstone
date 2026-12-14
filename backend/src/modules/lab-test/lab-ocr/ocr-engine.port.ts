import { OcrDocument } from './lab-ocr.types';

/** Cổng OCR — thay engine (Tesseract, dịch vụ OCR nội bộ, v.v.) mà không đụng parser/validator. */
export abstract class LabOcrEngine {
    /** psm: Tesseract page segmentation mode (3 = tự động, 6 = một khối văn bản đồng nhất — hợp bảng kết quả). */
    abstract recognize(image: Buffer, opts?: { psm?: 3 | 4 | 6 | 11 }): Promise<OcrDocument>;
}
