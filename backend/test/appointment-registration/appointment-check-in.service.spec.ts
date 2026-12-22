import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AppointmentCheckInService } from '../../src/modules/patient-flow/appointment-registration/appointment/appointment-check-in.service';
import { ConsentService } from '../../src/modules/patient-flow/reception-intake/consent/consent.service';
import { evaluateCheckInWindow } from '../../src/common/utils/check-in-window.util';
import * as hospitalClock from '../../src/common/utils/hospital-clock.util';

const SLOT_START = new Date('2026-12-15T09:30:00.000Z');
const SLOT_END = new Date('2026-12-15T11:30:00.000Z');
const receptionist: any = { userId: 'rec-01', email: 'rec@hospital.vn', permissions: ['appointment:update:all'] };

describe('AppointmentCheckInService (Phase 5 — check-in online & follow-up)', () => {
  let service: AppointmentCheckInService;
  let prisma: any;
  let encounterService: any;
  let consentService: any;
  let chiefComplaintService: any;
  let identityVerificationService: any;
  let invoiceService: any;

  const basePatient = {
    patientId: 'pat-01',
    identityNumber: '079090001234',
    phoneNumber: '0901234567',
    status: 'draft',
  };

  const baseOnlineAppt = {
    appointmentId: 'apt-01',
    patientId: 'pat-01',
    doctorId: 'doc-01',
    bookingChannel: 'online',
    appointmentType: 'initial',
    status: 'confirmed',
    seatCounted: true,
    reasonForVisit: 'Đau ngực nhẹ',
    appointmentDate: SLOT_START,
    patient: basePatient,
    slot: { slotId: 'slot-01', slotStartTime: SLOT_START, slotEndTime: SLOT_END },
  };

  const validDto: any = {
    identityNumber: '079090001234',
    phoneNumber: '0901234567',
    counterNumber: 'Quầy 1',
    consentAccepted: true,
    symptoms: 'Đau ngực khi gắng sức',
    symptomOnsetDate: '2026-12-10',
    painLevel: 7,
  };

  beforeEach(() => {
    jest.spyOn(hospitalClock, 'getHospitalWallClockNow').mockReturnValue(new Date('2026-12-15T09:30:00.000Z'));

    prisma = {
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      appointment: {
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      receptionCheckin: {
        create: jest.fn().mockResolvedValue({ checkinId: 'chk-01', checkinTime: new Date('2026-12-15T09:30:00.000Z') }),
      },
      invoice: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    encounterService = {
      createFromCheckin: jest.fn().mockResolvedValue({ encounterId: 'enc-01', patientId: 'pat-01', status: 'arrived' }),
      completeRegistrationInTx: jest.fn().mockResolvedValue({
        encounter: { encounterId: 'enc-01', status: 'registered' },
        triageQueueEntry: { queueEntryId: 'tq-01', status: 'waiting', queueOrder: 1 },
        assignedNurse: { userId: 'nurse-01', email: 'n@h.vn', fullName: 'Y tá 1' },
        message: 'ok',
      }),
    };
    consentService = {
      signMandatoryPoliciesInTx: jest.fn().mockResolvedValue([]),
    };
    chiefComplaintService = {
      upsertInTx: jest.fn().mockResolvedValue({ complaintId: 'cc-01' }),
    };
    identityVerificationService = {
      recordVerifiedInTx: jest.fn().mockResolvedValue({ verificationId: 'iv-01' }),
    };
    invoiceService = {
      generate: jest.fn().mockResolvedValue({ invoiceId: 'inv-fu-01', totalAmount: 150000 }),
    };

    service = new AppointmentCheckInService(
      prisma,
      encounterService,
      consentService,
      chiefComplaintService,
      identityVerificationService,
      invoiceService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('evaluateCheckInWindow (time boundaries)', () => {
    const slot = { slotStartTime: SLOT_START, slotEndTime: SLOT_END };
    const appt = { appointmentDate: SLOT_START };

    it('rejects before slot start, allows start and last minute (11:30:59), marks late at 11:31:00', () => {
      expect(evaluateCheckInWindow(appt, slot, new Date('2026-12-15T09:29:59.000Z'))).toBe('too_early');
      expect(evaluateCheckInWindow(appt, slot, new Date('2026-12-15T09:30:00.000Z'))).toBe('ok');
      expect(evaluateCheckInWindow(appt, slot, new Date('2026-12-15T11:30:59.000Z'))).toBe('ok');
      expect(evaluateCheckInWindow(appt, slot, new Date('2026-12-15T11:31:00.000Z'))).toBe('late');
    });
  });

  describe('online check-in', () => {
    it('succeeds at exact slot start (09:30:00) and at last minute (11:30:59), completing full registration into triage in one transaction', async () => {
      jest.spyOn(hospitalClock, 'getHospitalWallClockNow').mockReturnValue(new Date('2026-12-15T11:30:59.000Z'));
      prisma.appointment.findUnique.mockResolvedValue(baseOnlineAppt);
      prisma.appointment.findUniqueOrThrow.mockResolvedValue({ ...baseOnlineAppt, status: 'checked_in' });

      const res: any = await service.checkIn('apt-01', validDto, receptionist, { ipAddress: '127.0.0.1' });

      expect(res.appointment.status).toBe('checked_in');
      expect(res.encounter.status).toBe('registered');
      expect(res.triageQueueEntry.status).toBe('waiting');
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(encounterService.createFromCheckin).toHaveBeenCalledTimes(1);
      expect(identityVerificationService.recordVerifiedInTx).toHaveBeenCalledWith(prisma, 'enc-01', 'pat-01', 'rec-01');
      expect(consentService.signMandatoryPoliciesInTx).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({ patientId: 'pat-01', encounterId: 'enc-01', accepted: true }),
      );
      expect(chiefComplaintService.upsertInTx).toHaveBeenCalledWith(
        prisma,
        'enc-01',
        {
          reasonForVisit: 'Đau ngực nhẹ',
          symptoms: 'Đau ngực khi gắng sức',
          inputChannel: 'receptionist_assisted',
        },
        'rec-01',
      );
      expect(encounterService.completeRegistrationInTx).toHaveBeenCalledWith(prisma, {
        encounterId: 'enc-01',
        appointmentId: 'apt-01',
      });
    });

    it('rejects early check-in before slotStartTime without modifying status', async () => {
      jest.spyOn(hospitalClock, 'getHospitalWallClockNow').mockReturnValue(new Date('2026-12-15T09:29:59.000Z'));
      prisma.appointment.findUnique.mockResolvedValue(baseOnlineAppt);

      await expect(service.checkIn('apt-01', validDto, receptionist)).rejects.toThrow(BadRequestException);
      expect(prisma.appointment.updateMany).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('commits no_show BEFORE throwing BadRequestException at 11:31:00 (past last minute)', async () => {
      jest.spyOn(hospitalClock, 'getHospitalWallClockNow').mockReturnValue(new Date('2026-12-15T11:31:00.000Z'));
      prisma.appointment.findUnique.mockResolvedValue(baseOnlineAppt);

      await expect(service.checkIn('apt-01', validDto, receptionist)).rejects.toThrow(BadRequestException);
      expect(prisma.appointment.updateMany).toHaveBeenCalledWith({
        where: { appointmentId: 'apt-01', status: 'confirmed' },
        data: { status: 'no_show' },
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('rejects mismatched CCCD or phone number', async () => {
      prisma.appointment.findUnique.mockResolvedValue(baseOnlineAppt);

      await expect(
        service.checkIn('apt-01', { ...validDto, identityNumber: '000000000000' }, receptionist),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.checkIn('apt-01', { ...validDto, phoneNumber: '0999999999' }, receptionist),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('propagates mid-transaction failure (e.g. missing consent) so transaction rolls back', async () => {
      prisma.appointment.findUnique.mockResolvedValue(baseOnlineAppt);
      prisma.appointment.findUniqueOrThrow.mockResolvedValue({ ...baseOnlineAppt, status: 'checked_in' });
      consentService.signMandatoryPoliciesInTx.mockRejectedValue(
        new BadRequestException('Bệnh nhân chưa đồng ý chính sách bắt buộc'),
      );

      await expect(service.checkIn('apt-01', { ...validDto, consentAccepted: false }, receptionist)).rejects.toThrow(
        BadRequestException,
      );
      expect(encounterService.completeRegistrationInTx).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when appointment does not exist', async () => {
      prisma.appointment.findUnique.mockResolvedValue(null);

      await expect(service.checkIn('missing', validDto, receptionist)).rejects.toThrow(NotFoundException);
    });

    it('forwards multi-policy consents array and signatureDataUrl to ConsentService', async () => {
      prisma.appointment.findUnique.mockResolvedValue(baseOnlineAppt);
      prisma.appointment.findUniqueOrThrow.mockResolvedValue({ ...baseOnlineAppt, status: 'checked_in' });
      const createdConsents = [{ consentId: 'c-1' }, { consentId: 'c-2' }, { consentId: 'c-3' }];
      consentService.signMandatoryPoliciesInTx.mockResolvedValue(createdConsents);

      const consentsPayload = [
        {
          policyType: 'data_processing',
          accepted: true,
          signatureType: 'e_signature_draw',
          signatureDataUrl: 'data:image/png;base64,AAA',
          witnessedAtCounter: true,
        },
        {
          policyType: 'treatment_consent',
          accepted: true,
          signatureType: 'checkbox_click',
        },
        {
          policyType: 'ai_assisted_analysis',
          accepted: true,
          signatureType: 'checkbox_click',
        },
      ];

      const res: any = await service.checkIn(
        'apt-01',
        { ...validDto, consentAccepted: false, consents: consentsPayload },
        receptionist,
        { ipAddress: '127.0.0.1', userAgent: 'Jest' },
      );

      expect(res.consents).toEqual(createdConsents);
      expect(consentService.signMandatoryPoliciesInTx).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({
          patientId: 'pat-01',
          encounterId: 'enc-01',
          consents: consentsPayload,
        }),
      );
    });
  });

  describe('ConsentService.signMandatoryPoliciesInTx (multi-policy check-in)', () => {
    it('signs multiple policies (mandatory + optional) with individual signatureType & signatureDataUrl', async () => {
      const policiesByType: Record<string, any> = {
        data_processing: { policyId: 'pol-dp', policyType: 'data_processing' },
        treatment_consent: { policyId: 'pol-tc', policyType: 'treatment_consent' },
        ai_assisted_analysis: { policyId: 'pol-ai', policyType: 'ai_assisted_analysis' },
      };
      const tx: any = {
        consentPolicy: {
          findFirst: jest.fn(async ({ where }: any) => policiesByType[where.policyType] ?? null),
          findUnique: jest.fn(async ({ where }: any) =>
            Object.values(policiesByType).find((p) => p.policyId === where.policyId) ?? null,
          ),
        },
        consent: {
          findFirst: jest.fn(async ({ where }: any) => {
            if (where?.policy?.policyType) {
              return createdRows.find((r) => r.policyId === policiesByType[where.policy.policyType]?.policyId) ?? null;
            }
            return null;
          }),
          create: jest.fn(async ({ data }: any) => {
            const row = { consentId: `con-${createdRows.length + 1}`, ...data };
            createdRows.push(row);
            return row;
          }),
        },
      };
      const createdRows: any[] = [];
      const realConsentService = new ConsentService(prisma);

      const res = await realConsentService.signMandatoryPoliciesInTx(tx, {
        patientId: 'pat-01',
        encounterId: 'enc-01',
        accepted: false,
        signatureType: 'checkbox_click',
        witnessUserId: 'rec-01',
        consents: [
          {
            policyType: 'data_processing',
            accepted: true,
            signatureType: 'e_signature_draw',
            signatureDataUrl: 'data:image/png;base64,SIGN1',
          },
          { policyId: 'pol-tc', accepted: true, signatureType: 'checkbox_click' },
          { policyType: 'ai_assisted_analysis', accepted: true, signatureType: 'checkbox_click' },
        ],
      });

      expect(res).toHaveLength(3);
      expect(res[0]).toMatchObject({
        policyId: 'pol-dp',
        signatureType: 'e_signature_draw',
        signatureDataUrl: 'data:image/png;base64,SIGN1',
      });
      expect(res[2]).toMatchObject({ policyId: 'pol-ai' });
    });

    it('rejects if mandatory policy is explicitly marked accepted: false even when accepted fallback is true', async () => {
      const tx: any = {
        consentPolicy: {
          findFirst: jest.fn(async ({ where }: any) => ({
            policyId: `pol-${where.policyType}`,
            policyType: where.policyType,
          })),
        },
        consent: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn(),
        },
      };
      const realConsentService = new ConsentService(prisma);

      await expect(
        realConsentService.signMandatoryPoliciesInTx(tx, {
          patientId: 'pat-01',
          encounterId: 'enc-01',
          accepted: true,
          signatureType: 'checkbox_click',
          witnessUserId: 'rec-01',
          consents: [{ policyType: 'data_processing', accepted: false }],
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('follow-up check-in', () => {
    const followUpAppt = {
      ...baseOnlineAppt,
      bookingChannel: 'doctor_follow_up',
      appointmentType: 'follow_up',
      status: 'pending',
      seatCounted: true,
    };

    it('transitions pending -> confirmed, creates ReceptionCheckin, generates follow-up invoice, and does NOT create encounter', async () => {
      prisma.appointment.findUnique.mockResolvedValue(followUpAppt);
      prisma.appointment.findUniqueOrThrow.mockResolvedValue({ ...followUpAppt, status: 'confirmed' });

      const res: any = await service.checkIn('apt-01', validDto, receptionist);

      expect(res.appointment.status).toBe('confirmed');
      expect(res.checkin).toBeDefined();
      expect(res.invoice).toMatchObject({ invoiceId: 'inv-fu-01' });
      expect(invoiceService.generate).toHaveBeenCalledWith({ appointmentId: 'apt-01' });
      expect(encounterService.createFromCheckin).not.toHaveBeenCalled();
      expect(encounterService.completeRegistrationInTx).not.toHaveBeenCalled();
    });
  });
});
