import { normalizeUnit } from './text-normalize.util';

/**
 * Danh mục chỉ số máu mà OCR được phép điền = PANEL TIM MẠCH (13 chỉ số, khớp ResultParameter.parameterCode của BLOODFULL, seed 07-).
 * Mỗi chỉ số khai báo:
 *   - aliases: cách gọi trên phiếu (đã bỏ dấu, chữ thường) — tiếng Việt + viết tắt quốc tế;
 *   - units: đơn vị chấp nhận trên phiếu (kèm biến thể OCR hay gặp: 'µmol/L' bị đọc thành 'mol/L'/'pmol/L' — vô nghĩa cho creatinine nên ánh xạ về µmol/L) -> hệ số quy đổi sang đơn vị CHUẨN của hệ thống (ResultParameter.unit);
 *   - plausible: khoảng sinh lý khả dĩ (đơn vị chuẩn). NGOÀI khoảng này = lỗi đọc/nhập (không phải "bất thường lâm sàng");
 *     khoảng cố tình rất rộng để vẫn cho phép các giá trị nguy kịch thật (vd. Hb 3 g/dL, K 7.5 mmol/L).
 *   - decimals: số chữ số thập phân khi làm tròn giá trị đã QUY ĐỔI (giá trị không đổi đơn vị giữ nguyên như phiếu in).
 *
 * CK-MB và eGFR KHÔNG còn trong danh mục: phiếu VN in CK-MB bằng HOẠT ĐỘ (U/L, ≤24–25) chứ không phải khối lượng (ng/mL) — không quy đổi được;
 * eGFR là chỉ số TÍNH TOÁN, nhiều phiếu không in. Hai dòng này nằm trong IGNORED_ALIASES.
 * Hệ số quy đổi theo hằng số chuẩn: glucose 18.016 (mg/dL = mmol/L × 18.016) · creatinine 88.4 (µmol/L = mg/dL × 88.4) ·
 * cholesterol 38.67 · triglyceride 88.57 · BUN 2.801 (BUN mg/dL = urea mmol/L × 2.801) · NT-proBNP 8.457 (pg/mL = pmol/L × 8.457).
 */
export type BloodParamGroup = 'cbc' | 'chemistry' | 'electrolyte' | 'lipid' | 'cardiac';

export interface BloodParamSpec {
    code: string;
    group: BloodParamGroup;
    canonicalUnit: string;
    /** đơn vị trên phiếu (đã normalizeUnit) -> hệ số nhân sang đơn vị chuẩn. */
    units: Record<string, number>;
    plausible: [number, number];
    decimals: number;
    aliases: string[];
    /** Chỉ dùng cho URE: alias là BUN (mg/dL BUN) hay Urea (mmol/L hoặc mg/dL urea). */
    bunAliases?: string[];
    /** Chỉ số dạng % (công thức bạch cầu): bắt buộc đơn vị '%' — dòng số tuyệt đối (G/L) bị bỏ qua. */
    percentOnly?: boolean;
}

const u = (units: Record<string, number>): Record<string, number> =>
    Object.fromEntries(Object.entries(units).map(([k, v]) => [normalizeUnit(k), v]));

const COUNT_E9 = { '10^9/L': 1, 'G/L': 1, 'Giga/L': 1, 'K/uL': 1, '10^3/uL': 1, '10^3/mm3': 1, 'x10^3/uL': 1, '10^9/l': 1 };
const COUNT_E12 = { '10^12/L': 1, 'T/L': 1, 'Tera/L': 1, 'M/uL': 1, '10^6/uL': 1, '10^6/mm3': 1, 'x10^6/uL': 1 };
const PCT = { '%': 1 };

