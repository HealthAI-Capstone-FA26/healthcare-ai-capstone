import { BadRequestException, ConflictException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { assertFileSignature, isExternalUrl } from '../../src/modules/lab-test/lab-result-entry/diagnostic-upload.config';
import { LabResultService } from '../../src/modules/lab-test/lab-result-entry/lab-result.service';
import { LAB_RESULT_SUBMITTED_EVENT } from '../../src/modules/lab-test/lab-anomaly/events/lab-result-submitted.event';
import { buildPublicReadPolicy, PUBLIC_READ_PREFIXES } from '../../src/common/configs/upload.config';

// @nestjs/event-emitter phát hành ESM — Jest (CJS) không nạp được; chỉ cần kiểu cho constructor nên mock rỗng.
jest.mock('../../src/modules/lab-test/lab-ocr/lab-ocr.service', () => ({ LabOcrService: class {} }));
jest.mock('@nestjs/event-emitter', () => ({ EventEmitter2: class {}, OnEvent: () => () => undefined }));
jest.mock('../../src/modules/lab-test/lab-task-intake/lab-task.service', () => ({ LabTaskService: class {} }));
jest.mock('../../src/modules/lab-test/lab-task-intake/diagnostic-progress.service', () => ({ DiagnosticProgressService: class {} }));
jest.mock('../../src/modules/lab-test/lab-result-entry/diagnostic-upload.config', () => {
    const actual = jest.requireActual('../../src/modules/lab-test/lab-result-entry/diagnostic-upload.config');
    return { ...actual, presignDiagnosticFile: jest.fn(async (key: string) => `https://minio.local/signed/${key}?X-Amz-Expires=900`) };
});

const file = (mimetype: string, bytes: Buffer, originalname = 'f.bin') => ({ buffer: bytes, mimetype, originalname }) as any;
const pad = (head: number[], offset = 0, len = 256) => {
    const b = Buffer.alloc(len);
    Buffer.from(head).copy(b, offset);
    return b;
};

describe('assertFileSignature — kiểm tra nội dung thật của tệp', () => {
    const JPEG = pad([0xff, 0xd8, 0xff, 0xe0]);
    const PNG = pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const DICOM = pad([0x44, 0x49, 0x43, 0x4d], 128, 300);

    it('chấp nhận JPEG/PNG/DICOM/PDF/MP4 hợp lệ', () => {
        expect(() => assertFileSignature(file('image/jpeg', JPEG), 'image')).not.toThrow();
        expect(() => assertFileSignature(file('image/png', PNG), 'image')).not.toThrow();
        expect(() => assertFileSignature(file('application/dicom', DICOM), 'dicom')).not.toThrow();
        expect(() => assertFileSignature(file('application/octet-stream', DICOM), 'dicom')).not.toThrow();
        expect(() => assertFileSignature(file('application/pdf', Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(64)])), 'pdf')).not.toThrow();
        expect(() => assertFileSignature(file('video/mp4', pad([0x66, 0x74, 0x79, 0x70], 4)), 'video')).not.toThrow();
    });

    it('từ chối MIME giả: file .exe khai báo image/jpeg', () => {
        const exe = pad([0x4d, 0x5a, 0x90, 0x00]);
        expect(() => assertFileSignature(file('image/jpeg', exe, 'x.jpg'), 'image')).toThrow(BadRequestException);
    });

    it('từ chối JPEG khai báo là PNG, DICOM thiếu DICM, octet-stream cho fileType image', () => {
        expect(() => assertFileSignature(file('image/png', JPEG), 'image')).toThrow(/không phải PNG/);
        expect(() => assertFileSignature(file('application/dicom', pad([1, 2, 3], 0, 300)), 'dicom')).toThrow(/DICM/);
        expect(() => assertFileSignature(file('application/octet-stream', JPEG), 'image')).toThrow(BadRequestException);
        expect(() => assertFileSignature(file('image/jpeg', JPEG), 'dicom')).toThrow(/không khớp MIME/);
    });

    it('từ chối script shebang, ELF và tệp rỗng', () => {
        expect(() => assertFileSignature(file('application/octet-stream', Buffer.from('#!/bin/sh\nrm -rf /\n__________'), 'a.sh'), 'raw_export')).toThrow(/thực thi/);
        expect(() => assertFileSignature(file('application/octet-stream', pad([0x7f, 0x45, 0x4c, 0x46]), 'a'), 'raw_export')).toThrow(/thực thi/);
        expect(() => assertFileSignature(file('image/jpeg', Buffer.alloc(0)), 'image')).toThrow(/rỗng/);
    });

    it('isExternalUrl', () => {
        expect(isExternalUrl('https://pacs.example.com/a.dcm')).toBe(true);
        expect(isExternalUrl('diagnostic-attachments/abc/1.jpg')).toBe(false);
    });
});

