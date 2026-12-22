import { matchAlias, parseBloodLabSheet } from '../blood-lab-sheet.parser';
import { BBox, OcrDocument, OcrLine } from '../lab-ocr.types';
import { normalizeText } from '../text-normalize.util';
import { ExtractedRow, LocalLine } from './pipeline.types';

const FLAG_TOKENS = new Set([
    'h', 'hh', 'h*', '(h)', '[h]', 'high', 'cao', '↑', '*h',
    'l', 'll', 'l*', '(l)', '[l]', 'low', 'thap', '↓', '*l',
]);

interface LineRow {
    lines: LocalLine[];
    y0: number;
    y1: number;
}

function overlapRatio(row: LineRow, line: LocalLine): number {
    const [, y0, , y1] = line.bbox;
    const overlap = Math.max(0, Math.min(row.y1, y1) - Math.max(row.y0, y0));
    const smallerHeight = Math.min(row.y1 - row.y0, y1 - y0);
    return smallerHeight > 0 ? overlap / smallerHeight : 0;
}

function toOcrLine(row: LineRow): OcrLine {
    const ordered = [...row.lines].sort((a, b) => a.bbox[0] - b.bbox[0]);
    const flags = ordered.filter((line) => FLAG_TOKENS.has(normalizeText(line.text)));
    const sorted = ordered.filter((line) => !flags.includes(line));
    if (sorted.length === 0) {
        sorted.push(...flags);
    } else if (flags.length > 0) {
        const nameIndex = sorted.findIndex((line) => matchAlias(normalizeText(line.text)) !== null);
        const valueIndex = sorted.findIndex((line, index) =>
            index > nameIndex && /^[<>≤≥]?\s*\d[\d.,]*\s*$/.test(line.text.trim()),
        );
        if (valueIndex >= 0) sorted.splice(valueIndex + 1, 0, ...flags);
        else sorted.push(...flags);
    }

    let text = '';
    let previousRight = 0;
    for (const line of sorted) {
        const [x0, , x1] = line.bbox;
        if (text) {
            const gap = x0 - previousRight;
            text += gap > Math.max(5, (row.y1 - row.y0) * 0.75) ? '  ' : ' ';
        }
        text += line.text.trim();
        previousRight = x1;
    }

    const bbox: BBox = {
        x0: Math.min(...sorted.map((line) => line.bbox[0])),
        y0: row.y0,
        x1: Math.max(...sorted.map((line) => line.bbox[2])),
        y1: row.y1,
    };
    const words = sorted.map((line) => {
        const [x0, y0, x1, y1] = line.bbox;
        return { text: line.text, confidence: line.confidence, bbox: { x0, y0, x1, y1 } };
    });
    return {
        text,
        confidence: sorted.reduce((sum, line) => sum + line.confidence, 0) / sorted.length,
        bbox,
        words,
    };
}

export function extractLocalRows(lines: LocalLine[]): ExtractedRow[] {
    const ordered = lines
        .filter((line) => line.text.trim() && line.bbox[3] > line.bbox[1])
        .sort((a, b) => (a.bbox[1] + a.bbox[3]) - (b.bbox[1] + b.bbox[3]));
    const rows: LineRow[] = [];

    for (const line of ordered) {
        const center = (line.bbox[1] + line.bbox[3]) / 2;
        const height = line.bbox[3] - line.bbox[1];
        const row = rows
            .map((candidate) => ({
                candidate,
                ratio: overlapRatio(candidate, line),
                centerDistance: Math.abs((candidate.y0 + candidate.y1) / 2 - center),
                tolerance: Math.min(candidate.y1 - candidate.y0, height) * 0.35,
            }))
            .filter((candidate) => candidate.ratio >= 0.5 || candidate.centerDistance <= candidate.tolerance)
            .sort((a, b) => b.ratio - a.ratio || a.centerDistance - b.centerDistance)[0]?.candidate;

        if (row) {
            row.lines.push(line);
            row.y0 = Math.min(row.y0, line.bbox[1]);
            row.y1 = Math.max(row.y1, line.bbox[3]);
        } else {
            rows.push({ lines: [line], y0: line.bbox[1], y1: line.bbox[3] });
        }
    }

    const ocrLines = rows.map(toOcrLine);
    const document: OcrDocument = {
        text: ocrLines.map((line) => line.text).join('\n'),
        lines: ocrLines,
        avgConfidence: ocrLines.length
            ? ocrLines.reduce((sum, line) => sum + line.confidence, 0) / ocrLines.length
            : 0,
        width: Math.max(0, ...ocrLines.map((line) => line.bbox.x1)),
        height: Math.max(0, ...ocrLines.map((line) => line.bbox.y1)),
    };
    const parsed = parseBloodLabSheet(document);

    return parsed.fields.map((field) => ({
        parameterCode: field.parameterCode,
        rawName: field.rawName,
        valueText: field.rawValueText,
        unit: field.rawUnit ?? '',
        referenceText: field.reference?.text ?? '',
        flag: field.sheetFlag ?? 'NONE',
        confidence: field.confidence,
        bbox: field.bbox,
    }));
}
