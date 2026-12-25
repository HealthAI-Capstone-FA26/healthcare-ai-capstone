/**
 * WF-03 · OCR phiếu máu — pha 1: đọc header và đối chiếu bệnh nhân TRƯỚC khi quét nội dung.
 */
import { checkPatient } from '../../../../src/modules/lab-test/lab-ocr/blood-lab-sheet.validator';
import { readHeader } from '../../../../src/modules/lab-test/lab-ocr/pipeline/step1-header.validator';
import { cell } from '../../support/ocr-sidecar';

const NOW = new Date('2026-12-16T00:00:00Z');
const lines = (...texts: string[]) => texts.map((t, i) => cell(t, 100, 100 + i * 50));

const verdict = (texts: string[], dob: string) => {
    const patient = { fullName: 'Nguyễn Văn A', dateOfBirth: new Date(`${dob}T00:00:00Z`), gender: 'male' };
    const header = readHeader(lines(...texts), NOW, patient.dateOfBirth.getUTCFullYear());
    return checkPatient({ patient: header }, { patient }, []);
};

describe('WF-03 / Blood OCR — readHeader', () => {
    it('nhãn và giá trị cùng khung', () => {
        expect(readHeader(lines('Họ và tên: NGUYỄN VĂN A', 'Ngày sinh: 20/12/1980', 'Giới tính: Nam'), NOW)).toEqual({
            name: 'nguyen van a', dateOfBirthYear: 1980, dateOfBirthFull: '20/12/1980', gender: 'male',
        });
    });

    it('giá trị nằm ngay dưới nhãn', () => {
        expect(readHeader([cell('Họ tên', 100, 100), cell('NGUYỄN VĂN A', 100, 135)], NOW).name).toBe('nguyen van a');
    });

    it('trường để trống / 1 từ -> null, không từ chối phiếu', () => {
        const v = verdict(['Họ và tên bệnh nhân: ........', 'Tuổi: ........', 'Giới tính: ....'], '1980-01-01');
        expect(v).toMatchObject({ status: 'unverified', mismatch: false, sheetName: null });
    });

    it.each([
        ['chưa tới sinh nhật (45 tuổi, sinh 20/12/1980)', 'Tuổi: 45', '1980-12-20', false],
        ['đã qua sinh nhật (46 tuổi, sinh 01/01/1980)', 'Tuổi: 46', '1980-01-01', false],
        ['trẻ sơ sinh ghi theo tháng', 'Tuổi: 6 tháng', '2026-06-10', false],
        ['tuổi lệch hẳn hồ sơ', 'Tuổi: 30', '1980-01-01', true],
    ])('tuổi thay cho ngày sinh: %s -> mismatch=%s', (_label, age, dob, mismatch) => {
        expect(verdict(['Họ tên: NGUYỄN VĂN A', age], dob).mismatch).toBe(mismatch);
    });

    it('không biết năm sinh hồ sơ thì không suy năm từ tuổi', () => {
        expect(readHeader(lines('Tuổi: 45'), NOW).dateOfBirthYear).toBeNull();
    });
});
