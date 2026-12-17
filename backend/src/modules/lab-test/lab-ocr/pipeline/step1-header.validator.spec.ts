import { checkPatient } from '../blood-lab-sheet.validator';
import { ScanIssue } from '../lab-ocr.types';
import { LocalLine } from './pipeline.types';
import { readHeader } from './step1-header.validator';

const ln = (text: string, bbox: [number, number, number, number]): LocalLine => ({ text, confidence: 95, bbox });
const NOW = new Date('2026-12-16T00:00:00Z');
const patient = (dob: string, name = 'Nguyễn Văn A', gender = 'male') => ({ fullName: name, dateOfBirth: new Date(`${dob}T00:00:00Z`), gender });

/** Chạy đúng đường đi của LabOcrService: readHeader -> checkPatient. */
const verdict = (lines: LocalLine[], dob: string, withExpectedYear = true) => {
    const p = patient(dob);
    const header = readHeader(lines, NOW, withExpectedYear ? p.dateOfBirth.getUTCFullYear() : undefined);
    const issues: ScanIssue[] = [];
    return { header, ...checkPatient({ patient: header }, { patient: p }, issues), issues };
};

describe('readHeader — đọc nhãn/giá trị', () => {
    it('nhãn và giá trị cùng khung', () => {
        const h = readHeader([ln('Họ và tên: NGUYỄN VĂN A', [100, 100, 700, 140]), ln('Ngày sinh: 20/12/1980', [100, 150, 700, 190]), ln('Giới tính: Nam', [100, 200, 500, 240])], NOW);
        expect(h.name).toBe('nguyen van a');
        expect(h.dateOfBirthYear).toBe(1980);
        expect(h.dateOfBirthFull).toBe('20/12/1980');
        expect(h.gender).toBe('male');
    });
    it('giá trị nằm ngay dưới nhãn', () => {
        const h = readHeader([ln('Họ tên', [100, 100, 300, 140]), ln('NGUYỄN VĂN A', [100, 150, 500, 190])], NOW);
        expect(h.name).toBe('nguyen van a');
    });
    it('chỉ 1 từ -> không coi là họ tên', () => {
        expect(readHeader([ln('Họ tên: NGUYEN', [100, 100, 500, 140])], NOW).name).toBeNull();
    });
    it('không nhầm nhãn "bệnh nhân" bị OCR thành "bnh nhan" là họ tên', () => {
        expect(readHeader([ln('Họ và tên bnh nhan: ............', [100, 100, 700, 140])], NOW).name).toBeNull();
    });
});

describe('readHeader — tuổi thay cho ngày sinh KHÔNG được gây từ chối nhầm', () => {
    it('45 tuổi, sinh 20/12/1980, hôm nay 16/12/2026 (chưa sinh nhật) -> không mismatch', () => {
        const v = verdict([ln('Họ tên: NGUYỄN VĂN A', [100, 100, 700, 140]), ln('Tuổi: 45', [100, 150, 400, 190])], '1980-12-20');
        expect(v.mismatch).toBe(false);
    });
    it('46 tuổi, sinh 01/01/1980 (đã qua sinh nhật) -> không mismatch', () => {
        const v = verdict([ln('Họ tên: NGUYỄN VĂN A', [100, 100, 700, 140]), ln('Tuổi: 46', [100, 150, 400, 190])], '1980-01-01');
        expect(v.mismatch).toBe(false);
    });
    it('trẻ sơ sinh "6 tháng" -> không mismatch', () => {
        const v = verdict([ln('Họ tên: NGUYỄN VĂN A', [100, 100, 700, 140]), ln('Tuổi: 6 tháng', [100, 150, 400, 190])], '2026-06-10');
        expect(v.mismatch).toBe(false);
    });
    it('tuổi lệch hẳn hồ sơ (30 so với 46) VẪN là mismatch — không làm mất khả năng bắt nhầm người', () => {
        const v = verdict([ln('Họ tên: NGUYỄN VĂN A', [100, 100, 700, 140]), ln('Tuổi: 30', [100, 150, 400, 190])], '1980-01-01');
        expect(v.mismatch).toBe(true);
    });
    it('không biết năm sinh hồ sơ thì không suy năm từ tuổi (tránh so sánh sai)', () => {
        const h = readHeader([ln('Tuổi: 45', [100, 150, 400, 190])], NOW);
        expect(h.dateOfBirthYear).toBeNull();
    });
    it('ngày sinh đầy đủ trên phiếu vẫn được ưu tiên và so chính xác', () => {
        const v = verdict([ln('Họ tên: NGUYỄN VĂN A', [100, 100, 700, 140]), ln('Ngày sinh: 20/12/1979', [100, 150, 600, 190])], '1980-12-20');
        expect(v.mismatch).toBe(true);
    });
});

describe('readHeader — trường định danh bị bỏ trống', () => {
    it('họ tên, tuổi, giới tính đều trống thì không từ chối phiếu', () => {
        const v = verdict([
            ln('Họ và tên bệnh nhân: ................', [100, 100, 700, 140]),
            ln('Tuổi: ............', [100, 200, 400, 240]),
            ln('Giới tính: ............', [100, 300, 500, 340]),
        ], '1980-01-01');

        expect(v.header).toMatchObject({ name: null, dateOfBirthYear: null, gender: null });
        expect(v.status).toBe('unverified');
        expect(v.mismatch).toBe(false);
    });

    it('bỏ qua họ tên và giới tính trống nhưng vẫn đối chiếu tuổi được điền', () => {
        const v = verdict([ln('Tuổi: 30', [100, 200, 400, 240])], '1980-01-01');

        expect(v.header).toMatchObject({ name: null, gender: null });
        expect(v.mismatch).toBe(true);
    });
});
