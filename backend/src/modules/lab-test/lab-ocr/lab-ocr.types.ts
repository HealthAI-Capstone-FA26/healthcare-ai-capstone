/** Kiểu dữ liệu dùng chung của module OCR phiếu xét nghiệm máu. */

export interface BBox {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
}

export interface OcrWord {
    text: string;
    confidence: number; // 0..100
    bbox: BBox;
}

export interface OcrLine {
    text: string;
    confidence: number;
    bbox: BBox;
    words: OcrWord[];
}

export interface OcrDocument {
    text: string;
    lines: OcrLine[];
    avgConfidence: number;
    /** Kích thước ảnh ĐÃ tiền xử lý mà toạ độ bbox thuộc về. */
    width: number;
    height: number;
}

export type IssueSeverity = 'error' | 'warning' | 'info';

export interface ScanIssue {
    severity: IssueSeverity;
    code: string;
    message: string;
    parameterCode?: string;
}

export interface SheetReferenceRange {
    min: number | null;
    max: number | null;
    text: string;
}

/** 1 dòng chỉ số đọc được từ phiếu — CHƯA validate, CHƯA quy đổi sang đơn vị chuẩn. */
export interface ParsedSheetField {
    parameterCode: string;
    rawName: string;
    rawValueText: string;
    value: number;
    /** Dấu '<' | '>' đứng trước số (giá trị bị chặn: "< 3"). */
    censor: '<' | '>' | null;
    rawUnit: string | null;
    sheetFlag: 'H' | 'L' | null;
    reference: SheetReferenceRange | null;
    confidence: number;
    bbox: BBox;
    /** URE: dòng là BUN hay Urea. */
    ureaVariant?: 'bun' | 'urea';
    lineText: string;
}

export interface ParsedSheetPatient {
    name: string | null;
    dateOfBirthYear: number | null;
    dateOfBirthFull: string | null; // dd/mm/yyyy nếu có đủ
    gender: 'male' | 'female' | null;
}

export interface ParsedSheet {
    keywordsFound: string[];
    patient: ParsedSheetPatient;
    /** Ngày lấy mẫu/trả kết quả trên phiếu (yyyy-mm-dd) nếu đọc được. */
    sheetDate: string | null;
    fields: ParsedSheetField[];
    ignoredLines: string[];
    unmatchedLines: string[];
    regions: { header: BBox | null; table: BBox | null };
    /** Phát hiện xung đột: cùng 1 chỉ số xuất hiện >1 dòng với giá trị khác nhau. */
    duplicates: { parameterCode: string; values: number[] }[];
}
