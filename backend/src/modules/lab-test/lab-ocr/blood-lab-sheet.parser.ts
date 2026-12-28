import {
    BLOOD_PARAM_SPECS,
    BloodParamSpec,
    IGNORED_ALIASES,
    SHEET_KEYWORDS,
    TABLE_END_MARKERS,
} from './blood-parameter.catalog';
import { BBox, OcrDocument, OcrLine, ParsedSheet, ParsedSheetField, ParsedSheetPatient, SheetReferenceRange } from './lab-ocr.types';
import { escapeRegExp, normalizeText, normalizeUnit, parseDecimal } from './text-normalize.util';

/**
 * Parser phiếu xét nghiệm máu: từ kết quả OCR (dòng + từ + bbox) -> các field đã nhận diện.
 * THUẦN HÀM (không DB, không I/O) để unit test. Việc kiểm tra y khoa (khoảng sinh lý, quy đổi đơn vị, đối chiếu bệnh nhân,
 * phát hiện mất dấu thập phân...) nằm ở BloodLabSheetValidator — parser chỉ "đọc", không phán xét.
 *
 * "Khoanh vùng": tìm dòng tiêu đề bảng (Xét nghiệm | Kết quả | Đơn vị | Khoảng tham chiếu) -> bảng kết quả bắt đầu ngay sau đó
 * và kết thúc ở mốc chữ ký/ghi chú. Khối trên tiêu đề bảng = vùng hành chính (họ tên, năm sinh, giới, ngày lấy mẫu).
 * Chỉ các dòng trong vùng bảng mới được đối chiếu với danh mục chỉ số.
 */

const NUMBER_TOKEN = /^([<>≤≥]?)(\d[\d.,]*)$/;
const FLAG_TOKENS = new Map<string, 'H' | 'L'>([
    ['h', 'H'], ['hh', 'H'], ['h*', 'H'], ['(h)', 'H'], ['[h]', 'H'], ['high', 'H'], ['cao', 'H'], ['↑', 'H'], ['*h', 'H'],
    ['l', 'L'], ['ll', 'L'], ['l*', 'L'], ['(l)', 'L'], ['[l]', 'L'], ['low', 'L'], ['thap', 'L'], ['↓', 'L'], ['*l', 'L'],
]);

interface AliasEntry {
    alias: string;
    spec: BloodParamSpec | null; // null = dòng bị bỏ qua có chủ đích
    isBun: boolean;
}

/** Danh sách alias (dài nhất trước) — khớp theo ranh giới từ, trong ~48 ký tự đầu của dòng. */
const ALIAS_TABLE: AliasEntry[] = (() => {
    const rows: AliasEntry[] = [];
    for (const spec of BLOOD_PARAM_SPECS) {
        for (const alias of spec.aliases) {
            rows.push({ alias, spec, isBun: !!spec.bunAliases?.includes(alias) });
        }
    }
    for (const alias of IGNORED_ALIASES) rows.push({ alias, spec: null, isBun: false });
    return rows.sort((a, b) => b.alias.length - a.alias.length);
})();

const aliasRegexCache = new Map<string, RegExp>();
function aliasRegex(alias: string): RegExp {
    let re = aliasRegexCache.get(alias);
    if (!re) {
        re = new RegExp(`(?<![a-z0-9])${escapeRegExp(alias)}(?![a-z0-9])`);
        aliasRegexCache.set(alias, re);
    }
    return re;
}

const NAME_WINDOW = 48;

/** Tìm alias DÀI NHẤT bắt đầu sớm trong dòng (đã normalize). */
export function matchAlias(normLine: string): { entry: AliasEntry; end: number } | null {
    const head = normLine.slice(0, NAME_WINDOW + 20);
    let best: { entry: AliasEntry; start: number; end: number } | null = null;
    for (const entry of ALIAS_TABLE) {
        const m = aliasRegex(entry.alias).exec(head);
        if (!m) continue;
        const start = m.index;
        if (start > NAME_WINDOW) continue;
        const end = start + entry.alias.length;
        // ưu tiên alias dài hơn; cùng độ dài thì ưu tiên alias xuất hiện sớm hơn
        if (!best || entry.alias.length > best.entry.alias.length || (entry.alias.length === best.entry.alias.length && start < best.start)) {
            best = { entry, start, end };
        }
    }
    return best ? { entry: best.entry, end: best.end } : null;
}

