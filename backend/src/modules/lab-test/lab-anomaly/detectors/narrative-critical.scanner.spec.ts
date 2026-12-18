import { scanNarrative } from './narrative-critical.scanner';

const codes = (findings: string, conclusion?: string) => scanNarrative({ findings, overallConclusion: conclusion }).map((f) => f.code);
const one = (findings: string, code: string) => scanNarrative({ findings }).find((f) => f.code === code);

describe('scanNarrative — phủ định (KHÔNG được cảnh báo)', () => {
    const negatives = [
        'Không có tràn dịch màng tim.',
        'Không thấy huyết khối trong buồng tim.',
        'Tràn dịch màng tim: không',
        'Tràn dịch màng ngoài tim (-)',
        'No pericardial effusion.',
        'Không có tràn dịch màng tim, huyết khối hay u nhầy.',
        'Không ghi nhận dấu hiệu bóc tách động mạch chủ',
        'Không có tràn dịch màng tim, chèn ép tim',
        'Phổi không có tràn khí màng phổi',
        'Chưa thấy dấu hiệu chèn ép tim',
        'Không có tràn dịch màng tim lượng lớn',
        'No evidence of thrombus or pericardial effusion',
        'Huyết khối: âm tính',
    ];
    it.each(negatives)('%s', (t) => expect(codes(t)).toEqual([]));
});

describe('scanNarrative — phát hiện dương tính', () => {
    it('tràn dịch màng tim lượng lớn -> critical', () => {
        const f = one('Tràn dịch màng tim lượng lớn.', 'PERICARDIAL_EFFUSION')!;
        expect(f.severity).toBe('critical');
        expect(f.certainty).toBe('present');
    });
    it('tràn dịch lượng ít -> medium', () => expect(one('Tràn dịch màng tim lượng ít.', 'PERICARDIAL_EFFUSION')!.severity).toBe('medium'));
    it('"không đáng kể" vẫn là CÓ tràn dịch, chỉ mức medium', () => {
        const f = one('Tràn dịch màng tim không đáng kể.', 'PERICARDIAL_EFFUSION')!;
        expect(f).toBeDefined();
        expect(f.severity).toBe('medium');
    });
    it('chèn ép tim -> critical', () => expect(one('Chèn ép tim.', 'CARDIAC_TAMPONADE')!.severity).toBe('critical'));
    it('tiếng Anh: tamponade + large effusion', () => {
        const c = codes('Large pericardial effusion with tamponade physiology.');
        expect(c).toEqual(expect.arrayContaining(['CARDIAC_TAMPONADE', 'PERICARDIAL_EFFUSION']));
        expect(one('Large pericardial effusion with tamponade physiology.', 'PERICARDIAL_EFFUSION')!.severity).toBe('critical');
    });
    it('tràn khí màng phổi áp lực -> critical; thường -> high', () => {
        expect(one('Tràn khí màng phổi áp lực.', 'PNEUMOTHORAX')!.severity).toBe('critical');
        expect(one('Tràn khí màng phổi phải.', 'PNEUMOTHORAX')!.severity).toBe('high');
    });
    it('tràn dịch màng phổi lượng nhiều -> high', () => expect(one('Tràn dịch màng phổi lượng nhiều.', 'PLEURAL_EFFUSION')!.severity).toBe('high'));
    it('sùi van', () => expect(one('Sùi van hai lá.', 'VEGETATION')!.severity).toBe('high'));
    it('số thập phân không cắt câu', () => expect(one('Tràn dịch màng tim 1.5 cm sau thất trái.', 'PERICARDIAL_EFFUSION')).toBeDefined());
    it('chuỗi NFD (dấu rời) vẫn khớp', () => expect(codes('Tràn dịch màng tim lượng lớn'.normalize('NFD'))).toContain('PERICARDIAL_EFFUSION'));
    it('HOA/thường hỗn hợp', () => expect(codes('HUYẾT KHỐI thất trái')).toContain('INTRACARDIAL_THROMBUS'.replace('INTRACARDIAL', 'INTRACARDIAC')));
});

describe('scanNarrative — nghi ngờ / chưa loại trừ vẫn cảnh báo', () => {
    it('nghi ngờ huyết khối', () => {
        const f = one('Nghi ngờ huyết khối thất trái.', 'INTRACARDIAC_THROMBUS')!;
        expect(f.certainty).toBe('suspected');
        expect(f.severity).toBe('high');
    });
    it('không loại trừ huyết khối', () => expect(one('Không loại trừ huyết khối tiểu nhĩ trái.', 'INTRACARDIAC_THROMBUS')!.certainty).toBe('suspected'));
    it('cần loại trừ bóc tách', () => {
        const f = one('Cần loại trừ bóc tách động mạch chủ.', 'AORTIC_DISSECTION_OR_RUPTURE')!;
        expect(f.certainty).toBe('suspected');
        expect(f.severity).toBe('critical');
    });
    it('cannot exclude', () => expect(one('Cannot exclude thrombus.', 'INTRACARDIAC_THROMBUS')!.certainty).toBe('suspected'));
});

