/**
 * Sinh ảnh PHIẾU KẾT QUẢ XÉT NGHIỆM MÁU (dữ liệu giả) để thử OCR của WF-03.
 * Đơn vị và ngưỡng tham chiếu KHÔNG chép tay: lấy bằng cách chạy chính seed 07 và 20 với Prisma giả,
 * nên seed đổi thì phiếu đổi theo. In đúng 13 chỉ số OCR nhận diện được (PANEL_CODES).
 */
import sharp = require('sharp');
import { seedResultParameters } from '../../../prisma/seeds/07-result-parameter.seed';
import { seedResultParameterThresholds } from '../../../prisma/seeds/20-result-parameter-threshold.seed';
import { BLOOD_PARAM_BY_CODE, PANEL_CODES } from '../../../src/modules/lab-test/lab-ocr/blood-parameter.catalog';

export type Gender = 'male' | 'female';
export type Scenario = 'normal' | 'abnormal' | 'critical';
export type PanelCode = (typeof PANEL_CODES)[number];

export interface LabSheetOptions {
    fullName: string;
    gender: Gender;
    birthYear: number;
    /** yyyy-mm-dd, mặc định hôm nay. Tuổi dùng để chọn ngưỡng = năm lấy mẫu - năm sinh. */
    sampleDate?: string;
    scenario?: Scenario;
    /** Ép giá trị cụ thể cho 1 số chỉ số. */
    values?: Partial<Record<PanelCode, number>>;
    /** Cùng seed -> cùng số liệu. */
    seed?: number;
}

export interface ThresholdBand {
    riskLevel: 'normal' | 'low' | 'medium' | 'high' | 'critical';
    rangeMin: number | null;
    rangeMax: number | null;
    gender: Gender | null;
    ageMin: number;
    ageMax: number;
}

export interface LabSheetRow {
    code: PanelCode;
    label: string;
    value: number;
    valueText: string;
    unit: string;
    referenceText: string;
    referenceMin: number | null;
    referenceMax: number | null;
    flag: 'H' | 'L' | null;
    riskLevel: ThresholdBand['riskLevel'];
}

export interface LabSheet {
    fullName: string;
    gender: Gender;
    birthYear: number;
    age: number;
    sampleDate: string;
    rows: LabSheetRow[];
}

const LABELS: Record<PanelCode, string> = {
    WBC: 'Bạch cầu (WBC)',
    HGB: 'Hemoglobin (HGB)',
    PLT: 'Tiểu cầu (PLT)',
    GLU: 'Glucose',
    CREA: 'Creatinine',
    NA: 'Natri (Na+)',
    K: 'Kali (K+)',
    TC: 'Cholesterol toàn phần',
    LDLC: 'LDL-C',
    HDLC: 'HDL-C',
    TG: 'Triglyceride',
    HSTNT: 'hs-Troponin T',
    NTPROBNP: 'NT-proBNP',
};
const ORDER = Object.keys(LABELS) as PanelCode[];

interface SeedCatalog {
    units: Map<string, string>;
    bands: Map<string, ThresholdBand[]>;
}
let cache: Promise<SeedCatalog> | undefined;

/** Chạy seed 07 + 20 trên Prisma giả (không cần DB) và giữ lại phần của BLOODFULL. */
export function loadSeedCatalog(): Promise<SeedCatalog> {
    return (cache ??= (async () => {
        const units = new Map<string, string>();
        const parameters: any[] = [];
        const thresholds: any[] = [];
        const prisma: any = {
            serviceCatalog: {
                findMany: async () => ['BLOODFULL', 'TTE', 'CXRPA'].map((code) => ({ serviceCode: code, serviceId: code })),
            },
            resultParameter: {
                upsert: async ({ create }: any) => {
                    const parameterId = `${create.serviceId}:${create.parameterCode}`;
                    parameters.push({ ...create, parameterId, service: { serviceCode: create.serviceId } });
                    if (create.serviceId === 'BLOODFULL') units.set(create.parameterCode, create.unit);
                },
                updateMany: async () => ({ count: 0 }),
                count: async () => parameters.length,
                findMany: async () => parameters,
            },
            resultParameterThreshold: {
                deleteMany: async () => ({ count: 0 }),
                updateMany: async () => ({ count: 0 }),
                createMany: async ({ data }: any) => thresholds.push(...data),
                count: async () => thresholds.length,
            },
            $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
        };

        const log = console.log;
        console.log = () => undefined; // seed có in tiến trình
        try {
            await seedResultParameters(prisma);
            await seedResultParameterThresholds(prisma);
        } finally {
            console.log = log;
        }

        const bands = new Map<string, ThresholdBand[]>();
        for (const row of thresholds) {
            const [serviceCode, code] = String(row.parameterId).split(':');
            if (serviceCode !== 'BLOODFULL') continue;
            bands.set(code, [...(bands.get(code) ?? []), row]);
        }
        return { units, bands };
    })());
}

