/**
 * Quét mô tả/kết luận dạng VĂN BẢN (findings / overallConclusion) để tìm phát hiện nguy kịch — THUẦN HÀM, không DB/IO.
 *
 * VÌ SAO CÓ FILE NÀY: RuleBasedLabDetector chỉ đánh giá ResultValue dạng số/boolean; kết quả hình ảnh (siêu âm tim, X-quang)
 * có thể chỉ gồm văn bản (findings/overallConclusion) -> trước đây KHÔNG có cảnh báo nào. Đây là LƯỚI AN TOÀN bổ sung,
 * không thay thế việc nhập chỉ số có cấu trúc và không phải chẩn đoán.
 *
 * Nguyên tắc thiết kế: thà báo thừa còn hơn bỏ sót.
 *   - Phủ định ("không có tràn dịch màng tim", "tràn dịch màng tim: không", "no pericardial effusion") -> KHÔNG cảnh báo.
 *   - Nghi ngờ / chưa loại trừ ("nghi huyết khối", "không loại trừ", "cần loại trừ") -> VẪN cảnh báo, certainty = 'suspected'.
 *   - Tiền sử / sau mổ -> hạ xuống 'medium' (hiển thị nhưng không gửi thông báo khẩn).
 *   - Bộ từ điển (NARRATIVE_RULES) là BỘ KHỞI ĐẦU, cần bác sĩ tim mạch rà soát/bổ sung trước khi dùng thật.
 */

export type NarrativeSeverity = 'medium' | 'high' | 'critical';
export type NarrativeCertainty = 'present' | 'suspected';
export type NarrativeField = 'findings' | 'overallConclusion';

export interface NarrativeFlag {
    code: string;
    label: string;
    severity: NarrativeSeverity;
    certainty: NarrativeCertainty;
    /** true nếu cụm từ nằm trong ngữ cảnh tiền sử/sau mổ (đã bị hạ mức). */
    historical: boolean;
    field: NarrativeField;
    /** Câu chứa phát hiện (cắt ngắn) để hiển thị cho bác sĩ. */
    excerpt: string;
}

interface Escalation {
    pattern: RegExp;
    to: NarrativeSeverity;
}

export interface NarrativeRule {
    code: string;
    label: string;
    /** Chạy trên văn bản đã chuẩn hoá (không dấu, chữ thường). */
    patterns: RegExp[];
    base: NarrativeSeverity;
    /** Kiểm tra trên CÂU chứa cụm từ (đã chuẩn hoá). */
    escalate?: Escalation[];
}

const LARGE = /(?<![a-z])(luong lon|(?<!khong )nhieu|(?<!khong )dang ke|massive|large|severe|nang|lan rong|toan bo)(?![a-z])/;
const MODERATE = /(trung binh|vua|moderate)/;