/** Toàn bộ chỉ số máu thường gặp trên phiếu VN; chỉ PANEL_CODES (xét nghiệm tim mạch) được điền, phần còn lại được nhận diện rồi BỎ QUA. */
const ALL_SPECS: BloodParamSpec[] = [
    { code: 'RBC', group: 'cbc', canonicalUnit: '10^12/L', units: u(COUNT_E12), plausible: [0.5, 9.5], decimals: 2,
      aliases: ['rbc', 'so luong hong cau', 'hong cau', 'red blood cell', 'red blood cells', 'sl hong cau', 'hong cau (rbc)'] },
    { code: 'HGB', group: 'cbc', canonicalUnit: 'g/dL', units: u({ 'g/dL': 1, 'g/L': 0.1, 'g/100mL': 1 }), plausible: [2, 25], decimals: 1,
      aliases: ['hgb', 'hb', 'hemoglobin', 'haemoglobin', 'huyet sac to', 'luong huyet sac to', 'nong do hemoglobin', 'luong hemoglobin'] },
    { code: 'HCT', group: 'cbc', canonicalUnit: '%', units: u({ ...PCT, 'L/L': 100 }), plausible: [8, 75], decimals: 1,
      aliases: ['hct', 'hematocrit', 'haematocrit', 'dung tich hong cau', 'the tich khoi hong cau', 'pcv', 'hematocrit (hct)'] },
    { code: 'MCV', group: 'cbc', canonicalUnit: 'fL', units: u({ fL: 1, 'um3': 1, 'u^3': 1 }), plausible: [40, 160], decimals: 1,
      aliases: ['mcv', 'the tich trung binh hong cau', 'the tich trung binh hc', 'mean corpuscular volume', 'the tich tb hong cau'] },
    { code: 'MCH', group: 'cbc', canonicalUnit: 'pg', units: u({ pg: 1 }), plausible: [10, 55], decimals: 1,
      aliases: ['mch', 'luong hb trung binh', 'luong huyet sac to trung binh', 'so luong hb trung binh hong cau', 'luong hemoglobin trung binh', 'luong hb tb hong cau'] },
    { code: 'MCHC', group: 'cbc', canonicalUnit: 'g/dL', units: u({ 'g/dL': 1, 'g/L': 0.1 }), plausible: [20, 45], decimals: 1,
      aliases: ['mchc', 'nong do hb trung binh', 'nong do huyet sac to trung binh', 'nong do hemoglobin trung binh', 'nong do hb tb hong cau'] },
    { code: 'RDW', group: 'cbc', canonicalUnit: '%', units: u(PCT), plausible: [8, 40], decimals: 1,
      aliases: ['rdw', 'rdw-cv', 'rdw cv', 'rdw_cv', 'do phan bo kich thuoc hong cau', 'do phan bo hong cau', 'do phan bo kich thuoc hc'] },
    { code: 'WBC', group: 'cbc', canonicalUnit: '10^9/L', units: u({ ...COUNT_E9, '/uL': 0.001, '/mm3': 0.001 }), plausible: [0.1, 500], decimals: 2,
      aliases: ['wbc', 'so luong bach cau', 'bach cau', 'white blood cell', 'white blood cells', 'sl bach cau', 'bach cau (wbc)'] },
    { code: 'NEUT', group: 'cbc', canonicalUnit: '%', units: u(PCT), plausible: [0, 100], decimals: 1, percentOnly: true,
      aliases: ['neut%', 'neu%', 'neutrophil%', 'neutrophils%', 'neut', 'neu', 'neutrophil', 'neutrophils', 'bach cau trung tinh', 'trung tinh', 'bc trung tinh', 'bach cau da nhan trung tinh', 'bach cau trung tinh (neut%)'] },
    { code: 'LYMPH', group: 'cbc', canonicalUnit: '%', units: u(PCT), plausible: [0, 100], decimals: 1, percentOnly: true,
      aliases: ['lymph%', 'lym%', 'lymph', 'lym', 'lymphocyte', 'lymphocytes', 'lymphocyte%', 'bach cau lympho', 'lympho', 'bc lympho', 'lympho bao'] },
    { code: 'MONO', group: 'cbc', canonicalUnit: '%', units: u(PCT), plausible: [0, 100], decimals: 1, percentOnly: true,
      aliases: ['mono%', 'mono', 'mon%', 'monocyte', 'monocytes', 'monocyte%', 'bach cau mono', 'bach cau don nhan', 'bc mono'] },
    { code: 'EOS', group: 'cbc', canonicalUnit: '%', units: u(PCT), plausible: [0, 100], decimals: 1, percentOnly: true,
      aliases: ['eos%', 'eos', 'eo%', 'eosinophil', 'eosinophils', 'eosinophil%', 'bach cau ua acid', 'bach cau ai toan', 'bach cau ua axit', 'bc ua acid', 'bach cau a-xit'] },
    { code: 'BASO', group: 'cbc', canonicalUnit: '%', units: u(PCT), plausible: [0, 100], decimals: 1, percentOnly: true,
      aliases: ['baso%', 'baso', 'ba%', 'basophil', 'basophils', 'basophil%', 'bach cau ua base', 'bach cau ai kiem', 'bach cau ua bazo', 'bach cau ua kiem', 'bc ua base'] },
    { code: 'PLT', group: 'cbc', canonicalUnit: '10^9/L', units: u({ ...COUNT_E9, '/uL': 0.001, '/mm3': 0.001 }), plausible: [1, 2500], decimals: 0,
      aliases: ['plt', 'so luong tieu cau', 'tieu cau', 'platelet', 'platelets', 'sl tieu cau', 'tieu cau (plt)'] },
    { code: 'MPV', group: 'cbc', canonicalUnit: 'fL', units: u({ fL: 1, 'um3': 1 }), plausible: [3, 20], decimals: 1,
      aliases: ['mpv', 'the tich trung binh tieu cau', 'the tich tieu cau trung binh', 'mean platelet volume', 'the tich tb tieu cau'] },

    { code: 'GLU', group: 'chemistry', canonicalUnit: 'mg/dL', units: u({ 'mg/dL': 1, 'mmol/L': 18.016, 'mg%': 1 }), plausible: [10, 1500], decimals: 0,
      aliases: ['glu', 'glucose', 'glucose mau', 'glucose (luc doi)', 'glucose luc doi', 'glucose mau luc doi', 'duong huyet', 'duong mau', 'duong huyet luc doi', 'glucoza', 'glucose (mau)'] },
    { code: 'URE', group: 'chemistry', canonicalUnit: 'mg/dL', units: u({ 'mmol/L': 2.801, 'mg/dL': 1 }), plausible: [1, 400], decimals: 1,
      aliases: ['ure', 'urea', 'ure mau', 'urea mau', 'ure (mau)', 'bun', 'blood urea nitrogen', 'urea nitrogen'],
      bunAliases: ['bun', 'blood urea nitrogen', 'urea nitrogen'] },
    { code: 'CREA', group: 'chemistry', canonicalUnit: 'mg/dL', units: u({ 'mg/dL': 1, 'umol/L': 1 / 88.4, 'mol/L': 1 / 88.4, 'pmol/L': 1 / 88.4, 'imol/L': 1 / 88.4, 'mmol/L': 1000 / 88.4 }), plausible: [0.1, 30], decimals: 2,
      aliases: ['crea', 'creatinin', 'creatinine', 'creatinin mau', 'creatinine mau', 'creatinin (mau)'] },

    { code: 'NA', group: 'electrolyte', canonicalUnit: 'mmol/L', units: u({ 'mmol/L': 1, 'mEq/L': 1 }), plausible: [90, 190], decimals: 0,
      aliases: ['na+', 'na', 'ion na', 'natri', 'sodium', 'natri mau', 'natri (na+)'] },
    { code: 'K', group: 'electrolyte', canonicalUnit: 'mmol/L', units: u({ 'mmol/L': 1, 'mEq/L': 1 }), plausible: [1.5, 9.5], decimals: 1,
      aliases: ['k+', 'ion k', 'kali', 'potassium', 'kali mau', 'kali (k+)'] },
    { code: 'CL', group: 'electrolyte', canonicalUnit: 'mmol/L', units: u({ 'mmol/L': 1, 'mEq/L': 1 }), plausible: [60, 140], decimals: 0,
      aliases: ['cl-', 'cl', 'ion cl', 'ci-', 'clo', 'clorua', 'chloride', 'clorid', 'clo mau', 'clo (cl-)'] },

    { code: 'TC', group: 'lipid', canonicalUnit: 'mg/dL', units: u({ 'mg/dL': 1, 'mmol/L': 38.67 }), plausible: [30, 1000], decimals: 0,
      aliases: ['tc', 'cholesterol', 'cholesterol toan phan', 'cholesterol tp', 'total cholesterol', 'cholesterol total', 'chol', 'cholesterol (tp)'] },
    { code: 'LDLC', group: 'lipid', canonicalUnit: 'mg/dL', units: u({ 'mg/dL': 1, 'mmol/L': 38.67 }), plausible: [5, 800], decimals: 0,
      aliases: ['ldl-cho', 'ldl- cho', 'ldl cho', 'ldl-c', 'ldl c', 'ldl', 'ldl-cholesterol', 'ldl cholesterol', 'cholesterol ldl', 'ldlc', 'ldl-chol', 'ldl-cholesterol (tinh toan)'] },
    { code: 'HDLC', group: 'lipid', canonicalUnit: 'mg/dL', units: u({ 'mg/dL': 1, 'mmol/L': 38.67 }), plausible: [5, 200], decimals: 0,
      aliases: ['hdl-cho', 'hdl- cho', 'hdl cho', 'hdl-c', 'hdl c', 'hdl', 'hdl-cholesterol', 'hdl cholesterol', 'cholesterol hdl', 'hdlc', 'hdl-chol'] },
    { code: 'TG', group: 'lipid', canonicalUnit: 'mg/dL', units: u({ 'mg/dL': 1, 'mmol/L': 88.57 }), plausible: [10, 10000], decimals: 0,
      aliases: ['tg', 'triglycerid', 'triglyceride', 'triglycerides', 'trigly', 'triglycerid mau', 'triglyceride mau'] },

    { code: 'HSTNT', group: 'cardiac', canonicalUnit: 'ng/L', units: u({ 'ng/L': 1, 'pg/mL': 1, 'ng/mL': 1000, 'ug/L': 1000 }), plausible: [0.5, 50000], decimals: 1,
      aliases: ['hs-troponin t', 'hs troponin t', 'hs-tnt', 'hstnt', 'hs-ctnt', 'troponin t hs', 'troponin t', 'tnt hs', 'troponin t-hs', 'hs-troponin-t', 'troponin t high sensitive', 'high sensitive troponin t', 'hs cardiac troponin t', 'hs-troponin t (hs-tnt)', 'troponin-t hs', 'troponin t hs (roche)'] },
    { code: 'NTPROBNP', group: 'cardiac', canonicalUnit: 'pg/mL', units: u({ 'pg/mL': 1, 'ng/L': 1, 'ng/mL': 1000, 'pmol/L': 8.457, 'ng/dL': 10 }), plausible: [5, 70000], decimals: 0,
      aliases: ['nt-probnp', 'nt probnp', 'ntprobnp', 'nt-pro bnp', 'nt pro bnp', 'nt-pro-bnp', 'probnp', 'pro-bnp', 'pro bnp'] },
];