/** Các dải ngưỡng của seed áp dụng cho (chỉ số, giới, tuổi), sắp tăng dần. Dòng đúng giới được ưu tiên. */
export async function seedBands(code: PanelCode, gender: Gender, age: number): Promise<ThresholdBand[]> {
    const { bands } = await loadSeedCatalog();
    const inAge = (bands.get(code) ?? []).filter((b) => age >= b.ageMin && age <= b.ageMax);
    const sameGender = inAge.filter((b) => b.gender === gender);
    const rows = sameGender.length ? sameGender : inAge.filter((b) => b.gender === null);
    return rows.sort((a, b) => (a.rangeMin ?? -Infinity) - (b.rangeMin ?? -Infinity));
}

function random(seed: number) {
    let state = seed >>> 0 || 1;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 2 ** 32;
    };
}

const decimalsOf = (bands: ThresholdBand[]) =>
    Math.max(0, ...bands.flatMap((b) => [b.rangeMin, b.rangeMax]).map((n) => (n === null ? 0 : (String(n).split('.')[1]?.length ?? 0))));

/** Chọn 1 giá trị nằm trong dải; đầu hở được chặn để số trông thực tế. */
function pickValue(code: PanelCode, band: ThresholdBand, decimals: number, rnd: () => number): number {
    const [plausibleMin, plausibleMax] = BLOOD_PARAM_BY_CODE.get(code)!.plausible;
    const min = band.rangeMin ?? Math.max(plausibleMin, (band.rangeMax ?? 0) * 0.6);
    const max = band.rangeMax ?? Math.min(plausibleMax, min * 1.15); // quá cao sẽ bị backend nghi mất dấu thập phân
    const factor = 10 ** decimals;
    const lo = Math.ceil(min * factor);
    const hi = Math.floor(max * factor);
    return Math.min(hi, lo + Math.floor(rnd() * (hi - lo + 1))) / factor;
}

/** Chỉ số được đẩy ra ngoài ngưỡng theo kịch bản. */
const OFF_NORMAL: Record<Scenario, PanelCode[]> = {
    normal: [],
    abnormal: ['HGB', 'GLU', 'LDLC', 'NTPROBNP'],
    critical: ['K', 'HSTNT', 'TG', 'NTPROBNP'], // không dùng GLU: >= 501 bị backend nghi mất dấu thập phân
};