describe('scanNarrative — phạm vi phủ định KHÔNG được nuốt phát hiện thật (nguy hiểm nhất)', () => {
    it('phủ định A nhưng có B', () => {
        const c = codes('Không có tràn dịch màng tim, có huyết khối thất trái.');
        expect(c).toContain('INTRACARDIAC_THROMBUS');
        expect(c).not.toContain('PERICARDIAL_EFFUSION');
    });
    it('"không đều" không phải phủ định của huyết khối', () => {
        expect(codes('Dày thành thất trái không đều, huyết khối nhĩ trái.')).toContain('INTRACARDIAC_THROMBUS');
        expect(codes('Thành thất trái dày không đều kèm huyết khối.')).toContain('INTRACARDIAC_THROMBUS');
    });
    it('câu sau không bị ảnh hưởng bởi phủ định câu trước', () => {
        expect(codes('Không có tràn dịch. Có huyết khối.')).toContain('INTRACARDIAC_THROMBUS');
    });
    it('có tràn dịch nhưng không có chèn ép', () => {
        const c = codes('Tràn dịch màng tim, không có chèn ép tim.');
        expect(c).toContain('PERICARDIAL_EFFUSION');
        expect(c).not.toContain('CARDIAC_TAMPONADE');
    });
    it('phủ định không vượt quá khoảng cách cho phép', () => {
        expect(codes('Không có bất thường van hai lá van ba lá van động mạch phổi thất phải, huyết khối nhĩ phải.')).toContain('INTRACARDIAC_THROMBUS');
    });
    it('"không có ... nhưng ..." tách mệnh đề', () => {
        expect(codes('Không có tràn dịch nhưng huyết khối thất trái.')).toContain('INTRACARDIAC_THROMBUS');
    });
});

describe('scanNarrative — tiền sử / hạ mức', () => {
    it('tiền sử bóc tách -> medium + historical', () => {
        const f = one('Tiền sử bóc tách động mạch chủ type B, đã phẫu thuật.', 'AORTIC_DISSECTION_OR_RUPTURE')!;
        expect(f.severity).toBe('medium');
        expect(f.historical).toBe(true);
    });
});

describe('scanNarrative — trường & excerpt', () => {
    it('trả đúng field và excerpt gốc có dấu', () => {
        const flags = scanNarrative({ findings: 'Bình thường.', overallConclusion: 'Chèn ép tim cấp.' });
        expect(flags).toHaveLength(1);
        expect(flags[0].field).toBe('overallConclusion');
        expect(flags[0].excerpt).toContain('Chèn ép tim');
    });
    it('rỗng/null -> []', () => {
        expect(scanNarrative({})).toEqual([]);
        expect(scanNarrative({ findings: null, overallConclusion: '   ' })).toEqual([]);
    });
    it('sắp xếp mức cao nhất trước', () => {
        const flags = scanNarrative({ findings: 'Tràn dịch màng phổi nhẹ. Chèn ép tim.' });
        expect(flags[0].severity).toBe('critical');
    });
});

describe('scanNarrative — báo cáo bình thường thực tế KHÔNG được báo động giả', () => {
    const normalReports = [
        'Các buồng tim không dãn. Chức năng tâm thu thất trái bình thường, EF 62%. Van hai lá, van ba lá hở nhẹ. Không có tràn dịch màng tim. Không thấy huyết khối.',
        'Hai phế trường sáng đều. Không thấy tổn thương nhu mô phổi. Góc sườn hoành hai bên nhọn. Bóng tim không to, CTR 0.45. Không tràn dịch, tràn khí màng phổi.',
        'Kết luận: không có tràn dịch màng phổi, tràn khí màng phổi, phù phổi.',
        'Chưa ghi nhận huyết khối, sùi van hay khối u trong buồng tim.',
        'No pericardial effusion, no thrombus, no vegetation.',
    ];
    it.each(normalReports)('%s', (t) => expect(codes(t)).toEqual([]));

    it('phủ định ở danh từ khác KHÔNG mang sang mục sau (ưu tiên không bỏ sót)', () => {
        expect(codes('Phổi không có tổn thương, tràn dịch màng phổi phải.')).toContain('PLEURAL_EFFUSION');
    });
});