describe('bucket policy — ảnh y khoa không còn công khai', () => {
    it('chỉ cho đọc công khai các prefix được liệt kê, không dùng wildcard toàn bucket', () => {
        const policy = buildPublicReadPolicy('app-uploads');
        const resources = policy.Statement[0].Resource;
        expect(resources).toEqual(PUBLIC_READ_PREFIXES.map((p) => `arn:aws:s3:::app-uploads/${p}/*`));
        expect(resources).not.toContain('arn:aws:s3:::app-uploads/*');
        expect(resources.some((r) => r.includes('diagnostic-attachments'))).toBe(false);
        expect(resources.some((r) => r.includes('ecg'))).toBe(false);
    });
});

/** Dựng LabResultService với mock — tập trung vào vòng đời nhập -> Complete -> ký. */
function makeService(opts: {
    resultKind?: string; modality?: string; taskStatus?: string; attachments?: { fileType: string }[];
    role?: 'LAB_STAFF' | 'DOCTOR' | 'PATIENT'; completedAt?: Date | null; completedBy?: string | null; signedAt?: Date | null;
    savedValues?: number; passwordHash?: string;
} = {}) {
    const state = { events: [] as any[] };
    const service = { serviceId: 's1', resultKind: opts.resultKind ?? 'image_report', modality: opts.modality ?? 'echo', serviceName: 'Siêu âm tim' };
    const resultRow = () => ({
        resultId: 'r1', taskId: 't1', findings: 'Mô tả TTE', overallConclusion: null, resultStatus: 'preliminary',
        completedAt: opts.completedAt ?? null, completedByUserId: opts.completedBy ?? null, signedAt: opts.signedAt ?? null, updatedAt: new Date('2026-12-12'),
        attachments: opts.attachments ?? [],
        values: Array.from({ length: opts.savedValues ?? 0 }, () => ({ resultValueId: 'v', valueNumeric: null, valueBoolean: null, valueText: null, parameter: { parameterCode: 'X' } })),
        task: { taskId: 't1', status: opts.taskStatus ?? 'in_progress', orderItem: { serviceId: 's1', service } },
    });
    const tx: any = {
        diagnosticResult: { create: jest.fn(async () => ({ resultId: 'r1' })), update: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })) },
        diagnosticResultAttachment: { create: jest.fn() },
    };
    const prisma: any = {
        diagnosticTask: { findUniqueOrThrow: jest.fn(async () => ({ taskId: 't1', startedAt: new Date(), result: null, orderItem: { service } })) },
        diagnosticResult: { findUnique: jest.fn(async () => resultRow()), update: jest.fn(async () => ({})) },
        resultParameter: { findMany: jest.fn(async () => [{ parameterId: 'p1', parameterCode: 'HGB' }, { parameterId: 'p2', parameterCode: 'WBC' }]) },
        resultValue: { findMany: jest.fn(async () => []) },
        user: { findUnique: jest.fn(async () => ({ passwordHash: opts.passwordHash ?? '' })) },
        ecgRecording: { count: jest.fn(async () => 0) },
        $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const labTaskService: any = { assertReadyForResultEntry: jest.fn(async () => ({})), markCompleted: jest.fn(async () => ({})) };
    const progress: any = { recomputeForTask: jest.fn(async () => ({ encounterBecameAwaitingReview: true })) };
    const emitter: any = { emit: jest.fn((name: string, payload: any) => state.events.push({ name, payload })) };
    const roles: any = {
        assertActorRole: jest.fn(async (_u: string, allowed: string[]) => {
            if (!allowed.includes(opts.role ?? 'LAB_STAFF')) throw new ForbiddenException('role');
        }),
    };
    const svc = new LabResultService(prisma, labTaskService, progress, emitter, roles, {} as any);
    jest.spyOn(svc, 'getById').mockResolvedValue({ resultId: 'r1' } as any);
    return { svc, state, labTaskService, progress, tx, prisma };
}

