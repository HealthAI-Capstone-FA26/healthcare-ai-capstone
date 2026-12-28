/**
 * WF-03 · LabOcrService — quét ảnh phiếu xét nghiệm máu -> danh sách parameter + value cho KTV xác nhận.
 * Chạy thật: kiểm ảnh (sharp), ghép hàng, parser, validator, RuleBased preview. Giả: sidecar OCR (HTTP), storage, DB.
 */
import { BadRequestException, ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import { minioClient } from '../../../../src/common/configs/upload.config';
import { RuleBasedLabDetector } from '../../../../src/modules/lab-test/lab-anomaly/detectors/rule-based.detector';
import { LabOcrService } from '../../../../src/modules/lab-test/lab-ocr/lab-ocr.service';
import { ResultThresholdResolver } from '../../../../src/modules/lab-test/lab-reference-range/result-threshold.resolver';
import { actorRoleMock, createPrismaMock } from '../../support/mocks';
import { fakeSidecar, headerCells, tableCells } from '../../support/ocr-sidecar';

// Máy chạy song song nhiều suite có thể chậm hơn nhiều lần -> nới timeout (mặc định Jest là 5s).
jest.setTimeout(60_000);

const image = readFileSync(join(__dirname, '../../../fixtures/blood-lab-sheet-sample.png'));
const file = { buffer: image, originalname: 'phieu.png', mimetype: 'image/png', size: image.length } as Express.Multer.File;

const PARAMS = [
    { parameterId: 'p-hgb', parameterCode: 'HGB', parameterName: 'Hemoglobin', unit: 'g/dL' },
    { parameterId: 'p-plt', parameterCode: 'PLT', parameterName: 'Tiểu cầu', unit: '10^9/L' },
    { parameterId: 'p-wbc', parameterCode: 'WBC', parameterName: 'Bạch cầu', unit: '10^9/L' },
    { parameterId: 'p-glu', parameterCode: 'GLU', parameterName: 'Glucose', unit: 'mg/dL' },
];
const THRESHOLDS: Record<string, any[]> = {
    'p-hgb': [
        { riskLevel: 'critical', rangeMin: 0, rangeMax: 7 },
        { riskLevel: 'low', rangeMin: 7, rangeMax: 12.9 },
        { riskLevel: 'normal', rangeMin: 13, rangeMax: 17 },
    ],
};
const ROWS: [string, string, string, string][] = [
    ['HGB', '6.5', 'g/dL', '13.0 - 17.0'],
    ['PLT', '250', '10^9/L', '150 - 400'],
    ['WBC', '7.8', '10^9/L', '4.0 - 10.0'],
];

describe('WF-03 / Blood OCR — LabOcrService.scan', () => {
    let prisma: any, tasks: any, service: LabOcrService, http: jest.SpyInstance, put: jest.SpyInstance;

    const givenTask = (over: Record<string, any> = {}) =>
        prisma.diagnosticTask.findUniqueOrThrow.mockResolvedValue({
            result: null,
            orderItem: {
                service: { serviceId: 'svc', modality: 'blood_test' },
                order: { encounter: { patient: { fullName: 'Nguyễn Văn An', dateOfBirth: new Date('1968-03-15Z'), gender: 'male' } } },
            },
            ...over,
        });
    const useSheet = (name = 'NGUYỄN VĂN AN', year = 1968, rows = ROWS) => {
        http = fakeSidecar(headerCells(name, year), tableCells(rows));
    };
    const scan = () => service.scan('t1', file, 'tech');
    const storedScan = () => prisma.labOcrScan.create.mock.calls[0][0].data;

    beforeEach(() => {
        prisma = createPrismaMock();
        tasks = { assertReadyForResultEntry: jest.fn() };
        const resolver = new ResultThresholdResolver(prisma);
        jest.spyOn(resolver, 'findApplicableRows').mockImplementation(async (id: string) => THRESHOLDS[id] ?? []);
        service = new LabOcrService(prisma, actorRoleMock() as any, tasks, resolver, new RuleBasedLabDetector(resolver));
        prisma.resultParameter.findMany.mockResolvedValue(PARAMS);
        prisma.labOcrScan.findFirst.mockResolvedValue(null);
        prisma.labOcrScan.create.mockResolvedValue({ scanId: 'scan-1' });
        put = jest.spyOn(minioClient, 'putObject').mockResolvedValue(undefined as never);
        givenTask();
    });
    afterEach(() => {
        http?.mockRestore();
        put.mockRestore();
    });

    it('phiếu đúng bệnh nhân -> trả parameter + value + cảnh báo, lưu ảnh và scan accepted; CHƯA tạo kết quả', async () => {
        useSheet();
        const res = await scan();

        expect(res).toMatchObject({ scanId: 'scan-1', status: 'accepted', patientCheck: { status: 'match' } });
        expect(res.fields.map((f) => [f.parameterCode, f.valueNumeric])).toEqual([['HGB', 6.5], ['PLT', 250], ['WBC', 7.8]]);
        expect(res.fields[0].alert).toMatchObject({ isAbnormal: true, riskLevel: 'critical' });
        expect(res.missingParameters.map((p) => p.parameterCode)).toEqual(['GLU']);
        expect(put).toHaveBeenCalledTimes(1);
        expect(storedScan()).toMatchObject({ status: 'accepted', scanKind: 'blood_sheet', taskId: 't1', uploadedByUserId: 'tech' });
        expect(storedScan().rawText).not.toContain('NGUYỄN'); // không lưu PII của header
        expect(prisma.diagnosticResult.create).not.toHaveBeenCalled();
    });

    it('chỉ số không còn trong danh mục đang hoạt động bị loại khỏi kết quả', async () => {
        useSheet();
        prisma.resultParameter.findMany.mockResolvedValue(PARAMS.slice(0, 2));
        expect((await scan()).fields.map((f) => f.parameterCode)).toEqual(['HGB', 'PLT']);
    });

    it('ảnh đã từng quét đạt (cùng sha256) -> dùng lại object cũ, không upload lại', async () => {
        useSheet();
        prisma.labOcrScan.findFirst.mockImplementation(async ({ where }: any) => where.taskId ? null : { imageObjectName: 'lab-ocr/old.png' });
        await scan();
        expect(put).not.toHaveBeenCalled();
        expect(storedScan().imageObjectName).toBe('lab-ocr/old.png');
    });

    it('phiếu của người khác -> 422 PATIENT_MISMATCH ngay sau pha header, KHÔNG OCR bảng, KHÔNG lưu ảnh', async () => {
        useSheet('LÊ THỊ HOA', 1990);
        await expect(scan()).rejects.toMatchObject({ response: { code: 'PATIENT_MISMATCH' } });
        expect(http).toHaveBeenCalledTimes(1);
        expect(put).not.toHaveBeenCalled();
        expect(storedScan()).toMatchObject({ status: 'rejected', imageObjectName: '-' });
    });

    it('ảnh không phải phiếu xét nghiệm -> 422 NOT_LAB_SHEET, ghi scan rejected', async () => {
        useSheet('NGUYỄN VĂN AN', 1968, [['Cà phê sữa', '25000', 'VND', '']]);
        await expect(scan()).rejects.toMatchObject({ response: { code: 'NOT_LAB_SHEET' } });
        expect(put).not.toHaveBeenCalled();
        expect(storedScan().status).toBe('rejected');
    });

    it('task không phải xét nghiệm máu -> 400', async () => {
        givenTask({ orderItem: { service: { modality: 'xray' }, order: { encounter: { patient: {} } } } });
        await expect(scan()).rejects.toBeInstanceOf(BadRequestException);
    });

    it('kết quả đã ký -> 409', async () => {
        givenTask({ result: { resultId: 'r', signedAt: new Date() } });
        await expect(scan()).rejects.toBeInstanceOf(ConflictException);
    });

    it('task chưa sẵn sàng nhập kết quả -> lỗi truyền ra, không đọc ảnh', async () => {
        tasks.assertReadyForResultEntry.mockRejectedValue(new BadRequestException('chưa tiếp nhận'));
        await expect(scan()).rejects.toThrow('chưa tiếp nhận');
        expect(prisma.labOcrScan.create).not.toHaveBeenCalled();
    });

    it('thiếu file -> 400; tệp không phải ảnh -> 400', async () => {
        await expect(service.scan('t1', undefined, 'tech')).rejects.toBeInstanceOf(BadRequestException);
        await expect(service.scan('t1', { ...file, buffer: Buffer.from('not an image') }, 'tech')).rejects.toBeInstanceOf(BadRequestException);
    });

    describe('getAcceptedScan', () => {
        const accepted = { scanId: 's', taskId: 't1', scanKind: 'blood_sheet', status: 'accepted' };

        it('đúng task, đúng loại, đã đạt -> trả scan', async () => {
            prisma.labOcrScan.findUnique.mockResolvedValue(accepted);
            await expect(service.getAcceptedScan('s', 't1')).resolves.toBe(accepted);
        });

        it.each([
            ['của task khác', { taskId: 't2' }, NotFoundException],
            ['sai loại', { scanKind: 'chest_xray' }, BadRequestException],
            ['đã bị từ chối', { status: 'rejected' }, BadRequestException],
        ])('scan %s -> lỗi', async (_label, over, error) => {
            prisma.labOcrScan.findUnique.mockResolvedValue({ ...accepted, ...over });
            await expect(service.getAcceptedScan('s', 't1')).rejects.toBeInstanceOf(error);
        });
    });

    it('422 là UnprocessableEntityException', async () => {
        useSheet('LÊ THỊ HOA', 1990);
        await expect(scan()).rejects.toBeInstanceOf(UnprocessableEntityException);
    });
});