export const NARRATIVE_RULES: NarrativeRule[] = [
    { code: 'CARDIAC_TAMPONADE', label: 'Chèn ép tim', patterns: [/chen ep (mang )?tim/, /tamponade/], base: 'critical' },
    {
        code: 'PERICARDIAL_EFFUSION',
        label: 'Tràn dịch màng ngoài tim',
        patterns: [/tran dich (mang )?(ngoai )?tim/, /pericardial effusion/],
        base: 'medium',
        escalate: [{ pattern: LARGE, to: 'critical' }, { pattern: MODERATE, to: 'high' }],
    },
    {
        code: 'AORTIC_DISSECTION_OR_RUPTURE',
        label: 'Bóc tách/vỡ động mạch chủ',
        patterns: [/boc tach/, /tach thanh dong mach chu/, /aortic dissection/, /\bdissection\b/, /vo (phinh )?dong mach chu/, /aortic rupture/, /ruptured aneurysm/],
        base: 'critical',
    },
    { code: 'ACUTE_MI', label: 'Nhồi máu cơ tim cấp', patterns: [/nhoi mau co tim cap/, /\bstemi\b/, /acute myocardial infarction/], base: 'critical' },
    { code: 'PULMONARY_EMBOLISM', label: 'Thuyên tắc phổi', patterns: [/thuyen tac phoi/, /pulmonary embol/], base: 'critical' },
    {
        code: 'PNEUMOTHORAX',
        label: 'Tràn khí màng phổi',
        patterns: [/tran khi mang phoi/, /pneumothorax/],
        base: 'high',
        escalate: [{ pattern: /(ap luc|tension)/, to: 'critical' }],
    },
    { code: 'INTRACARDIAC_THROMBUS', label: 'Huyết khối/cục máu đông', patterns: [/huyet khoi/, /thromb(us|i)\b/, /cuc mau dong/], base: 'high' },
    { code: 'VEGETATION', label: 'Sùi van (nghi viêm nội tâm mạc)', patterns: [/(?<![a-z])sui(?![a-z])/, /vegetation/], base: 'high' },
    { code: 'CARDIAC_MASS', label: 'Khối/u trong tim', patterns: [/u nhay (nhi|tim)/, /myxoma/, /khoi u (trong )?(buong )?tim/, /(intra)?cardiac mass/], base: 'high' },
    { code: 'PULMONARY_EDEMA', label: 'Phù phổi', patterns: [/phu phoi/, /pulmonary o?edema/], base: 'high' },
    {
        code: 'PLEURAL_EFFUSION',
        label: 'Tràn dịch màng phổi',
        patterns: [/tran dich mang phoi/, /pleural effusion/],
        base: 'medium',
        escalate: [{ pattern: LARGE, to: 'high' }],
    },
    {
        code: 'SEVERE_LV_DYSFUNCTION',
        label: 'Suy giảm chức năng thất trái nặng',
        patterns: [/chuc nang (tam thu )?that trai (giam )?nang/, /giam (chuc nang )?(tam thu )?that trai nang/, /severe (lv|left ventricular) (systolic )?dysfunction/],
        base: 'high',
    },
    { code: 'SEVERE_AORTIC_STENOSIS', label: 'Hẹp van động mạch chủ nặng', patterns: [/hep van dong mach chu nang/, /severe aortic stenosis/], base: 'high' },
];

// ───────────────────────────── chuẩn hoá có ánh xạ chỉ số ─────────────────────────────

/** Chuẩn hoá (bỏ dấu, chữ thường, đ->d) NHƯNG giữ ánh xạ về vị trí ký tự gốc để cắt excerpt. */
function normalizeWithMap(src: string): { norm: string; map: number[] } {
    let norm = '';
    const map: number[] = [];
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (/[\u0300-\u036f]/.test(ch)) continue; // dấu rời (chuỗi NFD)
        let base = ch === 'đ' || ch === 'Đ' ? 'd' : ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        base = base.toLowerCase();
        for (const c of base) {
            norm += c;
            map.push(i);
        }
    }
    return { norm, map };
}

// ───────────────────────────── ngữ cảnh: phủ định / nghi ngờ / tiền sử ─────────────────────────────

// Phủ định ĐỨNG TRƯỚC cụm từ. Lưu ý "loai tru" KHÔNG là cue phủ định (xem SUSPECT_CUE) trừ khi có "da loai tru".
const NEG_CUE = /(?<![a-z])(khong|chua|am tinh|vang mat|da loai tru|no|without|negative for|absent|free of|denies|ruled out)(?![a-z])/;
// "không/chưa loại trừ", "cannot exclude" -> NGHI NGỜ (không phải phủ định).
const NOT_EXCLUDED = /(khong|chua) (the )?loai tru|cannot (rule out|exclude)|can not (rule out|exclude)|not (been )?(ruled out|excluded)/;
const SUSPECT_CUE = /(?<![a-z])(nghi|nghi ngo|co the|goi y|can loai tru|de nghi loai tru|loai tru|probable|possible|suspect(ed)?|likely|r\/o|query)(?![a-z])|\?/;
const HISTORICAL_CUE = /(?<![a-z])(tien su|sau mo|da (tung )?(mo|phau thuat)|h\/o|s\/p|status post|history of)(?![a-z])/;
// Phủ định ĐỨNG SAU cụm từ: "tràn dịch màng tim: không", "(-)", "âm tính".
// Loại trừ "không đáng kể/nhiều/rõ/nặng" (= vẫn CÓ nhưng nhẹ) và "không đầy đủ".
const NEG_AFTER = /^\s*[:\-–]?\s*(\(\s*-\s*\)|\(neg\)|khong(?! (dang ke|nhieu|ro|nang|lon|day du))|am tinh|negative|none|absent|vang mat)(?![a-z])/;
const AFFIRM_START = /^\s*(co|ghi nhan|thay|phat hien|xuat hien|ton tai|con|present|noted|seen|there is|with)(?![a-z])/;
// Phủ định ĐẦU MỆNH ĐỀ ("Không tràn dịch, ...", "Kết luận: không ...", "No evidence of ...") -> áp cho các mục kế tiếp trong danh sách.
// Chủ ý chỉ tính khi cue đứng đầu mệnh đề: "dày KHÔNG đều, huyết khối" / "phổi không có tổn thương, tràn dịch ..." thì KHÔNG mang sang mục sau.
const CARRY_CUE_START = /^\s*(?:[a-z ]{1,25}:\s*)?(khong|chua|no|without|absence of|no evidence of|negative for)(?![a-z])/;
const SENTENCE_SPLIT = /[;!?\n]+|\.(?!\d)/;
const CONJ_SPLIT = /\s+(nhung|tuy nhien|ngoai ra|ngoai tru|but|however|except|apart from)\s+/;

