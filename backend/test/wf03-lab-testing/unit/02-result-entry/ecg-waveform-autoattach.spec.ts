/**
 * WF-03 · Khi ký kết quả ECG chưa có tệp: hệ thống tự vẽ ảnh sóng Lead I / II / I+II rồi đính kèm.
 */
import * as bcrypt from 'bcrypt';
import { minioClient } from '../../../../src/common/configs/upload.config';
import { buildEcgLeadWaveformImages } from '../../../../src/modules/lab-test/lab-result-entry/ecg-waveform-image.builder';
import { draft, serviceOf, setup } from './result-service.fixtures';

// Máy chạy song song nhiều suite có thể chậm hơn nhiều lần -> nới timeout (mặc định Jest là 5s).
jest.setTimeout(60_000);

const lead = (n: number) => Float32Array.from({ length: n }, (_, i) => Math.sin(i / 10));
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];

describe('WF-03 / Result entry — buildEcgLeadWaveformImages', () => {
    it('có Lead I và II -> 3 ảnh PNG, Lead II là key_image', async () => {
        const images = await buildEcgLeadWaveformImages({ leadNames: ['V1', 'ii', 'I'], leads: [lead(5000), lead(5000), lead(5000)], sampleRateHz: 500 });
        expect(images.map((i) => i.fileName)).toEqual(['ecg-lead-I.png', 'ecg-lead-II.png', 'ecg-lead-I-II.png']);
        expect(images[1].attachmentRole).toBe('key_image');
        images.forEach((i) => expect([...i.buffer.subarray(0, 4)]).toEqual(PNG_SIGNATURE));
    });

    it('chỉ có 1 đạo trình -> không vẽ ảnh ghép I+II', async () => {
        const images = await buildEcgLeadWaveformImages({ leadNames: ['V1'], leads: [lead(100)], sampleRateHz: 500 });
        expect(images).toHaveLength(2);
    });

    it('không có mẫu -> mảng rỗng', async () => {
        await expect(buildEcgLeadWaveformImages({ leadNames: [], leads: [], sampleRateHz: 500 })).resolves.toEqual([]);
    });
});

describe('WF-03 / Result entry — tự đính kèm ảnh sóng khi ký ECG', () => {
    const csv = Buffer.from(['I,II', ...Array.from({ length: 50 }, (_, i) => `${Math.sin(i)},${Math.cos(i)}`)].join('\n'));
    let storage: { get: jest.Mock }, ctx: ReturnType<typeof setup>, put: jest.SpyInstance;

    const given = (over: Record<string, any> = {}, modality = 'ecg') => {
        ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(
            draft({
                completedAt: new Date(),
                completedByUserId: 'tech',
                task: { status: 'in_progress', orderItem: { service: serviceOf('waveform', modality) } },
                ...over,
            }),
        );
    };
    const sign = (userId = 'tech') => ctx.service.signResult('res1', { password: 'pw' }, userId);

    beforeEach(() => {
        storage = { get: jest.fn().mockResolvedValue(csv) };
        ctx = setup(storage);
        ctx.prisma.user.findUnique.mockResolvedValue({ passwordHash: bcrypt.hashSync('pw', 4) });
        ctx.prisma.diagnosticResult.updateMany.mockResolvedValue({ count: 1 });
        ctx.prisma.ecgRecording.findFirst.mockResolvedValue({
            sampleRateHz: 500, numLeads: 2, leadNames: ['I', 'II'], signalFormat: 'csv', signalFileUrl: 'ecg/a.csv',
        });
        put = jest.spyOn(minioClient, 'putObject').mockResolvedValue(undefined as never);
    });
    afterEach(() => put.mockRestore());

    it('ca ECG chưa có tệp -> tải 3 ảnh lên storage và gắn vào kết quả TRƯỚC khi băm chữ ký', async () => {
        given();
        await sign();
        expect(storage.get).toHaveBeenCalledWith('ecg/a.csv');
        expect(put).toHaveBeenCalledTimes(3);
        const rows = ctx.prisma.diagnosticResultAttachment.createMany.mock.calls[0][0].data;
        expect(rows).toHaveLength(3);
        expect(ctx.prisma.diagnosticResultAttachment.createMany.mock.invocationCallOrder[0]).toBeLessThan(
            ctx.prisma.diagnosticResult.updateMany.mock.invocationCallOrder[0],
        );
    });

    it.each([
        ['không phải ECG', {}, 'echo'],
        ['đã có tệp đính kèm', { attachments: [{ attachmentId: 'a', fileUrl: 'x' }] }, 'ecg'],
    ])('%s -> không tự vẽ', async (_label, over, modality) => {
        given(over, modality);
        await sign();
        expect(put).not.toHaveBeenCalled();
    });

    it('storage lỗi -> vẫn ký được (chỉ bỏ qua ảnh)', async () => {
        given();
        storage.get.mockRejectedValue(new Error('S3 down'));
        await expect(sign()).resolves.toBeDefined();
        expect(ctx.prisma.diagnosticResult.updateMany).toHaveBeenCalled();
    });

    // LỖI HIỆN CÓ TRONG SRC (LabResultService.signResult): ảnh được tạo TRƯỚC khi kiểm tra Complete / đúng người ký,
    // nên một lần ký bị từ chối vẫn ghi tệp vào kết quả. `it.failing` sẽ báo đỏ khi src được sửa -> đổi thành `it`.
    it.failing('lần ký bị từ chối (sai người Complete) không được ghi thêm tệp', async () => {
        given();
        await expect(sign('tech-2')).rejects.toThrow();
        expect(ctx.prisma.diagnosticResultAttachment.createMany).not.toHaveBeenCalled();
    });
});
