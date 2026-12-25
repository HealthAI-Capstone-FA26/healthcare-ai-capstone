import { parseBloodLabSheet } from '../../../../src/modules/lab-test/lab-ocr/blood-lab-sheet.parser';
import { OcrDocument } from '../../../../src/modules/lab-test/lab-ocr/lab-ocr.types';

/** Dựng kết quả OCR giả từ các dòng chữ (mỗi từ có bbox + độ tin cậy). */
export function ocrDoc(lines: string[], confidence = 92): OcrDocument {
    return {
        avgConfidence: confidence,
        lines: lines.map((text, i) => {
            const bbox = { x0: 10, y0: 30 * i, x1: 900, y1: 30 * i + 20 };
            return { text, confidence, bbox, words: text.split(/\s+/).map((w) => ({ text: w, confidence, bbox })) };
        }),
    } as OcrDocument;
}

export const HEADER = [
    'PHIẾU KẾT QUẢ XÉT NGHIỆM HUYẾT HỌC - SINH HÓA',
    'Họ và tên: NGUYỄN VĂN AN    Năm sinh: 1968    Giới tính: Nam',
    'Ngày lấy mẫu: 12/12/2026',
    'Tên xét nghiệm   Kết quả   Đơn vị   Khoảng tham chiếu',
];
export const ROWS = [
    'WBC (Bạch cầu)   7,85   10^9/L   4.0 - 10.0',
    'HGB (Hemoglobin)   112 L   g/L   130 - 170',
    'PLT   250   10^9/L   150 - 400',
    'Glucose   7,2 H   mmol/L   3.9 - 6.4',
];
export const FOOTER = ['Người thực hiện: KTV Bình', 'Ghi chú: 99'];

export const sheet = (rows: string[] = ROWS, header: string[] = HEADER) =>
    parseBloodLabSheet(ocrDoc([...header, ...rows, ...FOOTER]), { patientGender: 'male' });
