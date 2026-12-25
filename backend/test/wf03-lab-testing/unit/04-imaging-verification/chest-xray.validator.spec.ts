/**
 * WF-03 · Bộ lọc X-quang ngực thẳng: cấu trúc ảnh + chữ cháy trên phim + định danh bệnh nhân.
 */
import { chestStructureOk, extractChestXrayFeatures, prepareXrayImage } from '../../../../src/modules/lab-test/lab-ocr/chest-xray-image.analyzer';
import { runChestXrayPipeline } from '../../../../src/modules/lab-test/lab-ocr/chest-xray.pipeline';
import { daysSinceStudy, validateChestXray, XrayContext } from '../../../../src/modules/lab-test/lab-ocr/chest-xray.validator';
import { burnedText, fixture } from './xray.fixtures';

jest.setTimeout(600_000); // phân tích ảnh thật rất nặng CPU trên máy yếu

const patient = { fullName: 'Nguyễn Văn An', dateOfBirth: new Date('1968-03-15Z'), gender: 'male' };
const context = (over: Partial<XrayContext> = {}): XrayContext => ({ patient, imageUsedByOtherTask: false, now: new Date('2026-12-20Z'), ...over });

describe('WF-03 / Imaging — validateChestXray', () => {
    let chest: Awaited<ReturnType<typeof extractChestXrayFeatures>>;
    beforeAll(async () => (chest = await extractChestXrayFeatures(fixture('cxr-nih-00000001.png'), 0)));
    const validate = (lines: string[] = [], over: Partial<XrayContext> = {}, features = chest) =>
        validateChestXray(features, burnedText(...lines), context(over));

    it('phim ngực thật có cấu trúc hợp lệ -> accepted, chưa xác minh danh tính thì chỉ nhắc (info)', () => {
        expect(chestStructureOk(chest)).toBe(true);
        const v = validate(['CHEST PA']);
        expect(v).toMatchObject({ accepted: true, view: 'PA', patientCheck: { status: 'unverified' } });
        expect(v.issues.find((i) => i.code === 'PATIENT_NOT_VERIFIED')?.severity).toBe('info');
    });

    it.each([
        ['bộ phận khác', ['LEFT KNEE'], 'WRONG_BODY_PART'],
        ['lát cắt CT/MRI', ['AXIAL'], 'WRONG_MODALITY'],
        ['lớp phủ thông số CT', ['WW 400 WL 40 kV 120'], 'WRONG_MODALITY'],
        ['phim nghiêng', ['CHEST LATERAL'], 'LATERAL_VIEW'],
    ])('%s -> %s', (_label, lines, code) => {
        expect(validate(lines)).toMatchObject({ accepted: false, rejectCode: code });
    });

    it('1-2 thông số phơi sáng (phim DR/CR) không bị loại, chỉ cảnh báo', () => {
        const v = validate(['CHEST PA kV 110']);
        expect(v.accepted).toBe(true);
        expect(v.issues.map((i) => i.code)).toContain('EXPOSURE_PARAM_TEXT');
    });

    it('ảnh nhiều nền trắng -> DOCUMENT_LIKE', () => {
        expect(validate([], {}, { ...chest, whiteFraction: 0.6 }).rejectCode).toBe('DOCUMENT_LIKE');
    });

    it('không có cấu trúc 2 phế trường -> NOT_CHEST_STRUCTURE', () => {
        expect(validate([], {}, { ...chest, symmetry: 0, lungContrastMin: 0 }).rejectCode).toBe('NOT_CHEST_STRUCTURE');
    });

    it('tên cháy trên phim của người khác -> PATIENT_MISMATCH', () => {
        expect(validate(['CHEST PA', 'Name: Le Thi Hoa']).rejectCode).toBe('PATIENT_MISMATCH');
    });

    it('ảnh đã dùng cho chỉ định khác -> DUPLICATE_IMAGE', () => {
        expect(validate([], { imageUsedByOtherTask: true }).rejectCode).toBe('DUPLICATE_IMAGE');
    });

    it.each([
        ['01/01/2026', 'STUDY_DATE_OLD'],
        ['01/01/2027', 'STUDY_DATE_FUTURE'],
    ])('ngày chụp %s -> cảnh báo mềm %s, không từ chối', (date, code) => {
        const v = validate([`Study date: ${date}`]);
        expect(v.accepted).toBe(true);
        expect(v.issues.map((i) => i.code)).toContain(code);
    });

    it('daysSinceStudy', () => {
        expect(daysSinceStudy('2026-12-19', new Date('2026-12-20Z'))).toBe(1);
        expect(daysSinceStudy('19/12/2026', new Date())).toBeNull();
    });
});

describe('WF-03 / Imaging — runChestXrayPipeline trên ảnh thật', () => {
    const silentOcr = { recognize: async () => burnedText() };
    const run = (name: string) => runChestXrayPipeline(fixture(name), silentOcr, { patient });

    it.each(['xray_chest_1.jpg', 'cxr-nih-00000001.png', 'cxr-nih-00027426.png'])('%s -> nhận là X-quang ngực', async (name) => {
        expect((await run(name)).verdict.accepted).toBe(true);
    });

    it.each(['xray_nao_1.jpeg', 'blood-lab-sheet-sample.png'])('%s -> bị từ chối', async (name) => {
        expect((await run(name)).verdict.accepted).toBe(false);
    });

    it('ảnh quá nhỏ -> XRAY_IMAGE_INVALID', async () => {
        await expect(run('xray_tay_1.jpg')).rejects.toThrow('XRAY_IMAGE_INVALID');
        await expect(prepareXrayImage(Buffer.from('not an image'), 0)).rejects.toThrow();
    });
});
