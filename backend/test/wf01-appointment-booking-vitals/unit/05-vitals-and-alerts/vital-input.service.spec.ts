import { BadRequestException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { VitalInputController } from '../../../../src/modules/clinical/vitals/vital-input/vital-recording/vital-input.controller';
import { VitalInputService } from '../../../../src/modules/clinical/vitals/vital-input/vital-recording/vital-input.service';
import {
  VITAL_SESSION_CREATED_EVENT,
  VitalSessionCreatedEvent,
} from '../../../../src/modules/clinical/vitals/vital-anomaly/vital-session-created.event';

const ENC_ID = '11111111-1111-4111-8111-111111111111';
const PAT_ID = '22222222-2222-4222-8222-222222222222';
const NURSE_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_USER_ID = '99999999-9999-4999-8999-999999999999'; // người KHÁC, client cố gửi trong body
const CODES = ['HR', 'SBP', 'DBP', 'TEMP', 'RR', 'SPO2', 'HEIGHT', 'WEIGHT', 'BMI'];
const catalog = CODES.map((c) => ({ itemId: `item-${c}`, itemCode: c, isActive: true }));

describe('VitalInputService (F-05 record vital signs)', () => {
  let service: VitalInputService;
  let prisma: any;
  let eventEmitter: any;
  let triageQueueService: any;

  beforeEach(() => {
    prisma = {
      encounter: {
        findFirst: jest.fn().mockResolvedValue({ encounterId: ENC_ID, patientId: PAT_ID, status: 'registered' }),
        findUnique: jest.fn().mockResolvedValue({ encounterId: ENC_ID, patientId: PAT_ID, status: 'registered' }),
      },
      patient: { findFirst: jest.fn() },
      vitalSignItem: { findMany: jest.fn().mockResolvedValue(catalog) },
      vitalSignSession: {
        create: jest.fn(async ({ data }: any) => ({ vitalSessionId: 'vs-01', ...data })),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(),
        update: jest.fn(),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ vitalSessionId: 'vs-01' }),
      },
      triageQueueEntry: { findFirst: jest.fn().mockResolvedValue(null) },
      vitalSignObservation: { update: jest.fn(), create: jest.fn() },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    eventEmitter = { emit: jest.fn() };
    triageQueueService = { complete: jest.fn() };
    service = new VitalInputService(prisma, eventEmitter, triageQueueService);
  });

  const observationsOf = (call: any) =>
    Object.fromEntries(call.data.observations.create.map((o: any) => [o.itemId.replace('item-', ''), o.observationValue]));

  // ---------------------------------------------------------------- recordVitalSigns
  describe('recordVitalSigns', () => {
    it('UTCID01 [N]: DS-01 vitals (165 cm / 58 kg) -> 9 observations incl. auto BMI = 21.30, then ONE vital-session.created event', async () => {
      const session = await service.recordVitalSigns({
        encounterId: ENC_ID, patientId: PAT_ID,
        pulse: 102, systolicBp: 120, diastolicBp: 92, temperature: 36.8, respiratoryRate: 16, spo2: 98, height: 165, weight: 58,
      } as any, NURSE_ID);

      const saved = observationsOf(prisma.vitalSignSession.create.mock.calls[0][0]);
      expect(Object.keys(saved)).toHaveLength(9);
      expect(saved.BMI).toBe(21.3);
      expect(saved).toMatchObject({ HR: 102, SBP: 120, DBP: 92, TEMP: 36.8, RR: 16, SPO2: 98, HEIGHT: 165, WEIGHT: 58 });
      expect(prisma.vitalSignSession.create.mock.calls[0][0].data).toMatchObject({ encounterId: ENC_ID, recordedByUserId: NURSE_ID });
      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit).toHaveBeenCalledWith(VITAL_SESSION_CREATED_EVENT, new VitalSessionCreatedEvent(session.vitalSessionId));
    });

    it('UTCID02 [N]: BMI is rounded to 2 decimals (170 cm / 65 kg -> 22.49)', async () => {
      await service.recordVitalSigns({ encounterId: ENC_ID, patientId: PAT_ID, height: 170, weight: 65 } as any, NURSE_ID);

      expect(observationsOf(prisma.vitalSignSession.create.mock.calls[0][0]).BMI).toBe(22.49);
    });

    it('UTCID03 [N]: partial input (only pulse) is allowed and produces exactly one observation', async () => {
      await service.recordVitalSigns({ encounterId: ENC_ID, patientId: PAT_ID, pulse: 80 } as any, NURSE_ID);

      expect(Object.keys(observationsOf(prisma.vitalSignSession.create.mock.calls[0][0]))).toEqual(['HR']);
    });

    it('UTCID04 [B]: height WITHOUT weight (or vice versa) never produces a BMI observation', async () => {
      await service.recordVitalSigns({ encounterId: ENC_ID, patientId: PAT_ID, height: 170 } as any, NURSE_ID);
      await service.recordVitalSigns({ encounterId: ENC_ID, patientId: PAT_ID, weight: 60 } as any, NURSE_ID);

      for (const [arg] of prisma.vitalSignSession.create.mock.calls) {
        expect(observationsOf(arg).BMI).toBeUndefined();
      }
    });

    it('UTCID05 [N]: when recording from the triage queue (queueEntryId) the entry is completed in the SAME transaction', async () => {
      await service.recordVitalSigns({ encounterId: ENC_ID, patientId: PAT_ID, pulse: 80, queueEntryId: 'q-1' } as any, NURSE_ID);

      expect(triageQueueService.complete).toHaveBeenCalledWith(prisma, 'q-1', NURSE_ID, 'vs-01', ENC_ID);
    });

    it('UTCID06 [A]: no measurement at all -> BadRequestException, DB untouched, no event', async () => {
      await expect(service.recordVitalSigns({ encounterId: ENC_ID, patientId: PAT_ID, } as any, NURSE_ID)).rejects.toThrow(BadRequestException);

      expect(prisma.encounter.findFirst).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('UTCID07 [A]: vital-sign catalog missing a code -> BadRequestException naming the code', async () => {
      prisma.vitalSignItem.findMany.mockResolvedValue(catalog.filter((c) => c.itemCode !== 'SPO2'));

      await expect(
        service.recordVitalSigns({ encounterId: ENC_ID, patientId: PAT_ID, pulse: 80, spo2: 98 } as any, NURSE_ID),
      ).rejects.toThrow(/SPO2/);
      expect(prisma.vitalSignSession.create).not.toHaveBeenCalled();
    });

    it('UTCID08 [A]: failure while completing the triage entry rolls back and emits NO event (no alert for unsaved data)', async () => {
      triageQueueService.complete.mockRejectedValue(new BadRequestException('queue entry not waiting'));

      await expect(
        service.recordVitalSigns({ encounterId: ENC_ID, patientId: PAT_ID, pulse: 80, queueEntryId: 'q-1' } as any, NURSE_ID),
      ).rejects.toThrow(BadRequestException);
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('UTCID09 [N]: encounter can be referenced by encounterCode; patientId is taken from the encounter', async () => {
      await service.recordVitalSigns({ encounterId: 'LK261120000001', patientId: 'ignored', pulse: 80 } as any, NURSE_ID);

      expect(prisma.encounter.findFirst).toHaveBeenCalledWith({ where: { OR: [{ encounterCode: 'LK261120000001' }] } });
      expect(prisma.vitalSignSession.create.mock.calls[0][0].data.encounterId).toBe(ENC_ID);
    });

    it('UTCID10 [A]: unknown encounter AND unknown patient -> NotFoundException (no zero-UUID fallback), nothing written, no event', async () => {
      prisma.encounter.findFirst.mockResolvedValue(null);
      prisma.patient.findFirst.mockResolvedValue(null);

      await expect(
        service.recordVitalSigns({ encounterId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', patientId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pulse: 80 } as any, NURSE_ID),
      ).rejects.toThrow(NotFoundException);

      expect(prisma.vitalSignItem.findMany).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.vitalSignSession.create).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('UTCID11 [A]: recordedByUserId comes from the JWT actor — a different user id in the request body is ignored (service level)', async () => {
      await service.recordVitalSigns({ encounterId: ENC_ID, patientId: PAT_ID, recordedByUserId: OTHER_USER_ID, pulse: 80, queueEntryId: 'q-1' } as any, NURSE_ID);

      expect(prisma.vitalSignSession.create.mock.calls[0][0].data.recordedByUserId).toBe(NURSE_ID);
      expect(triageQueueService.complete).toHaveBeenCalledWith(prisma, 'q-1', NURSE_ID, 'vs-01', ENC_ID);
      expect(JSON.stringify(prisma.vitalSignSession.create.mock.calls)).not.toContain(OTHER_USER_ID);
    });

    it('UTCID12 [A]: no authenticated user (missing / non-UUID actor) -> UnauthorizedException, DB untouched', async () => {
      for (const actor of [undefined, '', 'not-a-uuid']) {
        await expect(service.recordVitalSigns({ encounterId: ENC_ID, patientId: PAT_ID, pulse: 80 } as any, actor as any)).rejects.toThrow(UnauthorizedException);
      }
      expect(prisma.encounter.findFirst).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('UTCID13 [A]: encounter UUID does not exist but patient does -> NotFoundException (used to fail on FK with HTTP 500)', async () => {
      prisma.encounter.findFirst.mockResolvedValue(null);
      prisma.patient.findFirst.mockResolvedValue({ patientId: PAT_ID });

      await expect(
        service.recordVitalSigns({ encounterId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', patientId: PAT_ID, pulse: 80 } as any, NURSE_ID),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.vitalSignSession.create).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('UTCID14 [B]: unknown encounterCode but known patient -> records on the patient\'s latest encounter (existing behaviour kept)', async () => {
      prisma.encounter.findFirst
        .mockResolvedValueOnce(null) // lookup theo encounterId/encounterCode
        .mockResolvedValueOnce({ encounterId: ENC_ID, patientId: PAT_ID }); // encounter gần nhất của bệnh nhân
      prisma.patient.findFirst.mockResolvedValue({ patientId: PAT_ID });

      await service.recordVitalSigns({ encounterId: 'LK-UNKNOWN', patientId: PAT_ID, pulse: 80 } as any, NURSE_ID);

      expect(prisma.encounter.findFirst).toHaveBeenLastCalledWith({ where: { patientId: PAT_ID }, orderBy: { arrivedAt: 'desc' } });
      expect(prisma.vitalSignSession.create.mock.calls[0][0].data.encounterId).toBe(ENC_ID);
    });

    it('UTCID15 [A]: unknown encounterCode and the known patient has NO encounter -> NotFoundException (no zero-UUID)', async () => {
      prisma.encounter.findFirst.mockResolvedValue(null);
      prisma.patient.findFirst.mockResolvedValue({ patientId: PAT_ID });

      await expect(service.recordVitalSigns({ encounterId: 'LK-UNKNOWN', patientId: PAT_ID, pulse: 80 } as any, NURSE_ID)).rejects.toThrow(NotFoundException);
      expect(prisma.vitalSignSession.create).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------- controller (UTCID11 ở mức controller)
  describe('VitalInputController.record', () => {
    it('UTCID11b [A]: passes the JWT user id to the service; recordedByUserId in the body cannot override it', async () => {
      const vitalInputService = { recordVitalSigns: jest.fn().mockResolvedValue({ vitalSessionId: 'vs-01' }) };
      const controller = new VitalInputController(vitalInputService as any, {} as any);
      const dto = { encounterId: ENC_ID, patientId: PAT_ID, recordedByUserId: OTHER_USER_ID, pulse: 80 } as any;

      await controller.record(dto, { userId: NURSE_ID, email: 'nurse@test', permissions: [] });

      expect(vitalInputService.recordVitalSigns).toHaveBeenCalledTimes(1);
      expect(vitalInputService.recordVitalSigns).toHaveBeenCalledWith(dto, NURSE_ID);
      expect(vitalInputService.recordVitalSigns.mock.calls[0][1]).not.toBe(OTHER_USER_ID);
    });
  });

  // ---------------------------------------------------------------- updateVitalSigns
  describe('updateVitalSigns', () => {
    const existingSession = () => ({
      vitalSessionId: 'vs-01',
      observations: [
        { observationId: 'o-h', observationValue: 165, item: { itemCode: 'HEIGHT' } },
        { observationId: 'o-w', observationValue: 58, item: { itemCode: 'WEIGHT' } },
        { observationId: 'o-b', observationValue: 21.3, item: { itemCode: 'BMI' } },
        { observationId: 'o-hr', observationValue: 80, item: { itemCode: 'HR' } },
      ],
    });

    it('UTCID01 [N]: changing weight only recomputes BMI using the STORED height (165 cm / 70 kg -> 25.71) and re-emits the event', async () => {
      prisma.vitalSignSession.findUnique.mockResolvedValue(existingSession());

      await service.updateVitalSigns('vs-01', { weight: 70 } as any);

      expect(prisma.vitalSignObservation.update).toHaveBeenCalledWith({ where: { observationId: 'o-w' }, data: { observationValue: 70 } });
      expect(prisma.vitalSignObservation.update).toHaveBeenCalledWith({ where: { observationId: 'o-b' }, data: { observationValue: 25.71 } });
      expect(eventEmitter.emit).toHaveBeenCalledWith(VITAL_SESSION_CREATED_EVENT, new VitalSessionCreatedEvent('vs-01'));
    });

    it('UTCID02 [N]: adding a measurement that was not recorded before creates a new observation', async () => {
      prisma.vitalSignSession.findUnique.mockResolvedValue(existingSession());
      prisma.vitalSignItem.findMany.mockResolvedValue([{ itemId: 'item-SPO2', itemCode: 'SPO2' }]);

      await service.updateVitalSigns('vs-01', { spo2: 97 } as any);

      expect(prisma.vitalSignObservation.create).toHaveBeenCalledWith({ data: { vitalSessionId: 'vs-01', itemId: 'item-SPO2', observationValue: 97 } });
    });

    it('UTCID03 [N]: untouched fields stay as they were (only pulse updated)', async () => {
      prisma.vitalSignSession.findUnique.mockResolvedValue(existingSession());

      await service.updateVitalSigns('vs-01', { pulse: 110 } as any);

      expect(prisma.vitalSignObservation.update).toHaveBeenCalledTimes(1);
      expect(prisma.vitalSignObservation.update).toHaveBeenCalledWith({ where: { observationId: 'o-hr' }, data: { observationValue: 110 } });
    });

    it('UTCID04 [A]: unknown session -> NotFoundException', async () => {
      prisma.vitalSignSession.findUnique.mockResolvedValue(null);

      await expect(service.updateVitalSigns('nope', { pulse: 1 } as any)).rejects.toThrow(NotFoundException);
    });

    it('UTCID05 [A]: empty update -> BadRequestException, no event', async () => {
      prisma.vitalSignSession.findUnique.mockResolvedValue(existingSession());

      await expect(service.updateVitalSigns('vs-01', {} as any)).rejects.toThrow(BadRequestException);
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('UTCID06 [B]: updating only notes is a valid change and updates the session row', async () => {
      prisma.vitalSignSession.findUnique.mockResolvedValue(existingSession());

      await service.updateVitalSigns('vs-01', { notes: 'đo lại sau nghỉ 5 phút' } as any);

      expect(prisma.vitalSignSession.update).toHaveBeenCalledWith({ where: { vitalSessionId: 'vs-01' }, data: { notes: 'đo lại sau nghỉ 5 phút' } });
      expect(prisma.vitalSignObservation.update).not.toHaveBeenCalled();
    });
  });
});
