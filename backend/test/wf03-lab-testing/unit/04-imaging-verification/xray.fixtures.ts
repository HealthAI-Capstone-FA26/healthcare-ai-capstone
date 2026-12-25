import { readFileSync } from 'fs';
import { join } from 'path';
import { OcrDocument } from '../../../../src/modules/lab-test/lab-ocr/lab-ocr.types';

export const fixture = (name: string) => readFileSync(join(__dirname, '../../../fixtures', name));

/** Chữ "cháy" trên phim mà OCR đọc được (mỗi chuỗi là 1 dòng). */
export function burnedText(...lines: string[]): OcrDocument {
    const bbox = { x0: 0, y0: 0, x1: 100, y1: 20 };
    return {
        text: lines.join('\n'),
        avgConfidence: lines.length ? 95 : 0,
        width: 1000,
        height: 1000,
        lines: lines.map((text) => ({ text, confidence: 95, bbox, words: text.split(/\s+/).map((w) => ({ text: w, confidence: 95, bbox })) })),
    } as OcrDocument;
}