function bboxUnion(boxes: BBox[]): BBox | null {
    if (boxes.length === 0) return null;
    return {
        x0: Math.min(...boxes.map((b) => b.x0)),
        y0: Math.min(...boxes.map((b) => b.y0)),
        x1: Math.max(...boxes.map((b) => b.x1)),
        y1: Math.max(...boxes.map((b) => b.y1)),
    };
}

/** Khoảng tham chiếu in trên phiếu: "3.4 - 9.6" | "< 14" | "≥ 60" | "Nam: 13.2-16.6; Nữ: 11.6-15.0". */
export function parseReferenceRange(text: string, gender?: 'male' | 'female' | null): SheetReferenceRange | null {
    const cleaned = text.replace(/[–—−]/g, '-').trim();
    if (!cleaned) return null;

    const num = '(\\d+(?:[.,]\\d+)?)';
    const rangeRe = new RegExp(`${num}\\s*-\\s*${num}`, 'g');
    const norm = normalizeText(cleaned);

    // Có nhãn giới: "nam 13.2-16.6 nu 11.6-15" -> chọn theo giới bệnh nhân
    const normSex = norm.replace(/\bm\s*:/g, 'nam ').replace(/\bf\s*:/g, 'nu ');
    if (gender && /\bnam\b/.test(normSex) && /\bnu\b/.test(normSex)) {
        const idxNam = normSex.search(/\bnam\b/);
        const idxNu = normSex.search(/\bnu\b/);
        const seg = (from: number, to: number) => normSex.slice(from, to === -1 ? undefined : to);
        const segNam = idxNam < idxNu ? seg(idxNam, idxNu) : seg(idxNam, -1);
        const segNu = idxNu < idxNam ? seg(idxNu, idxNam) : seg(idxNu, -1);
        const chosen = gender === 'male' ? segNam : segNu;
        const r = parseReferenceRange(chosen.replace(/\b(nam|nu)\b/g, ' '), null);
        if (r) return { ...r, text: cleaned };
    }

    const ranges = [...cleaned.matchAll(rangeRe)];
    if (ranges.length > 0) {
        const lo = parseDecimal(ranges[0][1]);
        const hi = parseDecimal(ranges[0][2]);
        if (lo !== null && hi !== null && lo <= hi) return { min: lo, max: hi, text: cleaned };
    }
    const upper = new RegExp(`[<≤]\\s*=?\\s*${num}`).exec(cleaned);
    if (upper) {
        const hi = parseDecimal(upper[1]);
        if (hi !== null) return { min: null, max: hi, text: cleaned };
    }
    const lower = new RegExp(`[>≥]\\s*=?\\s*${num}`).exec(cleaned);
    if (lower) {
        const lo = parseDecimal(lower[1]);
        if (lo !== null) return { min: lo, max: null, text: cleaned };
    }
    return null;
}

function isHeaderRow(norm: string): boolean {
    const hasName = /\b(xet nghiem|ten xet nghiem|test|chi so|chi tieu|parameter)\b/.test(norm);
    const hasResult = /\b(ket qua|result)\b/.test(norm);
    const hasMeta = /\b(don vi|unit|tham chieu|binh thuong|reference|normal range)\b/.test(norm);
    return hasName && hasResult && hasMeta || (hasResult && hasMeta);
}

