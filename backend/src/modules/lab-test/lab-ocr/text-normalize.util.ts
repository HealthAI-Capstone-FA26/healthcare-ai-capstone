/**
 * Tiện ích chuẩn hoá văn bản OCR (tiếng Việt có dấu, nhiễu ký tự) — thuần hàm, không phụ thuộc Nest/Prisma
 * để unit test được độc lập.
 */

/** Bỏ dấu tiếng Việt, hạ chữ thường, gom khoảng trắng, đồng nhất dấu gạch. Dùng để so khớp tên chỉ số/từ khoá. */
export function normalizeText(input: string): string {
    return input
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[¹²³⁴*†‡]/g, ' ') // chú thích/footnote sau tên xét nghiệm: "Triglycerides¹"
        .replace(/[,;](?!\d)/g, ' ') // "Cholesterol, Total"; KHÔNG đụng dấu thập phân "3,9"
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'd')
        .toLowerCase()
        .replace(/[–—−]/g, '-')
        .replace(/[|¦]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Chuẩn hoá đơn vị: '×10^9/L' | 'x10*9/l' | '10E9/L' -> '10^9/l'; 'µmol/L' -> 'umol/l'; 'mL/min/1.73m²' -> 'ml/min/1.73m2'. */
export function normalizeUnit(input: string): string {
    return input
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[µμ]/g, 'u')
        .replace(/\s+/g, '')
        .replace(/²/g, '2')
        .replace(/[×]/g, 'x')
        .replace(/\*/g, '^')
        .replace(/^x(?=10)/, '')
        .replace(/10e(\d)/g, '10^$1')
        .replace(/^[(\[]+|[)\]]+$/g, '')
        .replace(/[.,;:]+$/, '');
}

export function levenshtein(a: string, b: string): number {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        for (let j = 1; j <= b.length; j++) {
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        prev = cur;
    }
    return prev[b.length];
}

/**
 * Đọc số từ chuỗi OCR: chấp nhận dấu thập phân '.' hoặc ','; nếu có cả hai thì dấu xuất hiện CUỐI là thập phân.
 * Trả null nếu không phải số hợp lệ. KHÔNG đoán số bị mất dấu thập phân — việc đó thuộc validator (đối chiếu khoảng tham chiếu).
 */
export function parseDecimal(raw: string): number | null {
    let s = raw.trim().replace(/\s+/g, '');
    if (!/^\d[\d.,]*$/.test(s)) return null;
    const lastDot = s.lastIndexOf('.');
    const lastComma = s.lastIndexOf(',');
    if (lastDot >= 0 && lastComma >= 0) {
        const dec = Math.max(lastDot, lastComma) === lastDot ? '.' : ',';
        const thou = dec === '.' ? ',' : '.';
        s = s.split(thou).join('').replace(dec, '.');
    } else if (lastComma >= 0) {
        if ((s.match(/,/g) ?? []).length > 1) return null;
        s = s.replace(',', '.');
    } else if ((s.match(/\./g) ?? []).length > 1) {
        return null;
    }
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
}

export function roundTo(n: number, decimals: number): number {
    const f = 10 ** decimals;
    return Math.round((n + Number.EPSILON) * f) / f;
}

export function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