/** Panel xét nghiệm máu cho khám TIM MẠCH — phải khớp seed 07 (BLOODFULL, isActive). */
export const PANEL_CODES = ['HSTNT', 'NTPROBNP', 'TC', 'LDLC', 'HDLC', 'TG', 'GLU', 'CREA', 'NA', 'K', 'HGB', 'WBC', 'PLT'] as const;

export const BLOOD_PARAM_SPECS: BloodParamSpec[] = ALL_SPECS.filter((s) => (PANEL_CODES as readonly string[]).includes(s.code));
const OFF_PANEL_ALIASES: string[] = ALL_SPECS.filter((s) => !(PANEL_CODES as readonly string[]).includes(s.code)).flatMap((s) => s.aliases);

export const BLOOD_PARAM_BY_CODE = new Map(BLOOD_PARAM_SPECS.map((s) => [s.code, s]));

/**
 * Dòng PHIẾU nhưng KHÔNG thuộc danh mục hệ thống -> bỏ qua có chủ đích (không điền, không báo lỗi chỉ số lạ):
 * số tuyệt đối bạch cầu (NEUT#...), RDW-SD, PDW, P-LCR, PCT, Troponin I (khác xét nghiệm hs-TnT — KHÔNG được ghi nhầm vào hs-TnT),
 * BNP đơn thuần (khác NT-proBNP), CK tổng, AST/ALT...
 */
