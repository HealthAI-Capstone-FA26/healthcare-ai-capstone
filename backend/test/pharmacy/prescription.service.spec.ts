import { BadRequestException, ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { PrescriptionService } from '../../src/modules/pharmacy/prescription/prescription.service';
import { EncounterStatus } from '../../src/common/utils/encounter-status.util';
import { ACTOR_ROLE } from '../../src/common/constants/actor-role.constant';

describe('PrescriptionService - Function 20: create & F-13', () => {
    let service: PrescriptionService;
    let mockPrisma: any;
    let mockDoctorService: any;
    let mockActorRoleService: any;
    let mockTx: any;

    const currentUser = { userId: 'user-doc-01', email: 'doc@clinic.vn', roles: [ACTOR_ROLE.DOCTOR] } as any;
    const doctor = { doctorId: 'doc-01', userId: 'user-doc-01', fullName: 'BS. Nguyễn Văn Tim' };
    const encounterId = 'enc-01';
    const diagnosisId = 'diag-final-01';

    const baseDto = {
        encounterId,
        diagnosisId,
        items: [
            {
                drugId: 'drug-atorvastatin',
                quantity: 30,
                dosage: '20mg',
                routeCode: 'PO',
                frequency: '1 viên/tối',
                durationDays: 30,
                instruction: 'Uống sau ăn tối',
            },
            {
                drugId: 'drug-amlodipine',
                quantity: 30,
                dosage: '5mg',
                routeCode: 'PO',
                frequency: '1 viên/sáng',
                durationDays: 30,
                instruction: 'Uống buổi sáng',
            },
        ],
    };

    const activeDrugs = [
        { drugId: 'drug-atorvastatin', drugCode: 'ATOR20', drugName: 'Atorvastatin 20mg', isActive: true },
        { drugId: 'drug-amlodipine', drugCode: 'AMLO5', drugName: 'Amlodipine 5mg', isActive: true },
    ];

    beforeEach(() => {
        mockTx = {
            prescription: {
                create: jest.fn(),
                update: jest.fn(),
            },
            prescriptionItem: {
                deleteMany: jest.fn(),
            },
        };

        mockPrisma = {
            diagnosis: {
                findUnique: jest.fn().mockResolvedValue({
                    diagnosisId,
                    encounterId,
                    doctorId: doctor.doctorId,
                    diagnosisType: 'final',
                }),
            },
            encounter: {
                findUnique: jest.fn().mockResolvedValue({
                    encounterId,
                    doctorId: doctor.doctorId,
                    status: EncounterStatus.AWAITING_REVIEW,
                }),
            },
            drugCatalog: {
                findMany: jest.fn().mockResolvedValue(activeDrugs),
            },
            prescription: {
                findUnique: jest.fn(),
                update: jest.fn(),
                findMany: jest.fn(),
            },
            $transaction: jest.fn((cb: (tx: any) => Promise<unknown>) => cb(mockTx)),
        };

        mockDoctorService = {
            findByUserId: jest.fn().mockResolvedValue(doctor),
        };

        mockActorRoleService = {
            assertActorRole: jest.fn().mockResolvedValue(undefined),
        };

        service = new PrescriptionService(
            mockPrisma,
            mockDoctorService,
            mockActorRoleService,
        );
    });

    // TC-F20-01 [Normal]
    it('TC-F20-01 [Normal]: should create draft prescription when diagnosis is final and encounter is awaiting_review', async () => {
        const created = {
            prescriptionId: 'rx-01',
            prescriptionCode: 'DT000001',
            encounterId,
            diagnosisId,
            doctorId: doctor.doctorId,
            status: 'draft',
            items: baseDto.items,
        };

        mockTx.prescription.create.mockResolvedValue(created);
        mockPrisma.prescription.findUnique.mockResolvedValueOnce(null); // generatePrescriptionCode uniqueness check

        const result = await service.create(baseDto as any, currentUser);

        expect(mockActorRoleService.assertActorRole).toHaveBeenCalledWith(currentUser.userId, [ACTOR_ROLE.DOCTOR]);
        expect(mockTx.prescription.create).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    encounterId,
                    diagnosisId,
                    doctorId: doctor.doctorId,
                    status: 'draft',
                }),
            }),
        );
        expect(result.status).toBe('draft');
    });

    // TC-F20-02 [Abnormal]
    it('TC-F20-02 [Abnormal]: should throw NotFoundException when diagnosisId does not exist', async () => {
        mockPrisma.diagnosis.findUnique.mockResolvedValue(null);

        await expect(service.create(baseDto as any, currentUser)).rejects.toThrow(NotFoundException);
        expect(mockTx.prescription.create).not.toHaveBeenCalled();
    });

    // TC-F20-03 [Abnormal]
    it('TC-F20-03 [Abnormal]: should throw ForbiddenException when diagnosis belongs to another doctor', async () => {
        mockPrisma.diagnosis.findUnique.mockResolvedValue({
            diagnosisId,
            encounterId,
            doctorId: 'doc-other',
            diagnosisType: 'final',
        });

        await expect(service.create(baseDto as any, currentUser)).rejects.toThrow(ForbiddenException);
        expect(mockTx.prescription.create).not.toHaveBeenCalled();
    });

    // TC-F20-04 [Abnormal]
    it('TC-F20-04 [Abnormal]: should throw ForbiddenException when encounter status is not awaiting_review', async () => {
        mockPrisma.encounter.findUnique.mockResolvedValue({
            encounterId,
            doctorId: doctor.doctorId,
            status: EncounterStatus.AWAITING_DIAGNOSTICS,
        });

        await expect(service.create(baseDto as any, currentUser)).rejects.toThrow(ForbiddenException);
        expect(mockTx.prescription.create).not.toHaveBeenCalled();
    });

    // TC-F20-05 [Abnormal]
    it('TC-F20-05 [Abnormal]: should throw BadRequestException when prescription contains an inactive drug', async () => {
        mockPrisma.drugCatalog.findMany.mockResolvedValue([
            { drugId: 'drug-atorvastatin', drugCode: 'ATOR20', drugName: 'Atorvastatin 20mg', isActive: false },
            { drugId: 'drug-amlodipine', drugCode: 'AMLO5', drugName: 'Amlodipine 5mg', isActive: true },
        ]);

        await expect(service.create(baseDto as any, currentUser)).rejects.toThrow(BadRequestException);
        expect(mockTx.prescription.create).not.toHaveBeenCalled();
    });

    // TC-F20-06 [Boundary] - prescribing directly on an initial diagnosis (Encounter in_progress)
    it('TC-F20-06 [Boundary]: should create draft prescription when prescribing directly on an initial diagnosis', async () => {
        const created = {
            prescriptionId: 'rx-06',
            prescriptionCode: 'DT000006',
            encounterId,
            diagnosisId,
            doctorId: doctor.doctorId,
            status: 'draft',
            items: baseDto.items,
        };

        mockPrisma.diagnosis.findUnique.mockResolvedValue({
            diagnosisId,
            encounterId,
            doctorId: doctor.doctorId,
            diagnosisType: 'initial',
        });
        mockPrisma.encounter.findUnique.mockResolvedValue({
            encounterId,
            doctorId: doctor.doctorId,
            status: EncounterStatus.IN_PROGRESS,
        });
        mockTx.prescription.create.mockResolvedValue(created);
        mockPrisma.prescription.findUnique.mockResolvedValueOnce(null);

        const result = await service.create(baseDto as any, currentUser);

        expect(mockTx.prescription.create).toHaveBeenCalled();
        expect(result.status).toBe('draft');
    });

    // Additional Feature Tests for F-13 (updateItems, cancel)
    it('F-13 [Normal]: updateItems should replace items on draft prescription', async () => {
        const draftRx = { prescriptionId: 'rx-01', doctorId: doctor.doctorId, status: 'draft' };
        const updatedRx = { ...draftRx, items: [baseDto.items[0]] };

        mockPrisma.prescription.findUnique.mockResolvedValueOnce(draftRx);
        mockTx.prescription.update.mockResolvedValueOnce(updatedRx);
        mockPrisma.drugCatalog.findMany.mockResolvedValue([activeDrugs[0]]);

        const result = await service.updateItems('rx-01', { items: [baseDto.items[0]] } as any, currentUser);

        expect(mockTx.prescriptionItem.deleteMany).toHaveBeenCalledWith({ where: { prescriptionId: 'rx-01' } });
        expect(result).toEqual(updatedRx);
    });

    it('F-13 [Abnormal]: updateItems should throw ForbiddenException when prescription is not in draft status', async () => {
        mockPrisma.prescription.findUnique.mockResolvedValue({
            prescriptionId: 'rx-01',
            doctorId: doctor.doctorId,
            status: 'signed',
        });

        await expect(service.updateItems('rx-01', { items: [baseDto.items[0]] } as any, currentUser)).rejects.toThrow(
            ForbiddenException,
        );
    });

    it('F-13 [Normal/Abnormal]: cancel should transition draft to cancelled and reject already cancelled', async () => {
        mockPrisma.prescription.findUnique.mockResolvedValueOnce({
            prescriptionId: 'rx-01',
            doctorId: doctor.doctorId,
            status: 'draft',
        });
        mockPrisma.prescription.update.mockResolvedValueOnce({
            prescriptionId: 'rx-01',
            status: 'cancelled',
        });

        const cancelled = await service.cancel('rx-01', currentUser);
        expect(cancelled.status).toBe('cancelled');

        mockPrisma.prescription.findUnique.mockResolvedValueOnce({
            prescriptionId: 'rx-01',
            doctorId: doctor.doctorId,
            status: 'cancelled',
        });
        await expect(service.cancel('rx-01', currentUser)).rejects.toThrow(BadRequestException);
    });

    it('F-13 [Normal/Abnormal]: sign should verify doctor password via bcrypt before signing', async () => {
        const passwordHash = await bcrypt.hash('DoctorSecret@123', 4);
        mockPrisma.user = { findUnique: jest.fn().mockResolvedValue({ passwordHash }) };

        // Sai mật khẩu -> 401 Unauthorized, không ký đơn
        await expect(
            service.sign('rx-01', { password: 'WrongPassword' }, currentUser),
        ).rejects.toThrow(UnauthorizedException);
        expect(mockPrisma.prescription.update).not.toHaveBeenCalled();

        // Đúng mật khẩu -> chuyển draft -> signed
        mockPrisma.prescription.findUnique.mockResolvedValueOnce({
            prescriptionId: 'rx-01',
            doctorId: doctor.doctorId,
            status: 'draft',
            _count: { items: 1 },
        });
        mockPrisma.prescription.update.mockResolvedValueOnce({
            prescriptionId: 'rx-01',
            status: 'signed',
            signedAt: new Date(),
        });

        const signed = await service.sign('rx-01', { password: 'DoctorSecret@123' }, currentUser);
        expect(signed.status).toBe('signed');
        expect(mockPrisma.prescription.update).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { prescriptionId: 'rx-01' },
                data: expect.objectContaining({ status: 'signed', signedAt: expect.any(Date) }),
            }),
        );
    });

    it('F-13 [Normal]: addItem, updateItem, removeItem should manage individual items on draft prescription', async () => {
        const draftRx = { prescriptionId: 'rx-01', doctorId: doctor.doctorId, status: 'draft' };
        mockPrisma.prescriptionItem = {
            create: jest.fn().mockResolvedValue({ prescriptionItemId: 'item-new' }),
            findUnique: jest.fn().mockResolvedValue({ prescriptionItemId: 'item-new', prescriptionId: 'rx-01' }),
            update: jest.fn().mockResolvedValue({ prescriptionItemId: 'item-new' }),
            delete: jest.fn().mockResolvedValue({ prescriptionItemId: 'item-new' }),
        };
        mockPrisma.drugCatalog.findMany.mockResolvedValue([activeDrugs[0]]);
        mockPrisma.prescription.findUnique
            .mockResolvedValueOnce(draftRx)
            .mockResolvedValueOnce({ ...draftRx, items: [baseDto.items[0]] })
            .mockResolvedValueOnce(draftRx)
            .mockResolvedValueOnce({ ...draftRx, items: [{ ...baseDto.items[0], quantity: 30 }] })
            .mockResolvedValueOnce(draftRx)
            .mockResolvedValueOnce({ ...draftRx, items: [] });

        await service.addItem('rx-01', baseDto.items[0] as any, currentUser);
        expect(mockPrisma.prescriptionItem.create).toHaveBeenCalledTimes(1);

        await service.updateItem('rx-01', 'item-new', { quantity: 30, dosage: '2 viên/lần' }, currentUser);
        expect(mockPrisma.prescriptionItem.update).toHaveBeenCalledWith(
            expect.objectContaining({ where: { prescriptionItemId: 'item-new' } }),
        );

        await service.removeItem('rx-01', 'item-new', currentUser);
        expect(mockPrisma.prescriptionItem.delete).toHaveBeenCalledWith({
            where: { prescriptionItemId: 'item-new' },
        });
    });
});
