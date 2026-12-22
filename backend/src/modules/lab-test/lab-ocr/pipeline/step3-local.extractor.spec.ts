import { extractLocalRows } from './step3-local.extractor';
import { LocalLine } from './pipeline.types';

const line = (text: string, x0: number, y0: number, x1: number, y1: number, confidence = 95): LocalLine => ({
    text,
    confidence,
    bbox: [x0, y0, x1, y1],
});

describe('extractLocalRows', () => {
    it('groups PaddleOCR boxes into rows and parses values, units, references, and flags', () => {
        const lines = [
            line('Tên xét nghiệm', 100, 100, 450, 120),
            line('Kết quả', 600, 100, 740, 120),
            line('Đơn vị', 850, 100, 1000, 120),
            line('Tham chiếu', 1150, 100, 1450, 120),
            line('Glucose', 100, 160, 450, 180),
            line('5.2', 600, 162, 700, 182),
            line('mmol/L', 850, 160, 1000, 180),
            line('3.9 - 6.4', 1150, 160, 1450, 180),
            line('H', 1500, 160, 1520, 180),
            line('Hemoglobin', 100, 205, 450, 225),
            line('12.5', 600, 205, 700, 225),
            line('g/dL', 850, 205, 1000, 225),
            line('12.0 - 16.0', 1150, 205, 1450, 225),
        ];

        expect(extractLocalRows(lines)).toEqual([
            {
                parameterCode: 'GLU',
                rawName: 'Glucose',
                valueText: '5.2',
                unit: 'mmol/L',
                referenceText: '3.9 - 6.4',
                flag: 'H',
                confidence: 95,
                bbox: { x0: 600, y0: 162, x1: 700, y1: 182 },
            },
            {
                parameterCode: 'HGB',
                rawName: 'Hemoglobin',
                valueText: '12.5',
                unit: 'g/dL',
                referenceText: '12.0 - 16.0',
                flag: 'NONE',
                confidence: 95,
                bbox: { x0: 600, y0: 205, x1: 700, y1: 225 },
            },
        ]);
    });

    it('uses the result cell confidence instead of the average confidence of the whole row', () => {
        const rows = extractLocalRows([
            line('Glucose', 100, 160, 450, 180),
            line('5.2', 600, 162, 700, 182, 55),
            line('mmol/L', 850, 160, 1000, 180),
            line('3.9 - 6.4', 1150, 160, 1450, 180),
        ]);

        expect(rows[0]).toMatchObject({ parameterCode: 'GLU', confidence: 55, bbox: { x0: 600, y0: 162, x1: 700, y1: 182 } });
    });

    it('ignores rows that do not match a supported lab parameter', () => {
        expect(extractLocalRows([
            line('Other test', 100, 100, 400, 120),
            line('5.2', 600, 100, 700, 120),
            line('mmol/L', 850, 100, 1000, 120),
        ])).toEqual([]);
    });
});
