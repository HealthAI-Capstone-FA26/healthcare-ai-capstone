/**
 * WF-03 · Chốt kết quả: Complete -> Ký bằng mật khẩu (khoá + signatureHash + task completed) -> Bác sĩ duyệt.
 */
import { BadRequestException, ConflictException, ForbiddenException, HttpException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { LAB_RESULT_SUBMITTED_EVENT } from '../../../../src/modules/lab-test/lab-anomaly/events/lab-result-submitted.event';
import { ACTOR_ROLE } from '../../../../src/common/constants/actor-role.constant';
import { draft, serviceOf, setup } from './result-service.fixtures';

const PASSWORD = 'Lab#2026';
const passwordHash = bcrypt.hashSync(PASSWORD, 4);

const withService = (resultKind: string, modality: string, over: Record<string, any> = {}) =>
    draft({ task: { status: 'in_progress', orderItem: { service: serviceOf(resultKind, modality) } }, ...over });

describe('WF-03 / Result entry — completeResult', () => {
    let ctx: ReturnType<typeof setup>;
    const complete = (dto: any = {}) => ctx.service.completeResult('res1', dto, 'tech');
    const given = (row: any) => ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(row);
    const stamped = () => ctx.prisma.diagnosticResult.update.mock.calls.map(([a]: any) => a.data).find((d: any) => d.completedAt);

    beforeEach(() => (ctx = setup()));

    it('chỉ số: có ít nhất 1 giá trị là đủ (không bắt buộc đủ full panel)', async () => {
        given(withService('parametric', 'blood_test', { values: [{ resultValueId: 'v1' }] }));
        await complete();
        expect(stamped()).toEqual({ completedAt: expect.any(Date), completedByUserId: 'tech' });
        expect(ctx.tasks.markCompleted).not.toHaveBeenCalled();
    });

    it('chỉ số: chưa có giá trị -> 400', async () => {
        given(withService('parametric', 'blood_test'));
        await expect(complete()).rejects.toBeInstanceOf(BadRequestException);
    });

    it('đã Complete -> gọi lại không đóng dấu lần nữa', async () => {
        given(withService('parametric', 'blood_test', { completedAt: new Date() }));
        await complete();
        expect(ctx.prisma.diagnosticResult.update).not.toHaveBeenCalled();
    });

    it('echo: không hình và không lý do -> 400', async () => {
        given(withService('image_report', 'echo', { findings: 'EF 55%' }));
        await expect(complete()).rejects.toBeInstanceOf(BadRequestException);
    });

    it('echo: không hình nhưng nêu noImageReason -> ghi lý do vào findings rồi Complete', async () => {
        given(withService('image_report', 'echo', { findings: 'EF 55%' }));
        await complete({ noImageReason: 'máy không xuất được ảnh' });
        expect(ctx.prisma.diagnosticResult.update.mock.calls[0][0].data.findings).toBe(
            'EF 55%\n[Không có hình ảnh đính kèm: máy không xuất được ảnh]',
        );
        expect(stamped()).toBeDefined();
    });

    it('echo: thiếu mô tả dù có hình -> 400', async () => {
        given(withService('image_report', 'echo', { attachments: [{ fileType: 'image' }] }));
        await expect(complete()).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each(['dicom', 'image', 'video'])('echo: tệp %s được tính là hình ảnh', async (fileType) => {
        given(withService('image_report', 'echo', { findings: 'ok', attachments: [{ fileType }] }));
        await complete();
        expect(stamped()).toBeDefined();
    });

    it('X-quang: KHÔNG được thay ảnh bằng noImageReason', async () => {
        given(withService('image_report', 'xray', { findings: 'ok' }));
        await expect(complete({ noImageReason: 'hỏng máy' })).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each([[0, false], [1, true]])('ECG không mô tả, có %i bản ghi completed -> Complete được: %s', async (count, ok) => {
        given(withService('waveform', 'ecg'));
        ctx.prisma.ecgRecording.count.mockResolvedValue(count);
        if (ok) await complete();
        else await expect(complete()).rejects.toBeInstanceOf(BadRequestException);
    });
});

describe('WF-03 / Result entry — signResult', () => {
    let ctx: ReturnType<typeof setup>;
    const sign = (password = PASSWORD, userId = 'tech') => ctx.service.signResult('res1', { password }, userId);
    const ready = (over: Record<string, any> = {}) => draft({ completedAt: new Date(), completedByUserId: 'tech', ...over });

    beforeEach(() => {
        ctx = setup();
        ctx.prisma.user.findUnique.mockResolvedValue({ passwordHash });
        ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(ready());
        ctx.prisma.diagnosticResult.updateMany.mockResolvedValue({ count: 1 });
    });

    it('đúng mật khẩu -> final + signatureHash, task completed, tính lại tiến độ, phát event', async () => {
        ctx.progress.recomputeForTask.mockResolvedValue({ encounterBecameAwaitingReview: true });
        await sign();

        const { where, data } = ctx.prisma.diagnosticResult.updateMany.mock.calls[0][0];
        expect(where).toMatchObject({ resultId: 'res1', signedAt: null, updatedAt: ready().updatedAt });
        expect(data).toMatchObject({ resultStatus: 'final', signedByUserId: 'tech', signatureHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
        expect(ctx.tasks.markCompleted).toHaveBeenCalledWith('t1', ctx.prisma);
        expect(ctx.progress.recomputeForTask).toHaveBeenCalledWith('t1', ctx.prisma);
        expect(ctx.events.emit).toHaveBeenCalledWith(
            LAB_RESULT_SUBMITTED_EVENT,
            expect.objectContaining({ labResultId: 'res1', notifyCompletion: true }),
        );
    });

    it('sai mật khẩu -> 401, không ký', async () => {
        await expect(sign('sai')).rejects.toBeInstanceOf(UnauthorizedException);
        expect(ctx.prisma.diagnosticResult.updateMany).not.toHaveBeenCalled();
    });

    it('thiếu mật khẩu -> 401', async () => {
        await expect(sign('')).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('sai 5 lần -> lần 6 bị khoá 429 dù đúng mật khẩu; hết 10 phút thì ký được', async () => {
        const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
        for (let i = 0; i < 5; i++) await expect(sign('sai')).rejects.toBeInstanceOf(UnauthorizedException);
        await expect(sign()).rejects.toMatchObject({ status: 429 } as Partial<HttpException>);
        clock.mockReturnValue(1_000_000 + 10 * 60 * 1000 + 1);
        await expect(sign()).resolves.toBeDefined();
        clock.mockRestore();
    });

    it('chưa Complete -> 400', async () => {
        ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(draft());
        await expect(sign()).rejects.toBeInstanceOf(BadRequestException);
    });

    it('KTV khác người Complete -> 403', async () => {
        await expect(sign(PASSWORD, 'tech-2')).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('nội dung bị đổi giữa lúc đọc và ký -> 409, task không completed', async () => {
        ctx.prisma.diagnosticResult.updateMany.mockResolvedValue({ count: 0 });
        await expect(sign()).rejects.toBeInstanceOf(ConflictException);
        expect(ctx.tasks.markCompleted).not.toHaveBeenCalled();
    });

    describe('verifySignature', () => {
        const value = (code: string, n: number) => ({ valueNumeric: n, valueBoolean: null, valueText: null, parameter: { parameterCode: code } });
        const content = { findings: 'ok', values: [value('HGB', 130), value('WBC', 7)] };

        const signedHash = async () => {
            ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(ready(content));
            await sign();
            return ctx.prisma.diagnosticResult.updateMany.mock.calls[0][0].data.signatureHash;
        };
        const verify = async (over: Record<string, any>) => {
            const signatureHash = await signedHash();
            ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(ready({ ...content, signedAt: new Date(), signatureHash, ...over }));
            return ctx.service.verifySignature('res1', 'doc');
        };

        it('nội dung không đổi (kể cả đảo thứ tự giá trị) -> valid', async () => {
            await expect(verify({ values: [...content.values].reverse() })).resolves.toMatchObject({ signed: true, valid: true });
        });

        it.each([
            ['đổi giá trị', { values: [value('HGB', 90), value('WBC', 7)] }],
            ['đổi mô tả', { findings: 'khác' }],
            ['thêm tệp', { attachments: [{ attachmentId: 'a', fileUrl: 'x' }] }],
        ])('%s sau khi ký -> invalid', async (_label, over) => {
            await expect(verify(over)).resolves.toMatchObject({ valid: false });
        });

        it('chưa ký -> signed=false', async () => {
            await expect(ctx.service.verifySignature('res1', 'doc')).resolves.toMatchObject({ signed: false, valid: null });
            expect(ctx.roles.assertActorRole).toHaveBeenLastCalledWith('doc', [ACTOR_ROLE.LAB_STAFF, ACTOR_ROLE.DOCTOR, ACTOR_ROLE.ADMIN]);
        });
    });
});

describe('WF-03 / Result entry — reviewResult (bác sĩ)', () => {
    let ctx: ReturnType<typeof setup>;
    const given = (row: any) => ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(row);
    const data = () => ctx.prisma.diagnosticResult.update.mock.calls[0][0].data;

    beforeEach(() => (ctx = setup()));

    it('kết quả đã ký -> ghi reviewedBy/At; chỉ DOCTOR', async () => {
        given(draft({ signedAt: new Date() }));
        await ctx.service.reviewResult('res1', { overallConclusion: 'BS kết luận' }, 'doc');
        expect(ctx.roles.assertActorRole).toHaveBeenCalledWith('doc', [ACTOR_ROLE.DOCTOR]);
        expect(data()).toMatchObject({ reviewedByUserId: 'doc', reviewedAt: expect.any(Date), overallConclusion: 'BS kết luận' });
    });

    it('không ghi đè kết luận KTV đã ký (nằm trong signatureHash)', async () => {
        given(draft({ signedAt: new Date(), overallConclusion: 'của KTV' }));
        await ctx.service.reviewResult('res1', { overallConclusion: 'đè' }, 'doc');
        expect(data()).not.toHaveProperty('overallConclusion');
    });

    it.each([
        ['chưa ký', draft(), BadRequestException],
        ['đã huỷ', draft({ resultStatus: 'cancelled', signedAt: new Date() }), BadRequestException],
        ['không tồn tại', null, NotFoundException],
    ])('%s -> lỗi', async (_label, row, error) => {
        given(row);
        await expect(ctx.service.reviewResult('res1', {}, 'doc')).rejects.toBeInstanceOf(error);
    });
});
