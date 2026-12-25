/**
 * WF-03 · LabXrayScanService.scan — upload + xác thực ảnh X-quang, đạt mới lưu kho và trả khung nhập.
 */
import { BadRequestException, ConflictException, UnprocessableEntityException } from '@nestjs/common';
import { minioClient } from '../../../../src/common/configs/upload.config';
import * as s3 from '../../../../src/common/configs/upload.config';
import { LabXrayScanService } from '../../../../src/modules/lab-test/lab-ocr/lab-xray-scan.service';
import { actorRoleMock, createPrismaMock } from '../../support/mocks';
import { burnedText, fixture } from './xray.fixtures';

jest.setTimeout(600_000); // phân tích ảnh thật rất nặng CPU trên máy yếu

const chestImage = fixture('cxr-nih-00000001.png');
const asFile = (buffer: Buffer) => ({ buffer, size: buffer.length, mimetype: 'image/png', originalname: 'x.png' }) as Express.Multer.File;

describe('WF-03 / Imaging — LabXrayScanService.scan', () => {
    let prisma: any, engine: any, classifier: any, service: LabXrayScanService;
    let put: jest.SpyInstance, presign: jest.SpyInstance, remove: jest.SpyInstance;

    const givenTask = (modality = 'xray', result: unknown = null) =>
        prisma.diagnosticTask.findUniqueOrThrow.mockResolvedValue({
            result,
            orderItem: {
                service: { serviceId: 'svc', modality, serviceCode: 'XR', serviceName: 'X-quang ngực' },
                order: { encounter: { patient: { fullName: 'Nguyễn Văn An', dateOfBirth: new Date('1968-03-15Z'), gender: 'male' } } },
            },
        });
    const scan = (image = chestImage) => service.scan('t1', asFile(image), 'tech');
    const storedScan = () => prisma.labOcrScan.create.mock.calls[0][0].data;

    beforeEach(() => {
        prisma = createPrismaMock();
        engine = { recognize: jest.fn().mockResolvedValue(burnedText('CHEST PA')) };
        classifier = { enabled: false, classify: jest.fn().mockResolvedValue(null) };
        service = new LabXrayScanService(prisma, actorRoleMock() as any, { assertReadyForResultEntry: jest.fn() } as any, engine, classifier);
        put = jest.spyOn(minioClient, 'putObject').mockResolvedValue(undefined as never);
        presign = jest.spyOn(minioClient, 'presignedGetObject').mockResolvedValue('https://signed');
        remove = jest.spyOn(s3, 'deleteFileFromS3').mockResolvedValue(undefined);
        prisma.labOcrScan.findFirst.mockResolvedValue(null);
        prisma.labOcrScan.findMany.mockResolvedValue([]);
        prisma.labOcrScan.create.mockResolvedValue({ scanId: 'scan-x' });
        prisma.resultParameter.findMany.mockResolvedValue([{ parameterId: 'p1', parameterCode: 'CTR', parameterName: 'Chỉ số tim-ngực', dataType: 'numeric', unit: '%' }]);
        givenTask();
    });
    afterEach(() => [put, presign, remove].forEach((s) => s.mockRestore()));

    it('ảnh đạt -> lưu S3, ghi scan accepted, trả URL + khung nhập tham số', async () => {
        const res = await scan();
        expect(res).toMatchObject({ scanId: 'scan-x', status: 'accepted', image: { url: 'https://signed' }, validation: { view: 'PA' } });
        expect(res.form.fields.map((f) => f.parameterCode)).toEqual(['CTR']);
        expect(put).toHaveBeenCalledTimes(1);
        expect(storedScan()).toMatchObject({ scanKind: 'chest_xray', status: 'accepted' });
        // chưa đọc được tên trên phim -> không được hiển thị 'high'
        expect(res.validation).toMatchObject({ identityVerified: false });
        expect(res.validation.confidence).not.toBe('high');
    });

    it('chụp lại -> scan cũ superseded, xoá object cũ nếu không còn ai dùng', async () => {
        prisma.labOcrScan.findMany.mockResolvedValue([{ scanId: 'old', imageObjectName: 'xray/t1/old.png' }]);
        prisma.diagnosticResultAttachment.count.mockResolvedValue(0);
        prisma.labOcrScan.count.mockResolvedValue(0);
        await scan();
        expect(prisma.labOcrScan.update).toHaveBeenCalledWith({ where: { scanId: 'old' }, data: { status: 'superseded' } });
        expect(remove).toHaveBeenCalledWith('xray/t1/old.png');
    });

    it('ảnh không phải X-quang -> 422, ghi scan rejected, KHÔNG lưu ảnh', async () => {
        await expect(scan(fixture('blood-lab-sheet-sample.png'))).rejects.toBeInstanceOf(UnprocessableEntityException);
        expect(put).not.toHaveBeenCalled();
        expect(storedScan()).toMatchObject({ status: 'rejected', imageObjectName: '-' });
    });

    it('mô hình phủ quyết (cho rằng là siêu âm tim) -> 422 CLASSIFIER_REJECTED', async () => {
        classifier.classify.mockResolvedValue({ isChestXray: false, confidence: 0.9, imageType: 'ECHOCARDIOGRAM' });
        await expect(scan()).rejects.toMatchObject({ response: { code: 'CLASSIFIER_REJECTED', message: expect.stringContaining('SIÊU ÂM TIM') } });
        expect(put).not.toHaveBeenCalled();
    });

    it('mô hình bật nhưng lỗi -> vẫn nhận, cảnh báo KTV tự kiểm bằng mắt', async () => {
        classifier.enabled = true;
        classifier.classify.mockRejectedValue(new Error('down'));
        const res = await scan();
        expect(res.issues.map((i) => i.code)).toContain('MODEL_CHECK_UNAVAILABLE');
    });

    it.each([
        ['task không phải xray', () => givenTask('echo'), BadRequestException],
        ['kết quả đã ký', () => givenTask('xray', { signedAt: new Date() }), ConflictException],
    ])('%s -> lỗi', async (_label, arrange, error) => {
        arrange();
        await expect(scan()).rejects.toBeInstanceOf(error);
        expect(engine.recognize).not.toHaveBeenCalled();
    });

    it('ảnh hỏng/quá nhỏ -> 400', async () => {
        await expect(scan(fixture('xray_tay_1.jpg'))).rejects.toBeInstanceOf(BadRequestException);
        await expect(service.scan('t1', undefined, 'tech')).rejects.toBeInstanceOf(BadRequestException);
    });
});