interface Segment {
    text: string; // đã chuẩn hoá
    start: number; // vị trí trong câu chuẩn hoá
    /** Đoạn đứng sau liên từ đối lập ("nhưng", "tuy nhiên"...): phủ định phía trước KHÔNG còn hiệu lực. */
    afterContrast: boolean;
}

// Liên từ liệt kê: "không có A hay B / và C" -> tách thành các mục riêng nhưng KHÔNG ngắt phủ định.
const LIST_CONJ = /\s+(hay|hoac|va|or|and|nor)\s+/;

function splitSegments(sentence: string): Segment[] {
    const segs: Segment[] = [];
    let cursor = 0;
    for (const part of sentence.split(',')) {
        const partStart = cursor;
        cursor += part.length + 1;
        // 1) tách theo liên từ đối lập
        const contrastRe = new RegExp(CONJ_SPLIT.source, 'g');
        const pieces: { text: string; start: number; afterContrast: boolean }[] = [];
        let last = 0;
        let afterContrast = false;
        let m: RegExpExecArray | null;
        while ((m = contrastRe.exec(part))) {
            pieces.push({ text: part.slice(last, m.index), start: partStart + last, afterContrast });
            last = m.index + m[0].length;
            afterContrast = true;
        }
        pieces.push({ text: part.slice(last), start: partStart + last, afterContrast });
        // 2) mỗi đoạn tách tiếp theo liên từ liệt kê
        for (const pc of pieces) {
            const listRe = new RegExp(LIST_CONJ.source, 'g');
            let l = 0;
            let first = true;
            let lm: RegExpExecArray | null;
            while ((lm = listRe.exec(pc.text))) {
                segs.push({ text: pc.text.slice(l, lm.index), start: pc.start + l, afterContrast: first && pc.afterContrast });
                l = lm.index + lm[0].length;
                first = false;
            }
            segs.push({ text: pc.text.slice(l), start: pc.start + l, afterContrast: first && pc.afterContrast });
        }
    }
    return segs;
}

const tokenCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
const SEV_RANK: Record<NarrativeSeverity, number> = { medium: 1, high: 2, critical: 3 };

interface Hit {
    rule: NarrativeRule;
    index: number; // vị trí bắt đầu trong segment
    end: number; // vị trí kết thúc trong segment
}

function findHits(seg: string): Hit[] {
    const hits: Hit[] = [];
    for (const rule of NARRATIVE_RULES) {
        for (const p of rule.patterns) {
            const m = p.exec(seg);
            if (m) {
                hits.push({ rule, index: m.index, end: m.index + m[0].length });
                break;
            }
        }
    }
    return hits;
}

const NOT_EXCLUDED_G = new RegExp(NOT_EXCLUDED.source, 'g');
// Giữa cue phủ định và cụm từ mà có các từ này thì phủ định KHÔNG còn áp lên cụm từ ("dày không đều kèm huyết khối").
const BETWEEN_BREAKERS = /(?<![a-z])(kem|voi|nhung|but|with|trong khi|dong thoi)(?![a-z])/;
const MAX_NEG_DISTANCE_TOKENS = 7;
// Mệnh đề phủ định quá dài thì không còn "mang" phủ định sang mục danh sách kế tiếp.
const MAX_CARRY_SEGMENT_TOKENS = 9;

/** Cue phủ định gần nhất phía trước còn "với tới" cụm từ (giới hạn khoảng cách + không bị từ ngắt phạm vi chặn). */
function isNegatedBefore(pre: string): boolean {
    const cleaned = pre.replace(NOT_EXCLUDED_G, ' ');
    const re = new RegExp(NEG_CUE.source, 'g');
    let last: RegExpExecArray | null = null;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned))) last = m;
    if (!last) return false;
    const between = cleaned.slice(last.index + last[0].length);
    return tokenCount(between) <= MAX_NEG_DISTANCE_TOKENS && !BETWEEN_BREAKERS.test(between);
}

