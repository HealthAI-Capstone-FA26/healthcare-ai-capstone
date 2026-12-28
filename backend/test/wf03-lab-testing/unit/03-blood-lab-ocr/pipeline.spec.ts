/**
 * WF-03 · OCR phiếu máu — ghép ô OCR thành hàng, lọc giá trị mờ, quy toạ độ, gọi sidecar.
 */
import { GatewayTimeoutException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { prepareSheet, prepareTable } from '../../../../src/modules/lab-test/lab-ocr/pipeline/step1-prepare.client';
import { extractLocalRows } from '../../../../src/modules/lab-test/lab-ocr/pipeline/step3-local.extractor';
import { checkClinical, toOriginalBox, toParsedSheet } from '../../../../src/modules/lab-test/lab-ocr/pipeline/step4-clinical.check';
import { cell, row } from '../../support/ocr-sidecar';

const nobody = { name: null, dateOfBirthYear: null, dateOfBirthFull: null, gender: null };
const extracted = (over: Record<string, unknown>) => ({
    parameterCode: 'PLT', rawName: 'PLT', valueText: '250', unit: '10^9/L', referenceText: '150 - 400', flag: 'NONE' as const,
    confidence: 95, bbox: { x0: 0, y0: 0, x1: 1, y1: 1 }, ...over,
});

describe('WF-03 / Blood OCR — extractLocalRows', () => {
    it('gom các ô cùng hàng (thứ tự bất kỳ) thành 1 chỉ số', () => {
        const cells = [...row(100, ['HGB', '11.2', 'g/dL', '13.0 - 17.0']), ...row(160, ['PLT', '250', '10^9/L', '150 - 400'])];
        const rows = extractLocalRows(cells.reverse());
        expect(rows.map((r) => [r.parameterCode, r.valueText, r.unit])).toEqual([
            ['HGB', '11.2', 'g/dL'],
            ['PLT', '250', '10^9/L'],
        ]);
    });

    it('cờ H/L nằm ở cột riêng vẫn gắn đúng vào giá trị', () => {
        const cells = [cell('HGB', 50, 100), cell('L', 900, 100), cell('11.2', 300, 100), cell('g/dL', 560, 100)];
        expect(extractLocalRows(cells)[0]).toMatchObject({ valueText: '11.2', flag: 'L' });
    });
});

describe('WF-03 / Blood OCR — step4', () => {
    it('giá trị độ tin cậy < 70 không được tự điền, được liệt kê cho KTV', () => {
        const { parsed, unconfirmed } = toParsedSheet([extracted({ confidence: 69 })], nobody, [], []);
        expect(parsed.fields).toHaveLength(0);
        const result = checkClinical(parsed, unconfirmed, {
            patient: { fullName: null, dateOfBirth: null, gender: null }, normalBands: new Map(), ocrAvgConfidence: 90, imageUsedByOtherTask: false,
        });
        expect(result.issues[0]).toMatchObject({ code: 'UNCONFIRMED_VALUES_OMITTED' });
    });

    it('khoảng tham chiếu Nam/Nữ chọn theo giới trong HỒ SƠ', () => {
        const rows = [extracted({ parameterCode: 'HGB', valueText: '12', unit: 'g/dL', referenceText: 'Nam: 13.2-16.6; Nữ: 11.6-15.0' })];
        expect(toParsedSheet(rows, nobody, [], [], 'female').parsed.fields[0].reference).toMatchObject({ min: 11.6, max: 15 });
    });

    it('chỉ số lạ, giá trị không phải số bị bỏ; trùng khác giá trị được ghi nhận', () => {
        const { parsed } = toParsedSheet(
            [extracted({ parameterCode: 'ZZZ' }), extracted({ valueText: 'âm tính' }), extracted({}), extracted({ valueText: '90' })],
            nobody, [], [],
        );
        expect(parsed.fields.map((f) => f.value)).toEqual([250]);
        expect(parsed.duplicates).toEqual([{ parameterCode: 'PLT', values: [250, 90] }]);
    });

    it('toOriginalBox áp ma trận affine (xoay + tịnh tiến) để trả bbox trên ảnh gốc', () => {
        const rotate90 = [[0, -1, 100], [1, 0, 0]];
        expect(toOriginalBox({ x0: 10, y0: 20, x1: 30, y1: 40 }, rotate90)).toEqual({ x0: 60, y0: 10, x1: 80, y1: 30 });
    });
});

describe('WF-03 / Blood OCR — client gọi sidecar', () => {
    let http: jest.SpyInstance;
    const reply = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
    beforeEach(() => (http = jest.spyOn(global, 'fetch')));
    afterEach(() => {
        http.mockRestore();
        delete process.env.LAB_OCR_SIDECAR_TOKEN;
    });

    it('gửi token nội bộ khi được cấu hình', async () => {
        process.env.LAB_OCR_SIDECAR_TOKEN = 'secret';
        http.mockResolvedValue(reply(200, { headerLines: [], tableLines: [], toOriginal: [] }));
        await prepareSheet(Buffer.from('x'));
        expect(http.mock.calls[0][1].headers).toMatchObject({ 'x-internal-token': 'secret' });
    });

    it.each([
        [422, UnprocessableEntityException],
        [400, UnprocessableEntityException],
        [401, ServiceUnavailableException],
        [500, ServiceUnavailableException],
    ])('sidecar trả %i -> %p', async (status, error) => {
        http.mockResolvedValue(reply(status));
        await expect(prepareSheet(Buffer.from('x'))).rejects.toBeInstanceOf(error);
    });

    it.each([
        ['TimeoutError', GatewayTimeoutException],
        ['TypeError', ServiceUnavailableException],
    ])('lỗi mạng %s -> %p', async (name, error) => {
        http.mockRejectedValue(Object.assign(new Error('x'), { name }));
        await expect(prepareSheet(Buffer.from('x'))).rejects.toBeInstanceOf(error);
    });

    it('session pha 1 hết hạn (404) -> tự chạy lại toàn bộ bằng /prepare', async () => {
        http.mockResolvedValueOnce(reply(404)).mockResolvedValueOnce(reply(200, { headerLines: [], tableLines: [], toOriginal: [] }));
        await prepareTable('old', Buffer.from('x'));
        expect(http.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/table', '/prepare']);
    });
});

describe('WF-03 / Blood OCR — giá trị dính cờ', () => {
    const line = (text: string, x: number, y: number) => ({ text, confidence: 95, bbox: [x, y, x + 200, y + 30] as [number, number, number, number] });
    const table = [['HGB', '95L', 'g/L', '130 - 170'], ['Glucose', '12.5H', 'mmol/L', '3.9 - 5.6']]
        .flatMap((r, i) => r.map((t, c) => line(t, c * 300, 100 + i * 60)));

    it('giữ được giá trị có hậu tố H/L', () => {
        const { parsed } = toParsedSheet(extractLocalRows(table), { name: null, dateOfBirthYear: null, dateOfBirthFull: null, gender: null }, [], table, 'male');
        expect(parsed.fields.map((f) => [f.parameterCode, f.value, f.sheetFlag])).toEqual([['HGB', 95, 'L'], ['GLU', 12.5, 'H']]);
    });
});