describe('LabResultService — nhập nháp -> Complete -> ký số', () => {
    it('submit chỉ lưu NHÁP: không chốt task, không cho resultStatus final', async () => {
        const { svc, labTaskService } = makeService();
        await svc.submitResult('t1', { findings: 'EF 60%' } as any, 'u1');
        expect(labTaskService.markCompleted).not.toHaveBeenCalled();
        await expect(svc.submitResult('t1', { findings: 'x', resultStatus: 'final' } as any, 'u1')).rejects.toThrow(/bản nháp/);
    });

    it('submit có chỉ số: phát event detection (cảnh báo realtime) nhưng notifyCompletion = false', async () => {
        const { svc, state, prisma } = makeService({ resultKind: 'parametric', modality: 'blood_test' });
        prisma.resultParameter.findMany.mockResolvedValue([{ parameterId: 'p1', parameterCode: 'HGB', serviceId: 's1', dataType: 'numeric' }]);
        await svc.submitResult('t1', { values: [{ parameterId: 'p1', valueNumeric: 12.5 }] } as any, 'u1');
        expect(state.events).toHaveLength(1);
        expect(state.events[0].payload.notifyCompletion).toBe(false);
    });

    it('nhập tay chỉ số máu ngoài khoảng sinh lý bị chặn (Hb 112 g/dL)', async () => {
        const { svc, prisma } = makeService({ resultKind: 'parametric', modality: 'blood_test' });
        prisma.resultParameter.findMany.mockResolvedValue([{ parameterId: 'p1', parameterCode: 'HGB', serviceId: 's1', dataType: 'numeric' }]);
        await expect(svc.submitResult('t1', { values: [{ parameterId: 'p1', valueNumeric: 112 }] } as any, 'u1')).rejects.toThrow(/khoảng sinh lý/);
    });

    it('Complete báo cáo hình ảnh: cần hình hoặc lý do; KHÔNG chốt task', async () => {
        const noImg = makeService();
        await expect(noImg.svc.completeResult('r1', {}, 'u1')).rejects.toThrow(/Chưa có hình ảnh/);
        const ok = makeService({ attachments: [{ fileType: 'image' }] });
        await ok.svc.completeResult('r1', {}, 'u1');
        expect(ok.tx.diagnosticResult.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { resultId: 'r1', signedAt: null }, data: expect.objectContaining({ completedByUserId: 'u1' }) }));
        expect(ok.labTaskService.markCompleted).not.toHaveBeenCalled();
    });

    it('Complete panel máu thiếu chỉ số bị chặn', async () => {
        const { svc } = makeService({ resultKind: 'parametric', modality: 'blood_test', savedValues: 1 });
        await expect(svc.completeResult('r1', {}, 'u1')).rejects.toThrow(/đủ 2 chỉ số/);
    });

    it('chỉ LAB_STAFF được Complete / ký', async () => {
        const { svc } = makeService({ role: 'PATIENT' });
        await expect(svc.completeResult('r1', {}, 'u1')).rejects.toThrow(ForbiddenException);
        await expect(svc.signResult('r1', { password: 'x' }, 'u1')).rejects.toThrow(ForbiddenException);
    });

    describe('ký số', () => {
        const hash = bcrypt.hashSync('Secret#123', 4);

        it('sai mật khẩu -> 401; chưa Complete -> 400; người khác Complete -> 403', async () => {
            const wrongPw = makeService({ passwordHash: hash, completedAt: new Date(), completedBy: 'u1' });
            await expect(wrongPw.svc.signResult('r1', { password: 'bad' }, 'u1')).rejects.toThrow(UnauthorizedException);
            const notCompleted = makeService({ passwordHash: hash });
            await expect(notCompleted.svc.signResult('r1', { password: 'Secret#123' }, 'u1')).rejects.toThrow(/chưa được Complete/);
            const other = makeService({ passwordHash: hash, completedAt: new Date(), completedBy: 'u2' });
            await expect(other.svc.signResult('r1', { password: 'Secret#123' }, 'u1')).rejects.toThrow(ForbiddenException);
        });

        it('khoá sau 5 lần sai mật khẩu', async () => {
            const { svc } = makeService({ passwordHash: hash, completedAt: new Date(), completedBy: 'u1' });
            for (let i = 0; i < 5; i++) await expect(svc.signResult('r1', { password: 'bad' }, 'u1')).rejects.toThrow(UnauthorizedException);
            await expect(svc.signResult('r1', { password: 'Secret#123' }, 'u1')).rejects.toThrow(/quá nhiều lần/);
        });

        it('ký thành công: final + hash + task completed + tính lại encounter + event notifyCompletion', async () => {
            const { svc, tx, labTaskService, progress, state } = makeService({ passwordHash: hash, completedAt: new Date(), completedBy: 'u1' });
            await svc.signResult('r1', { password: 'Secret#123' }, 'u1');
            const call = tx.diagnosticResult.updateMany.mock.calls[0][0];
            expect(call.data).toMatchObject({ resultStatus: 'final', signedByUserId: 'u1' });
            expect(call.data.signatureHash).toMatch(/^[0-9a-f]{64}$/);
            expect(labTaskService.markCompleted).toHaveBeenCalledWith('t1', tx);
            expect(progress.recomputeForTask).toHaveBeenCalled();
            expect(state.events[0].payload.notifyCompletion).toBe(true);
        });

        it('CAS thất bại (nội dung vừa bị sửa) -> 409, không chốt task', async () => {
            const { svc, tx, labTaskService } = makeService({ passwordHash: hash, completedAt: new Date(), completedBy: 'u1' });
            tx.diagnosticResult.updateMany.mockResolvedValue({ count: 0 });
            await expect(svc.signResult('r1', { password: 'Secret#123' }, 'u1')).rejects.toThrow(ConflictException);
            expect(labTaskService.markCompleted).not.toHaveBeenCalled();
        });
    });

    it('đã ký thì khoá: sửa / đính kèm bị 409; chưa ký thì sửa được', async () => {
        const signed = makeService({ signedAt: new Date(), taskStatus: 'completed' });
        await expect(signed.svc.updateResult('r1', { findings: 'x' }, 'u1')).rejects.toThrow(ConflictException);
        await expect(signed.svc.addAttachment('r1', { fileType: 'image', fileUrl: 'k' } as any, 'u1')).rejects.toThrow(ConflictException);
        const draft = makeService({ completedAt: new Date(), completedBy: 'u1' });
        await draft.svc.updateResult('r1', { findings: 'sửa' }, 'u1');
        expect(draft.tx.diagnosticResult.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { resultId: 'r1', signedAt: null }, data: expect.objectContaining({ completedAt: null, completedByUserId: null }) }));
    });

    it('race với bước ký: kết quả vừa bị ký giữa lúc đọc và lúc ghi -> 409 (updateResult / đính kèm / xoá tệp / Complete)', async () => {
        const mk = () => { const h = makeService(); h.tx.diagnosticResult.updateMany.mockResolvedValue({ count: 0 }); return h; };
        await expect(mk().svc.updateResult('r1', { findings: 'x' }, 'u1')).rejects.toThrow(ConflictException);
        await expect(mk().svc.addAttachment('r1', { fileType: 'image', fileUrl: 'k' } as any, 'u1')).rejects.toThrow(ConflictException);
        await expect(mk().svc.completeResult('r1', { noImageReason: 'Máy hỏng không chụp được' }, 'u1')).rejects.toThrow(ConflictException);
        const del = mk();
        del.prisma.diagnosticResultAttachment = { findUnique: jest.fn(async () => ({ attachmentId: 'a1', resultId: 'r1' })) };
        del.tx.diagnosticResultAttachment.delete = jest.fn();
        await expect(del.svc.deleteAttachment('a1', 'u1')).rejects.toThrow(ConflictException);
        expect(del.tx.diagnosticResultAttachment.delete).not.toHaveBeenCalled();
    });

    it('Complete báo cáo hình ảnh không có hình: ghi chú lý do nằm CÙNG giao dịch với completedAt, và không nhân đôi khi Complete lại', async () => {
        const h = makeService({ attachments: [] });
        await h.svc.completeResult('r1', { noImageReason: 'Máy hỏng không chụp được' }, 'u1');
        const data = h.tx.diagnosticResult.updateMany.mock.calls[0][0].data;
        expect(data.findings).toContain('[Không có hình ảnh đính kèm: Máy hỏng không chụp được]');
        expect(data.completedAt).toBeInstanceOf(Date);
        expect(h.prisma.diagnosticResult.update).not.toHaveBeenCalled();
        // findings đã chứa sẵn ghi chú -> không thêm lần nữa
        const again = makeService({ attachments: [] });
        again.prisma.diagnosticResult.findUnique.mockImplementation(async () => ({
            resultId: 'r1', taskId: 't1', findings: 'Mô tả TTE\n[Không có hình ảnh đính kèm: Máy hỏng không chụp được]', overallConclusion: null, resultStatus: 'preliminary',
            completedAt: null, completedByUserId: null, signedAt: null, updatedAt: new Date(), attachments: [], values: [],
            task: { taskId: 't1', status: 'in_progress', orderItem: { serviceId: 's1', service: { serviceId: 's1', resultKind: 'image_report', modality: 'echo', serviceName: 'Siêu âm tim' } } },
        }));
        await again.svc.completeResult('r1', { noImageReason: 'Máy hỏng không chụp được' }, 'u1');
        expect(again.tx.diagnosticResult.updateMany.mock.calls[0][0].data.findings).toBeUndefined();
    });

    it('chữ ký không bị phá bởi bác sĩ duyệt: reviewResult không ghi overallConclusion, và từ chối ghi đè kết luận đã ký', async () => {
        const h = makeService({ role: 'DOCTOR', signedAt: new Date(), taskStatus: 'completed' });
        await h.svc.reviewResult('r1', {}, 'd1');
        expect(h.prisma.diagnosticResult.update.mock.calls[0][0].data).toEqual({ reviewedByUserId: 'd1', reviewedAt: expect.any(Date) });
        await expect(h.svc.reviewResult('r1', { overallConclusion: 'Kết luận khác' }, 'd1')).rejects.toThrow(/đã ký/);
    });

    it("không cho đặt 'cancelled' qua PATCH (task sẽ kẹt in_progress)", async () => {
        const { svc } = makeService();
        await expect(svc.updateResult('r1', { resultStatus: 'cancelled' } as any, 'u1')).rejects.toThrow(/preliminary/);
    });

    it('bác sĩ chỉ duyệt được kết quả đã ký', async () => {
        const { svc } = makeService({ role: 'DOCTOR' });
        await expect(svc.reviewResult('r1', {}, 'd1')).rejects.toThrow(/chưa được kỹ thuật viên ký/);
    });
});