export async function buildLabSheet(options: LabSheetOptions): Promise<LabSheet> {
    const { fullName, gender, birthYear, scenario = 'normal', values = {} } = options;
    const sampleDate = options.sampleDate ?? new Date().toISOString().slice(0, 10);
    const age = Number(sampleDate.slice(0, 4)) - birthYear;
    if (!fullName.trim()) throw new Error('Thiếu họ tên');
    if (gender !== 'male' && gender !== 'female') throw new Error("Giới tính phải là 'male' hoặc 'female'");
    if (!(age >= 18 && age <= 120)) throw new Error(`Seed chỉ có đủ ngưỡng 13 chỉ số cho người 18-120 tuổi (tuổi hiện tại: ${age})`);

    const { units } = await loadSeedCatalog();
    const rnd = random(options.seed ?? 1);
    const rows: LabSheetRow[] = [];

    for (const code of ORDER) {
        const bands = await seedBands(code, gender, age);
        const normal = bands.find((b) => b.riskLevel === 'normal');
        if (!normal) throw new Error(`Seed thiếu ngưỡng normal cho ${code} (${gender}, ${age} tuổi)`);
        const decimals = decimalsOf(bands);

        let target = normal;
        if (OFF_NORMAL[scenario].includes(code)) {
            const others = bands.filter((b) => b !== normal);
            // critical: ưu tiên dải critical phía cao; abnormal: dải đầu tiên không phải critical
            const wanted =
                scenario === 'critical'
                    ? [...others].reverse().find((b) => b.riskLevel === 'critical')
                    : (others.find((b) => b.riskLevel !== 'critical' && (b.rangeMin ?? -Infinity) > (normal.rangeMin ?? -Infinity)) ??
                      others.find((b) => b.riskLevel !== 'critical'));
            target = wanted ?? others[others.length - 1] ?? normal;
        }

        const value = values[code] ?? pickValue(code, target, decimals, rnd);
        const band = bands.find((b) => (b.rangeMin === null || value >= b.rangeMin) && (b.rangeMax === null || value <= b.rangeMax));
        const { rangeMin: lo, rangeMax: hi } = normal;
        const show = (n: number) => n.toFixed(decimals);

        rows.push({
            code,
            label: LABELS[code],
            value,
            valueText: show(value),
            unit: units.get(code)!,
            referenceText: lo !== null && hi !== null ? `${show(lo)} - ${show(hi)}` : hi !== null ? `<= ${show(hi)}` : `>= ${show(lo!)}`,
            referenceMin: lo,
            referenceMax: hi,
            flag: hi !== null && value > hi ? 'H' : lo !== null && value < lo ? 'L' : null,
            riskLevel: band?.riskLevel ?? 'normal',
        });
    }

    return { fullName, gender, birthYear, age, sampleDate, rows };
}

const escapeXml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * standard  : phiếu bệnh viện 1 bảng, cột Kết quả đứng TRƯỚC giá trị bình thường -> app đọc được.
 * two-column: phiếu 2 cột, giá trị bình thường đứng trước Kết quả (mẫu giấy phổ biến) -> backend hiện ĐỌC SAI.
 */
export type SheetLayout = 'standard' | 'two-column';

const PAGE_WIDTH = 1600;