function scanText(text: string, field: NarrativeField): NarrativeFlag[] {
    if (!text || !text.trim()) return [];
    const { norm, map } = normalizeWithMap(text);
    const found = new Map<string, NarrativeFlag>();

    let offset = 0; // vị trí đầu câu trong `norm`
    for (const sentence of norm.split(SENTENCE_SPLIT)) {
        const sStart = offset;
        offset += sentence.length + 1;
        if (!sentence.trim()) continue;

        const origStart = map[Math.min(sStart, map.length - 1)] ?? 0;
        const origEnd = map[Math.min(sStart + sentence.length, map.length - 1)] ?? text.length;
        const excerpt = text.slice(origStart, Math.min(text.length, origEnd + 1)).trim().slice(0, 200);

        let negCarry = false;
        for (const seg of splitSegments(sentence)) {
            const hits = findHits(seg.text);
            if (AFFIRM_START.test(seg.text) || seg.afterContrast) negCarry = false;

            // đoạn ngắn bắt đầu bằng cụm từ = mục tiếp nối của danh sách ("không có A, B")
            const looksLikeListItem = tokenCount(seg.text) <= 6 && hits.some((h) => tokenCount(seg.text.slice(0, h.index)) <= 2);
            let segNegatedATerm = false;

            for (const hit of hits) {
                const pre = seg.text.slice(0, hit.index);
                const notExcluded = NOT_EXCLUDED.test(pre);
                const negDirect = isNegatedBefore(pre) || NEG_AFTER.test(seg.text.slice(hit.end));
                const negCarried = negCarry && looksLikeListItem && !AFFIRM_START.test(seg.text);
                if ((negDirect || negCarried) && !notExcluded) {
                    if (negDirect) segNegatedATerm = true;
                    continue;
                }

                const sentenceBefore = sentence.slice(0, seg.start + hit.index);
                const historical = HISTORICAL_CUE.test(sentenceBefore);
                const suspected = notExcluded || SUSPECT_CUE.test(pre);

                let severity = hit.rule.base;
                for (const esc of hit.rule.escalate ?? []) {
                    if (esc.pattern.test(sentence) && SEV_RANK[esc.to] > SEV_RANK[severity]) severity = esc.to;
                }
                if (historical) severity = 'medium';

                const flag: NarrativeFlag = {
                    code: hit.rule.code, label: hit.rule.label, severity, certainty: suspected ? 'suspected' : 'present', historical, field,
                    excerpt: excerpt || text.trim().slice(0, 200),
                };
                const prev = found.get(flag.code);
                if (!prev) found.set(flag.code, flag);
                else {
                    if (SEV_RANK[flag.severity] > SEV_RANK[prev.severity]) prev.severity = flag.severity;
                    if (flag.certainty === 'present') prev.certainty = 'present';
                    prev.historical = prev.historical && flag.historical;
                }
            }

            // phủ định "mang sang" đoạn kế tiếp khi đoạn này phủ định một cụm từ trong từ điển HOẶC mở đầu bằng cue phủ định
            if (segNegatedATerm || (CARRY_CUE_START.test(seg.text) && tokenCount(seg.text) <= MAX_CARRY_SEGMENT_TOKENS)) negCarry = true;
            else if (!(negCarry && looksLikeListItem)) negCarry = false;
        }
    }
    return [...found.values()];
}

export interface NarrativeInput {
    findings?: string | null;
    overallConclusion?: string | null;
}

/** Quét cả findings và overallConclusion; trả danh sách cờ đã gộp theo (field, code), mức cao nhất trước. */
export function scanNarrative(input: NarrativeInput): NarrativeFlag[] {
    const flags = [...scanText(input.findings ?? '', 'findings'), ...scanText(input.overallConclusion ?? '', 'overallConclusion')];
    return flags.sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity] || a.code.localeCompare(b.code));
}

/** Mức cần gửi thông báo khẩn cho bác sĩ (chỉnh ở đây nếu muốn bớt/thêm). 'medium' chỉ hiển thị, không thông báo. */
export const NARRATIVE_NOTIFY_SEVERITIES: readonly NarrativeSeverity[] = ['critical', 'high'];
