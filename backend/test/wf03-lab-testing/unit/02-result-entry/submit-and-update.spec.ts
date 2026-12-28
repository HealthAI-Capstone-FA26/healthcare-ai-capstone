/**
 * WF-03 · Lưu NHÁP kết quả (submit/update).
 * Máu: giá trị đi kèm ocrScanId của phiếu đã quét. X-quang: bắt buộc ocrScanId của ảnh đã xác thực.
 */
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { LAB_RESULT_SUBMITTED_EVENT } from '../../../../src/modules/lab-test/lab-anomaly/events/lab-result-submitted.event';
import { draft, param, serviceOf, setup } from './result-service.fixtures';

describe('WF-03 / Result entry — submitResult', () => {
    let ctx: ReturnType<typeof setup>;
    const prepare = (resultKind: string, modality: string, over: Record<string, unknown> = {}) =>
        ctx.prisma.diagnosticTask.findUniqueOrThrow.mockResolvedValue({
            orderItem: { service: serviceOf(resultKind, modality) },
            result: null,
            startedAt: new Date('2026-01-01T01:00:00Z'),
            ...over,
        });
    const created = () => ctx.prisma.diagnosticResult.create.mock.calls[0][0].data;
    const submit = (dto: any) => ctx.service.submitResult('t1', dto, 'tech');

    beforeEach(() => {
        ctx = setup();
        ctx.prisma.diagnosticResult.create.mockResolvedValue({ resultId: 'res1' });
        ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(draft());
        ctx.prisma.resultParameter.findMany.mockResolvedValue([param('p-hgb', 'HGB'), param('p-wbc', 'WBC')]);
        prepare('parametric', 'blood_test');
    });

    it('máu từ OCR: lưu preliminary, đính kèm ảnh phiếu (role report), phát event phát hiện bất thường; task CHƯA completed', async () => {
        ctx.ocr.getAcceptedScan.mockResolvedValue({ scanId: 's1', scanKind: 'blood_sheet', imageObjectName: 'lab-ocr/x.png', extracted: {} });

        await submit({ ocrScanId: 's1', values: [{ parameterId: 'p-hgb', valueNumeric: 11.2 }] });

        expect(ctx.ocr.getAcceptedScan).toHaveBeenCalledWith('s1', 't1', 'blood_sheet');
        expect(created()).toMatchObject({ resultStatus: 'preliminary', enteredByUserId: 'tech' });
        expect(created().values.create).toEqual([{ parameterId: 'p-hgb', valueNumeric: 11.2, valueBoolean: null, valueText: null }]);
        expect(ctx.prisma.diagnosticResultAttachment.create.mock.calls[0][0].data).toMatchObject({
            resultId: 'res1',
            attachmentRole: 'report',
            fileUrl: 'lab-ocr/x.png',
            metadata: { ocrScanId: 's1', scanKind: 'blood_sheet' },
        });
        expect(ctx.events.emit).toHaveBeenCalledWith(LAB_RESULT_SUBMITTED_EVENT, expect.objectContaining({ labResultId: 'res1' }));
        expect(ctx.tasks.markCompleted).not.toHaveBeenCalled();
    });

    it('scan không hợp lệ (getAcceptedScan ném lỗi) -> không tạo kết quả', async () => {
        ctx.ocr.getAcceptedScan.mockRejectedValue(new BadRequestException('scan sai task'));
        await expect(submit({ ocrScanId: 's1', values: [{ parameterId: 'p-hgb', valueNumeric: 11.2 }] })).rejects.toThrow('scan sai task');
        expect(ctx.prisma.diagnosticResult.create).not.toHaveBeenCalled();
    });

    it('performedAt mặc định = lúc KTV bắt đầu task', async () => {
        await submit({ values: [{ parameterId: 'p-hgb', valueNumeric: 13 }] });
        expect(created().performedAt).toEqual(new Date('2026-01-01T01:00:00Z'));
    });

    describe('kiểm tra giá trị chỉ số', () => {
        const hgb = (valueNumeric?: number) => ({ values: [{ parameterId: 'p-hgb', valueNumeric }] });

        it.each([
            ['âm', -1],
            ['Infinity', Infinity],
            ['thiếu giá trị', undefined],
            ['ngoài khoảng sinh lý (nhập g/L thay vì g/dL)', 130],
        ])('%s -> 400', async (_label, value) => {
            await expect(submit(hgb(value))).rejects.toBeInstanceOf(BadRequestException);
        });

        it('tham số trùng -> 400', async () => {
            const v = { parameterId: 'p-hgb', valueNumeric: 13 };
            await expect(submit({ values: [v, v] })).rejects.toBeInstanceOf(BadRequestException);
        });

        it('tham số không tồn tại -> 400', async () => {
            await expect(submit({ values: [{ parameterId: 'ghost', valueNumeric: 1 }] })).rejects.toBeInstanceOf(BadRequestException);
        });

        it('tham số thuộc dịch vụ khác -> 400', async () => {
            ctx.prisma.resultParameter.findMany.mockResolvedValue([param('p-hgb', 'HGB', { serviceId: 'other' })]);
            await expect(submit(hgb(13))).rejects.toBeInstanceOf(BadRequestException);
        });

        it.each([
            ['boolean', { valueText: 'yes' }],
            ['text', { valueNumeric: 1 }],
        ])('tham số kiểu %s nhận sai trường -> 400', async (dataType, value) => {
            ctx.prisma.resultParameter.findMany.mockResolvedValue([param('p', 'X', { dataType })]);
            await expect(submit({ values: [{ parameterId: 'p', ...value }] })).rejects.toBeInstanceOf(BadRequestException);
        });
    });

    describe('dữ liệu tối thiểu theo resultKind', () => {
        it('parametric không có values -> 400', async () => {
            await expect(submit({ findings: 'chỉ có chữ' })).rejects.toBeInstanceOf(BadRequestException);
        });

        it('echo (image_report) không có mô tả/kết luận -> 400', async () => {
            prepare('image_report', 'echo');
            await expect(submit({ findings: '   ' })).rejects.toBeInstanceOf(BadRequestException);
        });

        it('echo có mô tả -> lưu được, vẫn phát event để quét văn bản nguy kịch', async () => {
            prepare('image_report', 'echo');
            await submit({ findings: 'EF 30%' });
            expect(ctx.events.emit).toHaveBeenCalled();
        });

        it('ECG không mô tả và chưa có bản ghi completed -> 400', async () => {
            prepare('waveform', 'ecg');
            ctx.prisma.ecgRecording.count.mockResolvedValue(0);
            await expect(submit({})).rejects.toBeInstanceOf(BadRequestException);
        });

        it('ECG không mô tả nhưng có bản ghi completed -> lưu được, không cần detection', async () => {
            prepare('waveform', 'ecg');
            ctx.prisma.ecgRecording.count.mockResolvedValue(1);
            await submit({});
            expect(ctx.prisma.diagnosticResult.create).toHaveBeenCalled();
            expect(ctx.events.emit).not.toHaveBeenCalled();
        });

        it('X-quang thiếu ocrScanId (ảnh chưa xác thực) -> 400', async () => {
            prepare('image_report', 'xray');
            await expect(submit({ findings: 'bình thường' })).rejects.toBeInstanceOf(BadRequestException);
        });

        it('X-quang có scan đạt -> ảnh được đính kèm role primary kèm mime/size', async () => {
            prepare('image_report', 'xray');
            ctx.ocr.getAcceptedScan.mockResolvedValue({
                scanId: 's2', scanKind: 'chest_xray', imageObjectName: 'lab-xray/a.png', extracted: { mimeType: 'image/png', sizeBytes: 10 },
            });
            await submit({ findings: 'bình thường', ocrScanId: 's2' });
            expect(ctx.ocr.getAcceptedScan).toHaveBeenCalledWith('s2', 't1', 'chest_xray');
            expect(ctx.prisma.diagnosticResultAttachment.create.mock.calls[0][0].data).toMatchObject({
                attachmentRole: 'primary', mimeType: 'image/png', sizeBytes: BigInt(10),
            });
        });
    });

    it('task đã có kết quả -> 400 (phải dùng PATCH)', async () => {
        prepare('parametric', 'blood_test', { result: { resultId: 'res0' } });
        await expect(submit({})).rejects.toBeInstanceOf(BadRequestException);
    });

    it('không cho đặt final qua submit', async () => {
        await expect(submit({ resultStatus: 'final' })).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each([
        ['performedAt tương lai', { performedAt: '2999-01-01T00:00:00Z' }],
        ['resultedAt tương lai', { resultedAt: '2999-01-01T00:00:00Z' }],
        ['resultedAt trước performedAt', { performedAt: '2026-01-02T00:00:00Z', resultedAt: '2026-01-01T00:00:00Z' }],
    ])('%s -> 400', async (_label, dto) => {
        await expect(submit(dto)).rejects.toBeInstanceOf(BadRequestException);
    });
});

describe('WF-03 / Result entry — updateResult', () => {
    let ctx: ReturnType<typeof setup>;

    beforeEach(() => {
        ctx = setup();
        ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(draft({ completedAt: new Date() }));
        ctx.prisma.resultParameter.findMany.mockResolvedValue([param('p-hgb', 'HGB')]);
    });

    const updatedData = () => ctx.prisma.diagnosticResult.update.mock.calls[0][0].data;

    it('sửa giá trị sau Complete -> huỷ Complete, upsert giá trị, chạy lại detection', async () => {
        await ctx.service.updateResult('res1', { values: [{ parameterId: 'p-hgb', valueNumeric: 9 }] } as any, 'tech');
        expect(updatedData()).toEqual({ completedAt: null, completedByUserId: null });
        expect(ctx.prisma.resultValue.upsert.mock.calls[0][0].where).toEqual({
            resultId_parameterId: { resultId: 'res1', parameterId: 'p-hgb' },
        });
        expect(ctx.events.emit).toHaveBeenCalledWith(LAB_RESULT_SUBMITTED_EVENT, expect.anything());
    });

    it('chỉ sửa kết luận cũng phải chạy lại detection', async () => {
        await ctx.service.updateResult('res1', { overallConclusion: 'mới' } as any, 'tech');
        expect(ctx.events.emit).toHaveBeenCalled();
    });

    it('chụp lại X-quang: thay ảnh primary cũ bằng ảnh mới', async () => {
        ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(
            draft({ task: { status: 'in_progress', orderItem: { serviceId: 'svc', service: serviceOf('image_report', 'xray') } } }),
        );
        ctx.ocr.getAcceptedScan.mockResolvedValue({ scanId: 's3', scanKind: 'chest_xray', imageObjectName: 'new.png', extracted: {} });
        ctx.prisma.diagnosticResultAttachment.findFirst.mockResolvedValue(null);
        // fileUrl ngoài (http) để deleteFileFromS3 không chạm storage thật
        ctx.prisma.diagnosticResultAttachment.findMany.mockResolvedValue([{ attachmentId: 'old', fileUrl: 'https://cdn.test/old.png' }]);
        const upload = jest.spyOn(require('../../../../src/common/configs/upload.config'), 'deleteFileFromS3').mockResolvedValue(undefined);

        await ctx.service.updateResult('res1', { ocrScanId: 's3' } as any, 'tech');

        expect(ctx.prisma.diagnosticResultAttachment.deleteMany).toHaveBeenCalledWith({ where: { attachmentId: { in: ['old'] } } });
        expect(ctx.prisma.diagnosticResultAttachment.create.mock.calls[0][0].data.fileUrl).toBe('new.png');
        expect(upload).toHaveBeenCalledWith('https://cdn.test/old.png');
        upload.mockRestore();
    });

    it('quét lại phiếu máu OCR mới: xoá các chỉ số cũ không có trong phiếu mới và thay ảnh report cũ bằng ảnh mới', async () => {
        ctx.ocr.getAcceptedScan.mockResolvedValue({ scanId: 's4', scanKind: 'blood_sheet', imageObjectName: 'lab-ocr/new-sheet.png', extracted: {} });
        ctx.prisma.diagnosticResultAttachment.findMany.mockResolvedValue([{ attachmentId: 'old-blood', fileUrl: 'https://cdn.test/old-sheet.png' }]);
        const upload = jest.spyOn(require('../../../../src/common/configs/upload.config'), 'deleteFileFromS3').mockResolvedValue(undefined);

        await ctx.service.updateResult('res1', { ocrScanId: 's4', values: [{ parameterId: 'p-hgb', valueNumeric: 11.2 }] } as any, 'tech');

        expect(ctx.prisma.resultValue.deleteMany).toHaveBeenCalledWith({
            where: { resultId: 'res1', parameterId: { notIn: ['p-hgb'] } },
        });
        expect(ctx.prisma.diagnosticResultAttachment.deleteMany).toHaveBeenCalledWith({ where: { attachmentId: { in: ['old-blood'] } } });
        expect(ctx.prisma.diagnosticResultAttachment.create.mock.calls[0][0].data.fileUrl).toBe('lab-ocr/new-sheet.png');
        expect(upload).toHaveBeenCalledWith('https://cdn.test/old-sheet.png');
        upload.mockRestore();
    });

    it('ảnh cũ còn được nhiệm vụ khác dùng -> KHÔNG xoá khỏi kho', async () => {
        ctx.ocr.getAcceptedScan.mockResolvedValue({ scanId: 's4', scanKind: 'blood_sheet', imageObjectName: 'lab-ocr/new.png', extracted: {} });
        ctx.prisma.diagnosticResultAttachment.findMany.mockResolvedValue([{ attachmentId: 'old', fileUrl: 'https://cdn.test/shared.png' }]);
        ctx.prisma.diagnosticResultAttachment.count.mockResolvedValue(1);
        const remove = jest.spyOn(require('../../../../src/common/configs/upload.config'), 'deleteFileFromS3').mockResolvedValue(undefined);

        await ctx.service.updateResult('res1', { ocrScanId: 's4' } as any, 'tech');

        expect(remove).not.toHaveBeenCalled();
        remove.mockRestore();
    });

    it('đã ký -> 409, không ghi gì', async () => {
        ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(draft({ signedAt: new Date() }));
        await expect(ctx.service.updateResult('res1', { findings: 'x' } as any, 'tech')).rejects.toBeInstanceOf(ConflictException);
        expect(ctx.prisma.diagnosticResult.update).not.toHaveBeenCalled();
    });

    it.each([
        ['kết quả đã huỷ', { resultStatus: 'cancelled' }],
        ['task không còn in_progress', { task: { status: 'on_hold', orderItem: {} } }],
    ])('%s -> 400', async (_label, over) => {
        ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(draft(over));
        await expect(ctx.service.updateResult('res1', {} as any, 'tech')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('resultStatus final -> 400; không tồn tại -> 404', async () => {
        await expect(ctx.service.updateResult('res1', { resultStatus: 'final' } as any, 'tech')).rejects.toBeInstanceOf(BadRequestException);
        ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(null);
        await expect(ctx.service.updateResult('res1', {} as any, 'tech')).rejects.toBeInstanceOf(NotFoundException);
    });
});