export function renderLabSheetSvg(sheet: LabSheet, layout: SheetLayout = 'standard'): string {
    const [year, month, day] = sheet.sampleDate.split('-');
    const out: string[] = [];
    const text = (x: number, y: number, content: string, size = 28, extra = '') =>
        out.push(`<text x="${x}" y="${y}" font-size="${size}" ${extra}>${escapeXml(content)}</text>`);
    const center = (x: number, y: number, content: string, size = 28, bold = false) =>
        text(x, y, content, size, `text-anchor="middle"${bold ? ' font-weight="bold"' : ''}`);
    const line = (x1: number, y1: number, x2: number, y2: number) =>
        out.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#000" stroke-width="2"/>`);
    const box = (x: number, y: number, w: number, h: number) =>
        out.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#000" stroke-width="2"/>`);

    // ── Đầu phiếu (bệnh viện hư cấu) ──
    out.push('<circle cx="150" cy="130" r="55" fill="none" stroke="#000" stroke-width="4"/>');
    out.push('<path d="M135 95h30v20h20v30h-20v20h-30v-20h-20v-30h20z" fill="#000"/>');
    center(470, 90, 'SỞ Y TẾ TỈNH MẪU', 28, true);
    center(470, 135, 'BỆNH VIỆN ĐA KHOA MẪU', 28, true);
    center(470, 180, 'KHOA XÉT NGHIỆM', 28, true);
    center(1010, 115, 'PHIẾU XÉT NGHIỆM', 40, true);
    center(1010, 165, 'HUYẾT HỌC - SINH HÓA', 30, true);
    text(1300, 100, 'MS: 27/BV-01', 26);
    text(1300, 145, 'Số: ....................', 26);
    text(830, 225, 'Thường');
    box(945, 202, 28, 28);
    text(945, 225, '✓', 26);
    text(1070, 225, 'Cấp cứu');
    box(1195, 202, 28, 28);

    // ── Thông tin người bệnh ──
    text(80, 295, `Họ tên người bệnh: ${sheet.fullName.toLocaleUpperCase('vi-VN')}`, 30, 'font-weight="bold"');
    text(1000, 295, `Tuổi: ${sheet.age}`);
    text(1300, 295, `Giới: ${sheet.gender === 'male' ? 'Nam' : 'Nữ'}`);
    text(80, 345, `Năm sinh: ${sheet.birthYear}`);
    text(1000, 345, `Ngày lấy mẫu: ${day}/${month}/${year}`);
    text(80, 395, 'Địa chỉ: ..................................................................');
    text(1000, 395, 'Số thẻ BHYT:');
    [1200, 1256, 1312, 1368].forEach((x) => box(x, 370, 56, 34));
    box(1424, 370, 100, 34);
    text(80, 445, 'Khoa: Nội Tim mạch');
    text(1000, 445, 'Buồng: ..........');
    text(1300, 445, 'Giường: ..........');
    text(80, 495, 'Chẩn đoán: Theo dõi bệnh lý tim mạch');

    // ── Bảng kết quả ──
    const top = 530;
    const headerHeight = 90;
    const rowHeight = 60;
    const twoColumn = layout === 'two-column';
    const rowCount = twoColumn ? Math.ceil(sheet.rows.length / 2) : sheet.rows.length;
    const bottom = top + headerHeight + rowCount * rowHeight;
    const edges = twoColumn ? [60, 330, 640, 800, 1070, 1380, 1540] : [60, 620, 830, 1070, 1540];
    const titles = twoColumn
        ? ['Tên xét nghiệm', 'Giá trị bình thường', 'Kết quả', 'Tên xét nghiệm', 'Giá trị bình thường', 'Kết quả']
        : ['Tên xét nghiệm', 'Kết quả', 'Đơn vị', 'Giá trị bình thường'];

    edges.forEach((x) => line(x, top, x, bottom));
    for (let i = 0; i <= rowCount; i++) line(60, top + headerHeight + i * rowHeight, 1540, top + headerHeight + i * rowHeight);
    line(60, top, 1540, top);
    titles.forEach((title, i) => center((edges[i] + edges[i + 1]) / 2, top + 55, title, 28, true));

    sheet.rows.forEach((r, i) => {
        const y = top + headerHeight + (i % rowCount) * rowHeight + 40;
        const result = r.flag ? `${r.valueText} ${r.flag}` : r.valueText;
        const cells = twoColumn ? [r.label, `${r.referenceText} ${r.unit}`, result] : [r.label, result, r.unit, r.referenceText];
        const offset = twoColumn && i >= rowCount ? 3 : 0;
        const resultColumn = twoColumn ? 2 : 1;
        cells.forEach((cell, c) => {
            const bold = c === resultColumn && r.flag ? 'font-weight="bold"' : '';
            const x = edges[offset + c] + 14;
            if (!twoColumn && c === resultColumn && r.flag) {
                // cờ H/L in tách xa giá trị: in sát thì OCR đọc dính "55H"
                text(x, y, r.valueText, 34, bold);
                text(x + 140, y, r.flag, 34, bold);
            } else text(x, y, cell, twoColumn ? 25 : c === resultColumn ? 34 : 28, bold); // số kết quả to hơn để OCR không rơi dấu chấm
        });
    });

    // ── Chữ ký ──
    const sign = bottom + 20;
    box(60, sign, 740, 300);
    box(800, sign, 740, 300);
    (
        [
            [430, 'BÁC SĨ ĐIỀU TRỊ'],
            [1170, 'TRƯỞNG KHOA XÉT NGHIỆM'],
        ] as const
    ).forEach(([x, role]) => {
        center(x, sign + 45, 'Ngày ...... tháng ...... năm ........', 26);
        center(x, sign + 85, role, 26, true);
        center(x, sign + 270, 'Họ tên ........................................', 26);
    });
    text(60, sign + 340, 'Dữ liệu giả lập - chỉ dùng để kiểm thử', 20);

    return [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${PAGE_WIDTH}" height="${sign + 370}" font-family="'Times New Roman', 'DejaVu Serif', serif" fill="#000">`,
        '<rect width="100%" height="100%" fill="#fff"/>',
        ...out,
        '</svg>',
    ].join('');
}

export async function generateLabSheetImage(options: LabSheetOptions & { layout?: SheetLayout }): Promise<{ sheet: LabSheet; png: Buffer }> {
    const sheet = await buildLabSheet(options);
    return { sheet, png: await sharp(Buffer.from(renderLabSheetSvg(sheet, options.layout))).png().toBuffer() };
}
