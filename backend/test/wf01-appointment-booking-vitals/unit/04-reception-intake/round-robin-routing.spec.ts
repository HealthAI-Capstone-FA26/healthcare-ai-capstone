import { pickRoundRobin } from '../../../../src/common/utils/round-robin.util';
import { TriageQueueService } from '../../../../src/modules/patient-flow/reception-intake/triage-queue/triage-queue.service';
import { EncounterDoctorRoutingService } from '../../../../src/modules/patient-flow/reception-intake/encounter/encounter-doctor-routing.service';

describe('Round-Robin assignment (TriageQueue & DoctorQueue)', () => {
  describe('pickRoundRobin', () => {
    const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

    it('returns first candidate when no previous assignment exists', () => {
      expect(pickRoundRobin(items, null, (x) => x.id)).toEqual({ id: 'a' });
    });

    it('cycles through candidates in order and wraps around', () => {
      expect(pickRoundRobin(items, 'a', (x) => x.id)).toEqual({ id: 'b' });
      expect(pickRoundRobin(items, 'b', (x) => x.id)).toEqual({ id: 'c' });
      expect(pickRoundRobin(items, 'c', (x) => x.id)).toEqual({ id: 'a' });
    });

    it('handles removed previous candidate by picking next greater ID or wrapping to first', () => {
      expect(pickRoundRobin([{ id: 'a' }, { id: 'c' }], 'b', (x) => x.id)).toEqual({ id: 'c' });
      expect(pickRoundRobin([{ id: 'a' }, { id: 'b' }], 'd', (x) => x.id)).toEqual({ id: 'a' });
    });

    it('returns null on empty candidate list', () => {
      expect(pickRoundRobin([], 'a', (x: any) => x.id)).toBeNull();
    });
  });

  describe('TriageQueueService.enqueue (round-robin nurse assignment)', () => {
    it('rotates nurses circularly: nurse-1 -> nurse-2 -> nurse-3 -> nurse-1', async () => {
      const nurses = [{ userId: 'nurse-1' }, { userId: 'nurse-2' }, { userId: 'nurse-3' }];
      const createdEntries: any[] = [];

      const tx: any = {
        $executeRaw: jest.fn().mockResolvedValue(1),
        user: { findMany: jest.fn().mockResolvedValue(nurses) },
        triageQueueEntry: {
          findFirst: jest.fn(async () =>
            createdEntries.length > 0
              ? { assignedNurseUserId: createdEntries[createdEntries.length - 1].assignedNurseUserId }
              : null,
          ),
          aggregate: jest.fn(async () => ({
            _max: { queueOrder: createdEntries.length || null },
          })),
          create: jest.fn(async ({ data }: any) => {
            const entry = { queueEntryId: `tq-${createdEntries.length + 1}`, ...data };
            createdEntries.push(entry);
            return entry;
          }),
        },
      };

      const service = new TriageQueueService({} as any);
      for (let i = 1; i <= 4; i++) {
        await service.enqueue(tx, { encounterId: `enc-${i}` } as any, 'normal');
      }

      expect(createdEntries.map((e) => e.assignedNurseUserId)).toEqual([
        'nurse-1',
        'nurse-2',
        'nurse-3',
        'nurse-1',
      ]);
    });
  });

  describe('EncounterDoctorRoutingService.routeToDoctor (round-robin doctor assignment)', () => {
    class TestRoutingService extends EncounterDoctorRoutingService {
      protected override now(): Date {
        return new Date('2026-12-11T09:00:00.000Z');
      }
    }

    it('rotates active on-shift doctors circularly when no preassigned doctor is set', async () => {
      const doctorEntries: any[] = [];
      const schedules = [
        {
          doctorId: 'doc-1',
          workDate: new Date('2026-12-11T00:00:00.000Z'),
          startTime: new Date('1970-01-01T07:00:00.000Z'),
          endTime: new Date('1970-01-01T17:00:00.000Z'),
        },
        {
          doctorId: 'doc-2',
          workDate: new Date('2026-12-11T00:00:00.000Z'),
          startTime: new Date('1970-01-01T07:00:00.000Z'),
          endTime: new Date('1970-01-01T17:00:00.000Z'),
        },
      ];

      const prisma: any = {
        $transaction: jest.fn(async (cb: any) => cb(prisma)),
        $executeRaw: jest.fn().mockResolvedValue(1),
        encounter: {
          findUnique: jest.fn(async ({ where }: any) => ({
            encounterId: where.encounterId,
            appointmentId: `apt-${where.encounterId}`,
            patientId: `pat-${where.encounterId}`,
            doctorId: null,
            status: 'registered',
            appointment: { priority: 'normal', bookingChannel: 'walk_in', doctorId: null },
            doctorQueueEntry: null,
          })),
          update: jest.fn().mockResolvedValue({}),
        },
        vitalSignSession: { count: jest.fn().mockResolvedValue(1) },
        doctorSchedule: { findMany: jest.fn().mockResolvedValue(schedules) },
        doctorQueueEntry: {
          groupBy: jest.fn().mockResolvedValue([]),
          findFirst: jest.fn(async () =>
            doctorEntries.length > 0
              ? { doctorId: doctorEntries[doctorEntries.length - 1].doctorId }
              : null,
          ),
          aggregate: jest.fn().mockResolvedValue({ _max: { queueOrder: 0 } }),
          create: jest.fn(async ({ data }: any) => {
            const entry = { queueEntryId: `dq-${doctorEntries.length + 1}`, ...data };
            doctorEntries.push(entry);
            return entry;
          }),
        },
        appointment: { update: jest.fn().mockResolvedValue({}) },
        doctor: {
          findUniqueOrThrow: jest.fn(async ({ where }: any) => ({
            doctorId: where.doctorId,
            doctorCode: where.doctorId.toUpperCase(),
            fullName: `BS ${where.doctorId}`,
            title: 'BS',
          })),
        },
      };

      const actorRoleService: any = { assertActorRole: jest.fn().mockResolvedValue(undefined) };
      const service = new TestRoutingService(prisma, actorRoleService);

      const r1 = await service.routeToDoctor('enc-1', 'nurse-1');
      const r2 = await service.routeToDoctor('enc-2', 'nurse-1');
      const r3 = await service.routeToDoctor('enc-3', 'nurse-1');

      expect([r1.current.doctor.doctorId, r2.current.doctor.doctorId, r3.current.doctor.doctorId]).toEqual([
        'doc-1',
        'doc-2',
        'doc-1',
      ]);
      expect(r1.assignment.strategy).toBe('round-robin');
      expect(r2.assignment.lastAssignedDoctorId).toBe('doc-1');
      expect(r3.assignment.lastAssignedDoctorId).toBe('doc-2');
    });

    it('keeps preassigned active doctor even after their shift has ended (phase 5)', async () => {
      const prisma: any = {
        $transaction: jest.fn(async (cb: any) => cb(prisma)),
        $executeRaw: jest.fn().mockResolvedValue(1),
        encounter: {
          findUnique: jest.fn().mockResolvedValue({
            encounterId: 'enc-late',
            appointmentId: 'apt-late',
            patientId: 'pat-late',
            doctorId: 'doc-offshift',
            status: 'waiting_for_doctor',
            appointment: { priority: 'normal', bookingChannel: 'online', doctorId: 'doc-offshift' },
            doctorQueueEntry: null,
          }),
          update: jest.fn().mockResolvedValue({}),
        },
        vitalSignSession: { count: jest.fn().mockResolvedValue(1) },
        // Không có bác sĩ nào trong ca lúc hiện tại
        doctorSchedule: { findMany: jest.fn().mockResolvedValue([]) },
        doctorQueueEntry: {
          groupBy: jest.fn().mockResolvedValue([]),
          aggregate: jest.fn().mockResolvedValue({ _max: { queueOrder: 0 } }),
          create: jest.fn(async ({ data }: any) => ({ queueEntryId: 'dq-late', ...data })),
        },
        appointment: { update: jest.fn().mockResolvedValue({}) },
        doctor: {
          findUnique: jest.fn().mockResolvedValue({ doctorId: 'doc-offshift', isActive: true }),
          findUniqueOrThrow: jest.fn().mockResolvedValue({
            doctorId: 'doc-offshift',
            doctorCode: 'BS99',
            fullName: 'BS Vừa Hết Ca',
            title: 'BS',
          }),
        },
      };

      const actorRoleService: any = { assertActorRole: jest.fn().mockResolvedValue(undefined) };
      const service = new TestRoutingService(prisma, actorRoleService);

      const res = await service.routeToDoctor('enc-late', 'nurse-1');

      expect(res.current.doctor.doctorId).toBe('doc-offshift');
      expect(res.assignment.strategy).toBe('preassigned-doctor');
      expect(res.assignment.preassignedDoctorAvailable).toBe(true);
    });
  });
});
