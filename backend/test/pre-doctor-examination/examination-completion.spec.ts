import { ConflictException } from '@nestjs/common';
import { ClinicalExaminationService } from '../../src/modules/clinical/pre-doctor-examination/clinical-examination/clinical-examination.service';
import { labelFindings } from '../../src/modules/clinical/pre-doctor-examination/clinical-examination/findings-labeler';
import { InitialDiagnosisService } from '../../src/modules/clinical/pre-doctor-examination/initial-diagnosis/initial-diagnosis.service';

const access = () => ({
    prepareWrite: jest.fn().mockResolvedValue({ doctor: { doctorId: 'doc' }, encounter: {} }),
    startExaminationIfNeeded: jest.fn(),
});
const prismaWith = (tx: any) => ({ $transaction: jest.fn((cb: (t: any) => unknown) => cb(tx)) });

describe('labelFindings', () => {
    it('gắn nhãn theo loại, ý lạ vào [Khác], gọi lại không đổi', () => {
        const out = labelFindings('auscultationFindings', 'Ổ van ĐM chủ: âm thổi tâm thu 3/6; Nhịp tim đều, 80 lần/phút; ghi thêm');
        expect(out).toBe('[Ổ van ĐM chủ]: âm thổi tâm thu 3/6; [Nhịp tim]: Nhịp tim đều, 80 lần/phút; [Khác]: ghi thêm');
        expect(labelFindings('auscultationFindings', out)).toBe(out);
        expect(labelFindings('auscultationFindings', '[Ổ van ĐM chủ] âm thổi tâm thu 3/6'))
            .toBe('[Ổ van ĐM chủ]: âm thổi tâm thu 3/6');
    });
});

describe('Save / complete', () => {
    const completedTx = () => ({
        $executeRaw: jest.fn(),
        clinicalExamination: {
            findUnique: jest.fn().mockResolvedValue({ status: 'completed' }),
            upsert: jest.fn(),
            update: jest.fn(),
        },
    });

    it('đã complete thì không lưu / complete lại được', async () => {
        const tx = completedTx();
        const service = new ClinicalExaminationService(prismaWith(tx) as any, access() as any);
        await expect(service.upsert('e', { clinicalNotes: 'x' }, 'u')).rejects.toThrow(ConflictException);
        await expect(service.complete('e', 'u')).rejects.toThrow(ConflictException);
        expect(tx.clinicalExamination.upsert).not.toHaveBeenCalled();
        expect(tx.clinicalExamination.update).not.toHaveBeenCalled();
    });

    it('đã complete thì không sửa được ICD', async () => {
        const icd = { getByCode: jest.fn().mockResolvedValue({ isActive: true, icd10Name: 'n' }) };
        const service = new InitialDiagnosisService(prismaWith(completedTx()) as any, access() as any, icd as any);
        await expect(service.replace('e', { primary: { icd10Code: 'I10' } }, 'u')).rejects.toThrow(ConflictException);
    });

    it('complete chuyển draft -> completed', async () => {
        const tx = {
            $executeRaw: jest.fn(),
            clinicalExamination: {
                findUnique: jest.fn().mockResolvedValue({ status: 'draft' }),
                update: jest.fn().mockResolvedValue({ status: 'completed' }),
            },
            diagnosis: { findFirst: jest.fn().mockResolvedValue({ diagnosisId: 'd' }), updateMany: jest.fn() },
        };
        const service = new ClinicalExaminationService(prismaWith(tx) as any, access() as any);
        await expect(service.complete('e', 'u')).resolves.toEqual({ status: 'completed' });
        expect(tx.clinicalExamination.update).toHaveBeenCalledWith(
            expect.objectContaining({ data: { status: 'completed', completedAt: expect.any(Date) } }),
        );
    });
});

describe('ICD chính / phụ', () => {
    it('primary = true cho ICD chính, false cho ICD phụ, xoá mã không còn gửi', async () => {
        const tx = {
            $executeRaw: jest.fn(),
            clinicalExamination: { findUnique: jest.fn().mockResolvedValue(null) },
            diagnosis: {
                findMany: jest
                    .fn()
                    .mockResolvedValueOnce([
                        { diagnosisId: 'd1', icd10Code: 'I10' },
                        { diagnosisId: 'd2', icd10Code: 'J20.9' },
                    ])
                    .mockResolvedValueOnce([]),
                update: jest.fn(),
                create: jest.fn(),
                deleteMany: jest.fn(),
            },
            diagnosticOrder: { count: jest.fn().mockResolvedValue(0) },
            prescription: { count: jest.fn().mockResolvedValue(0) },
        };
        const icd = { getByCode: jest.fn().mockResolvedValue({ isActive: true, icd10Name: 'n' }) };
        const service = new InitialDiagnosisService(prismaWith(tx) as any, access() as any, icd as any);

        await service.replace('e', { primary: { icd10Code: 'I50.9' }, secondary: [{ icd10Code: 'I10' }] }, 'u');

        expect(tx.diagnosis.deleteMany).toHaveBeenCalledWith({ where: { diagnosisId: { in: ['d2'] } } });
        expect(tx.diagnosis.create.mock.calls[0][0].data).toMatchObject({ icd10Code: 'I50.9', isPrimary: true });
        expect(tx.diagnosis.update.mock.calls[0][0].data).toMatchObject({ isPrimary: false });
    });
});