export const IGNORED_ALIASES: string[] = [
    ...OFF_PANEL_ALIASES, // RBC, Hct, MCV, MCH, MCHC, RDW, công thức BC %, MPV, Ure, Cl-… (ngoài panel tim mạch)
    'rdw-sd', 'rdw sd', 'rdw_sd', 'pdw', 'p-lcr', 'plcr', 'pct', 'neut#', 'neu#', 'lymph#', 'lym#', 'mono#', 'eos#', 'eo#', 'baso#', 'ba#',
    'ck-mb', 'ckmb', 'ck mb', 'egfr', 'gfr', 'mdrd', 'troponin i', 'hs-troponin i', 'troponin-i hs', 'hs troponin i', 'hs-tni', 'tni', 'bnp', 'ck', 'ck-nac', 'ast', 'got', 'alt', 'gpt', 'hba1c', 'crp', 'hs-crp',
    'calci', 'calcium', 'calci ion hoa', 'magie', 'hco3', 'anion gap', 'acid uric', 'uric acid', 'ldh', 'albumin', 'protein', 'bilirubin', 'ggt', 'inr', 'pt', 'aptt', 'fibrinogen', 'd-dimer', 'ferritin',
];

/** Từ khoá nhận diện PHIẾU xét nghiệm (đã bỏ dấu) — cần >= 2 từ khoá khác nhau. */
export const SHEET_KEYWORDS: string[] = [
    'phieu ket qua', 'ket qua xet nghiem', 'xet nghiem', 'phieu xet nghiem', 'ket qua', 'don vi', 'khoang tham chieu', 'tri so binh thuong',
    'binh thuong', 'tham chieu', 'huyet hoc', 'sinh hoa', 'mien dich', 'tong phan tich te bao mau', 'te bao mau ngoai vi', 'dien giai',
    'laboratory', 'lab report', 'test result', 'reference range', 'reference', 'result', 'unit', 'khoa xet nghiem', 'ho ten', 'benh nhan',
    'patient', 'ngay lay mau', 'mau benh pham', 'ma so mau', 'specimen',
];

/** Mốc kết thúc bảng kết quả (chữ ký / ghi chú) — dùng để "khoanh vùng" bảng. */
export const TABLE_END_MARKERS: string[] = [
    'ghi chu', 'truong khoa', 'bac si', 'nguoi thuc hien', 'ky ten', 'ky xac nhan', 'duyet ket qua', 'ket qua chi co gia tri', 'nhan vien',
    'ktv', 'validated by', 'approved by', 'note:', 'comment', 'luu y',
];
