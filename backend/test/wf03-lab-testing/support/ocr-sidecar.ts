/** Giả lập dịch vụ OCR nội bộ (sidecar) ở ranh giới HTTP: /header, /table, /prepare. */
export interface Cell {
    text: string;
    confidence: number;
    bbox: [number, number, number, number];
}

export const cell = (text: string, x: number, y: number, confidence = 95): Cell => ({ text, confidence, bbox: [x, y, x + 180, y + 30] });
/** 1 hàng bảng: mỗi cột là 1 khung OCR riêng như sidecar thật trả về. */
export const row = (y: number, columns: string[], confidence = 95): Cell[] =>
    columns.map((text, i) => cell(text, 50 + i * 260, y, confidence));

export const headerCells = (name: string, birthYear: number): Cell[] => [
    { text: 'PHIẾU KẾT QUẢ XÉT NGHIỆM HUYẾT HỌC', confidence: 96, bbox: [50, 10, 900, 40] },
    { text: `Họ và tên: ${name}`, confidence: 96, bbox: [50, 60, 700, 90] },
    { text: `Năm sinh: ${birthYear}`, confidence: 96, bbox: [50, 110, 400, 140] },
];

export const tableCells = (rows: [string, string, string, string][], confidence = 95): Cell[] => [
    ...row(200, ['Tên xét nghiệm', 'Kết quả', 'Đơn vị', 'Khoảng tham chiếu']),
    ...rows.flatMap((columns, i) => row(260 + i * 60, columns, confidence)),
];

const IDENTITY = [
    [1, 0, 0],
    [0, 1, 0],
];

export function fakeSidecar(header: Cell[], table: Cell[]) {
    return jest.spyOn(global, 'fetch').mockImplementation(async (input: any) => {
        const path = new URL(String(input)).pathname;
        const body =
            path === '/header'
                ? { sessionId: 'sess-1', headerLines: header, toOriginal: IDENTITY }
                : { headerLines: header, tableLines: table, toOriginal: IDENTITY };
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
}
