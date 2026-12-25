/**
 * WF-03 · Lưới an toàn cho kết quả hình ảnh chỉ có văn bản (echo / X-quang).
 */
import { TtlKeySet } from '../../../../src/modules/lab-test/lab-anomaly/detectors/narrative-alert-dedupe';
import { scanNarrative } from '../../../../src/modules/lab-test/lab-anomaly/detectors/narrative-critical.scanner';

const scan = (findings: string) => scanNarrative({ findings });
const first = (findings: string) => scan(findings)[0];

describe('WF-03 / Critical alerts — scanNarrative', () => {
    it.each([
        ['Chèn ép tim cấp', 'CARDIAC_TAMPONADE', 'critical'],
        ['Tràn dịch màng ngoài tim lượng nhiều', 'PERICARDIAL_EFFUSION', 'critical'],
        ['Tràn dịch màng ngoài tim lượng trung bình', 'PERICARDIAL_EFFUSION', 'high'],
        ['Tràn dịch màng ngoài tim lượng ít', 'PERICARDIAL_EFFUSION', 'medium'],
        ['Tràn khí màng phổi áp lực', 'PNEUMOTHORAX', 'critical'],
        ['Phù phổi', 'PULMONARY_EDEMA', 'high'],
        ['Aortic dissection', 'AORTIC_DISSECTION_OR_RUPTURE', 'critical'],
    ])('"%s" -> %s (%s)', (text, code, severity) => {
        expect(first(text)).toMatchObject({ code, severity, certainty: 'present' });
    });

    it.each([
        'Không có tràn dịch màng tim',
        'Tràn dịch màng tim: không',
        'No pericardial effusion',
        'Không tràn dịch màng phổi, không huyết khối',
        'Phổi trong, tim không to',
    ])('phủ định / bình thường "%s" -> không cảnh báo', (text) => {
        expect(scan(text)).toEqual([]);
    });

    it.each(['Nghi huyết khối nhĩ trái', 'Chưa loại trừ huyết khối', 'Cannot rule out thrombus'])('"%s" -> vẫn cảnh báo, suspected', (text) => {
        expect(first(text)).toMatchObject({ code: 'INTRACARDIAC_THROMBUS', certainty: 'suspected' });
    });

    it('phủ định không lan qua "nhưng"', () => {
        expect(scan('Không tràn dịch màng tim nhưng có huyết khối').map((f) => f.code)).toEqual(['INTRACARDIAC_THROMBUS']);
    });

    it('tiền sử -> hạ xuống medium', () => {
        expect(first('Tiền sử nhồi máu cơ tim cấp')).toMatchObject({ severity: 'medium', historical: true });
    });

    it('quét cả findings và conclusion, mức nặng xếp trước', () => {
        const flags = scanNarrative({ findings: 'Tràn dịch màng phổi', overallConclusion: 'Thuyên tắc phổi' });
        expect(flags.map((f) => [f.field, f.severity])).toEqual([['overallConclusion', 'critical'], ['findings', 'medium']]);
    });

    it('văn bản rỗng -> []', () => {
        expect(scanNarrative({ findings: '  ', overallConclusion: null })).toEqual([]);
    });
});

describe('WF-03 / Critical alerts — TtlKeySet', () => {
    it('chặn lặp trong TTL, cho gửi lại sau TTL hoặc sau forget, giới hạn số khoá', () => {
        const set = new TtlKeySet(1000, 2);
        expect(set.markIfNew('a', 0)).toBe(true);
        expect(set.markIfNew('a', 999)).toBe(false);
        expect(set.markIfNew('a', 1000)).toBe(true);
        set.forget('a');
        expect(set.markIfNew('a', 1001)).toBe(true);
        set.markIfNew('b', 1002);
        set.markIfNew('c', 1003);
        expect(set.markIfNew('a', 1004)).toBe(true); // 'a' cũ nhất đã bị đẩy ra
    });
});
