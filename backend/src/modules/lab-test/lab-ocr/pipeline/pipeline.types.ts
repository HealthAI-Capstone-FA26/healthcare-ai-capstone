/** Kiểu dữ liệu đi qua 4 bước. */
import type { BBox } from '../lab-ocr.types';

export interface LocalLine {
    text: string;
    confidence: number; // 0..100
    bbox: [number, number, number, number];
}

export interface PreparedSheet {
    headerLines: LocalLine[]; // chứa PII — chỉ dùng nội bộ
    tableLines: LocalLine[];
    toOriginal: number[][];
}

/** Kết quả pha 1 (chỉ phần header) — dùng để đối chiếu bệnh nhân trước khi OCR phần còn lại. */
export interface HeaderPhase {
    sessionId: string;
    headerLines: LocalLine[];
    toOriginal: number[][];
}

export interface ExtractedRow {
    parameterCode: string;
    rawName: string;
    valueText: string;
    unit: string;
    referenceText: string;
    flag: 'H' | 'L' | 'NONE';
    confidence: number;
    bbox: BBox;
}