export function parsePatientHeader(lines: OcrLine[]): ParsedSheetPatient & { sheetDate: string | null } {
    const patient: ParsedSheetPatient = { name: null, dateOfBirthYear: null, dateOfBirthFull: null, gender: null };
    let sheetDate: string | null = null;

    for (const line of lines) {
        const raw = line.text.replace(/[|]/g, ' ');
        const norm = normalizeText(raw);

        if (!patient.name) {
            const m = /(?:ho\s*(?:va)?\s*ten(?:\s*(?:benh nhan|bn))?|patient(?:'s)?\s*name|name)\s*[:.\-]\s*(.+)/i.exec(norm);
            if (m) {
                // cắt phần sau nếu cùng dòng còn có "nam sinh/gioi tinh/tuoi/ma"
                const cut = m[1].split(/\s+(?:nam sinh|ngay sinh|dob|gioi(?: tinh)?|sex|tuoi|age|ma\b|so\b|dia chi)/)[0];
                const name = cut.replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
                if (name.split(' ').length >= 2) patient.name = name;
            }
        }

        if (patient.dateOfBirthYear === null) {
            const full = /(?:nam sinh|ngay sinh|dob|date of birth|sinh ngay)\s*[:.\-]?\s*(\d{1,2})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(\d{4})/.exec(norm);
            if (full) {
                patient.dateOfBirthYear = Number(full[3]);
                patient.dateOfBirthFull = `${full[1].padStart(2, '0')}/${full[2].padStart(2, '0')}/${full[3]}`;
            } else {
                const yr = /(?:nam sinh|ngay sinh|dob|date of birth)\s*[:.\-]?\s*(\d{4})\b/.exec(norm);
                if (yr) patient.dateOfBirthYear = Number(yr[1]);
            }
        }

        if (!patient.gender) {
            const g = /(?:gioi(?: tinh)?|sex|gender)\s*[:.\-]?\s*(nam|nu|male|female)\b/.exec(norm);
            if (g) patient.gender = g[1] === 'nam' || g[1] === 'male' ? 'male' : 'female';
        }

        if (!sheetDate) {
            const d = /(?:ngay lay mau|lay mau luc|ngay nhan mau|ngay thuc hien|ngay xet nghiem|ngay tra ket qua|collected|collection date|ngay gio lay mau|thoi gian lay mau|ngay chup|study date|exam date|acquisition date|date of exam|ngay kham)[^0-9]{0,20}(\d{1,2})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(\d{4})/.exec(norm);
            if (d) {
                const dd = d[1].padStart(2, '0');
                const mm = d[2].padStart(2, '0');
                if (Number(mm) >= 1 && Number(mm) <= 12 && Number(dd) >= 1 && Number(dd) <= 31) sheetDate = `${d[3]}-${mm}-${dd}`;
            }
        }
    }
    return { ...patient, sheetDate };
}

export interface ParseOptions {
    patientGender?: 'male' | 'female' | null;
}

export function parseBloodLabSheet(doc: OcrDocument, opts: ParseOptions = {}): ParsedSheet {
    const lines = doc.lines.filter((l) => l.text.trim().length > 0);
    const normLines = lines.map((l) => normalizeText(l.text));

    // ── Từ khoá nhận diện phiếu ──
    const fullNorm = normLines.join(' \n ');
    const keywordsFound = SHEET_KEYWORDS.filter((k) => fullNorm.includes(k));

    // ── Khoanh vùng: header block / table / footer ──
    const headerIdx = normLines.findIndex((n) => isHeaderRow(n));
    const tableStart = headerIdx >= 0 ? headerIdx + 1 : 0;
    let tableEnd = lines.length;
    for (let i = tableStart; i < lines.length; i++) {
        if (TABLE_END_MARKERS.some((m) => normLines[i].startsWith(m) || normLines[i].includes(` ${m}`)) && !matchAlias(normLines[i])) {
            tableEnd = i;
            break;
        }
    }
    const headerLines = lines.slice(0, headerIdx >= 0 ? headerIdx : Math.min(lines.length, 12));
    const tableLines = lines.slice(tableStart, tableEnd);

    const headerInfo = parsePatientHeader(headerLines.length > 0 ? headerLines : lines.slice(0, 12));

    const fields: ParsedSheetField[] = [];
    const ignoredLines: string[] = [];
    const unmatchedLines: string[] = [];

    for (const line of tableLines) {
        const norm = normalizeText(line.text);
        const match = matchAlias(norm);
        if (!match) {
            if (/\d/.test(norm) && norm.length > 4) unmatchedLines.push(line.text.trim());
            continue;
        }
        if (!match.entry.spec) {
            ignoredLines.push(line.text.trim());
            continue;
        }
        const field = parseFieldLine(line, match.entry, norm, match.end, opts);
        if (field === 'ignored') ignoredLines.push(line.text.trim());
        else if (field) fields.push(field);
        else unmatchedLines.push(line.text.trim());
    }

    // ── Trùng chỉ số: giữ dòng đầu, báo nếu giá trị khác nhau ──
    const seen = new Map<string, ParsedSheetField[]>();
    for (const f of fields) seen.set(f.parameterCode, [...(seen.get(f.parameterCode) ?? []), f]);
    const duplicates: ParsedSheet['duplicates'] = [];
    const deduped: ParsedSheetField[] = [];
    for (const [code, list] of seen) {
        deduped.push(list[0]);
        if (list.length > 1 && new Set(list.map((f) => f.value)).size > 1) duplicates.push({ parameterCode: code, values: list.map((f) => f.value) });
    }
    deduped.sort((a, b) => a.bbox.y0 - b.bbox.y0);

    return {
        keywordsFound,
        patient: { name: headerInfo.name, dateOfBirthYear: headerInfo.dateOfBirthYear, dateOfBirthFull: headerInfo.dateOfBirthFull, gender: headerInfo.gender },
        sheetDate: headerInfo.sheetDate,
        fields: deduped,
        ignoredLines,
        unmatchedLines: unmatchedLines.slice(0, 30),
        regions: {
            header: bboxUnion(headerLines.map((l) => l.bbox)),
            table: bboxUnion(tableLines.map((l) => l.bbox)),
        },
        duplicates,
    };
}

/** Tách 1 dòng bảng thành: tên | kết quả (+cờ H/L) | đơn vị | khoảng tham chiếu — thứ tự cột KHÁC NHAU giữa các phiếu. */
function parseFieldLine(
    line: OcrLine,
    entry: AliasEntry,
    normLine: string,
    aliasEnd: number,
    opts: ParseOptions,
): ParsedSheetField | 'ignored' | null {
    const spec = entry.spec!;

    // Phần SAU tên chỉ số (đếm theo token vì normalize có thể đổi độ dài chuỗi).
    const nameTokenCount = normLine.slice(0, aliasEnd).split(' ').filter(Boolean).length;
    const rawTokens = line.text.replace(/[|¦]/g, ' ').trim().split(/\s+/);
    // bỏ token đứng đầu không thuộc tên: số thứ tự "1." hoặc gạch đầu dòng "-"
    let offset = 0;
    while (offset < 2 && /^(\d{1,2}[.)]?|[-•·])$/.test(rawTokens[offset] ?? '') && normalizeText(rawTokens[offset] ?? '') !== normLine.split(' ')[offset]) offset++;
    const nameTokens = normLine.slice(0, aliasEnd).split(' ').filter(Boolean);
    // nếu normalize đã giữ "-" đầu dòng trong tên (vd "- neu %"), nameTokenCount đã tính nó
    const skip = nameTokens[0] === '-' || /^\d{1,2}[.)]?$/.test(nameTokens[0] ?? '') ? 0 : offset;
    const tail = rawTokens.slice(skip + nameTokenCount);

    // ── Duyệt token: bỏ qua phần trong ngoặc (tên tiếng Việt, đơn vị ghi trong tên), tìm số đầu tiên ──
    let depth = 0;
    let unitInName: string | null = null;
    let resultIdx = -1;
    let censor: '<' | '>' | null = null;
    let value: number | null = null;
    let rawValueText = '';
    for (let i = 0; i < tail.length; i++) {
        const t = tail[i];
        const opens = (t.match(/[(\[]/g) ?? []).length;
        const closes = (t.match(/[)\]]/g) ?? []).length;
        const wasInside = depth > 0 || opens > closes;
        // "(L)" / "(H)" là cờ — không phải ngoặc tên
        const isFlagParen = FLAG_TOKENS.has(t.toLowerCase()) && opens === closes;
        if (wasInside && !isFlagParen) {
            depth += opens - closes;
            const n = normalizeUnit(t);
            if (unitInName === null && n in spec.units) unitInName = t.replace(/^[(\[]+|[)\]]+$/g, '');
            if (depth < 0) depth = 0;
            continue;
        }
        const tok = t.replace(/^[(\[]+|[)\]]+$/g, '');
        // "(WBC)", "(Hemoglobin)": phần tên đặt trong ngoặc, đóng ngay trong token -> bỏ qua (ghi nhận nếu là đơn vị)
        if (opens > 0 && closes > 0 && !/\d/.test(tok) && !isFlagParen) {
            if (unitInName === null && normalizeUnit(tok) in spec.units) unitInName = tok;
            continue;
        }
        if ((tok === '<' || tok === '>') && tail[i + 1]) {
            const n = parseDecimal(tail[i + 1].replace(/[^\d.,]/g, ''));
            if (n !== null) { value = n; censor = tok as '<' | '>'; rawValueText = tok + tail[i + 1]; resultIdx = i + 1; break; }
        }
        const glued = /^([<>≤≥]?)(\d[\d.,]*)(\(?(?:hh|ll|h|l)\)?|\*)?$/i.exec(tok);
        if (glued && !isFlagParen) {
            const n = parseDecimal(glued[2]);
            if (n === null) continue;
            value = n;
            censor = glued[1] === '<' || glued[1] === '≤' ? '<' : glued[1] === '>' || glued[1] === '≥' ? '>' : null;
            rawValueText = glued[1] + glued[2]; // bỏ hậu tố cờ ("12.5H") để bước sau đọc được số
            resultIdx = i;
            if (glued[3] && glued[3] !== '*') tail.splice(i + 1, 0, glued[3].replace(/[()]/g, ''));
            break;
        }
        // chữ (kết quả định tính, vd "Âm tính") -> không phải chỉ số số học
        if (/[a-z]{3,}/i.test(tok) && !FLAG_TOKENS.has(tok.toLowerCase()) && !(tok.toLowerCase() in spec.units) && !/^[a-z]+\/[a-z]/i.test(tok)) break;
    }
    if (resultIdx < 0 || value === null) return null;

    // AN TOÀN: nếu cột KẾT QUẢ bị OCR làm rơi, số đầu tiên tìm được có thể là cận dưới của KHOẢNG THAM CHIẾU ("0,46 - 1,88") hoặc
    // đứng sau token đơn vị. Ghi nhầm giá trị tham chiếu thành kết quả là lỗi nguy hiểm -> bỏ dòng (KTV nhập tay).
    const next = tail[resultIdx + 1] ?? '';
    const next2 = tail[resultIdx + 2] ?? '';
    if (/^[-–—]$/.test(next) && /^\d/.test(next2)) return null;
    if (/^[-–—]\d/.test(next)) return null;
    if (tail.slice(0, resultIdx).some((t, i) => !(i === 0 && t === '%') && normalizeUnit(t) in spec.units && !/^[(\[]/.test(t)) && !censor) return null;

    let cursor = resultIdx + 1;

    // ── Cờ H/L: "11.2 L", "4,06 (L)" ──
    let sheetFlag: 'H' | 'L' | null = null;
    const flagTok = tail[cursor]?.toLowerCase();
    if (flagTok && FLAG_TOKENS.has(flagTok)) {
        sheetFlag = FLAG_TOKENS.get(flagTok)!;
        cursor++;
    }

    // ── Đơn vị: có thể đứng TRƯỚC khoảng tham chiếu (Kết quả|Đơn vị|Tham chiếu) hoặc SAU (Kết quả|Tham chiếu|Đơn vị) ──
    const WINDOW = 9;
    let rawUnit: string | null = null;
    let unitStart = -1;
    let unitEnd = cursor;
    outer: for (let start = cursor; start < Math.min(tail.length, cursor + WINDOW); start++) {
        for (let len = 1; len <= 3 && start + len <= tail.length; len++) {
            const cand = tail.slice(start, start + len).join('');
            if (normalizeUnit(cand) in spec.units) {
                rawUnit = cand.replace(/^[(\[]+|[)\]]+$/g, '');
                unitStart = start;
                unitEnd = start + len;
                break outer;
            }
        }
    }
    if (rawUnit === null && unitInName) rawUnit = unitInName; // "Glucose (mmol/L) | 5.2"
    if (rawUnit === null) {
        // đơn vị KHÔNG nằm trong danh sách hỗ trợ (vd CK-MB "U/L"): lấy token giống đơn vị để validator báo rõ
        const guessIdx = tail.findIndex((t, i) => i >= cursor && /\/[a-zµμ]|^%$/i.test(t) && !/^\d/.test(t));
        if (guessIdx >= 0) { rawUnit = tail[guessIdx].replace(/^[(\[]+|[)\]]+$/g, ''); unitStart = guessIdx; unitEnd = guessIdx + 1; }
    }

    // Công thức bạch cầu: phải là dòng % — dòng số tuyệt đối (G/L…) không phải chỉ số này
    if (spec.percentOnly) {
        const isPct = rawUnit !== null && normalizeUnit(rawUnit) === '%';
        const nameHasPct = /%/.test(line.text.slice(0, 40));
        if (!isPct && !(rawUnit === null && nameHasPct)) return 'ignored';
        if (rawUnit === null) rawUnit = '%';
    }

    // Khoảng tham chiếu = mọi token sau cờ, TRỪ token đơn vị (đứng trước hoặc sau)
    const refTokens = tail.slice(cursor).filter((_, i) => unitStart < 0 || i + cursor < unitStart || i + cursor >= unitEnd);
    const reference = parseReferenceRange(refTokens.join(' '), opts.patientGender ?? null);

    const digits = rawValueText.replace(/[^\d]/g, '');
    const word = line.words.find((w) => w.text.replace(/[^\d]/g, '') === digits && digits.length > 0);
    const confidence = word ? word.confidence : line.confidence;
    const bbox = word ? word.bbox : line.bbox;

    return {
        parameterCode: spec.code,
        rawName: line.text.trim().split(/\s{2,}|\t/)[0].slice(0, 80),
        rawValueText,
        value,
        censor,
        rawUnit,
        sheetFlag,
        reference,
        confidence,
        bbox,
        ureaVariant: spec.code === 'URE' ? (entry.isBun ? 'bun' : 'urea') : undefined,
        lineText: line.text.trim(),
    };
}
