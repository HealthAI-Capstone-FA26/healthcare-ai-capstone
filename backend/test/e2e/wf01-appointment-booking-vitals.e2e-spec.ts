import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { ACTOR_ROLE, roleCodesOfActorRole } from '../../src/common/constants/actor-role.constant';
import { client, createE2EApp, expectSuccess } from './helpers/app';
import { Fixtures, newPatientPayload, seedFixtures } from './helpers/fixtures';
import { flow, FlowContext } from './helpers/flow';

/**
 * WORKFLOW 1 (WF-01) — Patient Registration, Reception, Queue & Vital Signs.
 * E2E automation cho 2 demo scenario trong Commitment: DS-01 (main) và DS-02 (exception).
 *
 * Luồng chính (DS-01):
 *   bốc số at-hospital -> gọi số -> tiếp nhận tạo patient (draft) + appointment walk_in + hoá đơn phí khám
 *   -> thu tiền mặt -> tạo encounter (arrived) -> khai báo lý do khám + xác minh danh tính (consent AI tuỳ chọn)
 *   -> hoàn tất tiếp đón (patient main, encounter registered, vào hàng đợi triage) -> y tá gọi & đo sinh hiệu
 *   (tự tính BMI, triage done, encounter waiting_for_doctor) -> điều phối vào hàng đợi bác sĩ;
 *   kèm kiểm chứng luồng walk-in KHÔNG chọn bác sĩ (doctorId optional -> Round-Robin Doctor Queue).
 *
 * Luồng ngoại lệ (DS-02):
 *   chặn tạo encounter khi chưa trả phí khám, chặn thu sai tiền mặt, chặn hoàn tất tiếp đón khi thiếu
 *   chief complaint / danh tính, chặn đối chiếu sai CCCD/BHYT, chặn complete-registration lặp,
 *   chặn điều phối bác sĩ khi chưa đo sinh hiệu, chặn sinh hiệu ngoài ngưỡng / 404 encounter không tồn tại,
 *   và chặn điều phối bác sĩ lặp.
 */
describe('Workflow 1: appointment registration, reception, queue & vital signs', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fixtures: Fixtures;
  let ctx: FlowContext;

  const normalVitals = {
    pulse: 78,
    systolicBp: 120,
    diastolicBp: 80,
    temperature: 36.8,
    respiratoryRate: 16,
    spo2: 98,
    height: 170,
    weight: 65,
  };

  beforeAll(async () => {
    app = await createE2EApp();
    prisma = app.get(PrismaService);
    fixtures = await seedFixtures(app);
    ctx = { app, fixtures };
  }, 180_000);

  afterAll(async () => {
    await app.close();
  });

  // ================================================================================================================
  describe('DS-01 (main): walk-in registration -> payment -> intake -> vitals -> doctor queue (preassigned & optional doctorId)', () => {
    let ticketId: string;
    let patientPayload: ReturnType<typeof newPatientPayload>;
    let appointmentId: string;
    let patientId: string;
    let invoice: { invoiceId: string; totalAmount: string | number };
    let encounterId: string;
    let triageQueueEntryId: string;
    let vitalSessionId: string;
    let routedDoctorId: string;

    let optionalFlow: {
      ticketId: string;
      appointmentId: string;
      patientId: string;
      encounterId: string;
      triageQueueEntryId: string;
    };

    it('1. [F-04] bệnh nhân bốc số at-hospital -> ticket B### ở trạng thái waiting, chưa có appointment', async () => {
      const ticket = await flow.takeTicket(ctx);

      expect(ticket).toMatchObject({ ticketPrefix: 'B', status: 'waiting', appointmentId: null });
      expect(ticket.ticketNumber).toBeGreaterThanOrEqual(1);
      ticketId = ticket.ticketId;
    });

    it('2. [F-04] lễ tân gọi số -> ticket chuyển sang called tại Quầy 1', async () => {
      const called = await flow.callTicket(ctx, ticketId);

      expect(called.status).toBe('called');
      expect(called.counterNumber).toBe('Quầy 1');
    });

    it('3. [F-04] lễ tân tiếp nhận -> tạo patient (draft) + appointment walk_in (confirmed) + hoá đơn phí khám pending', async () => {
      patientPayload = newPatientPayload();
      const served = await flow.serveTicket(ctx, ticketId, patientPayload);

      expect(served.queueTicket.status).toBe('done');
      expect(served.appointment).toMatchObject({
        bookingChannel: 'walk_in',
        status: 'confirmed',
        doctorId: fixtures.doctor.doctorId,
      });
      expect(served.appointment.patientId).toBeTruthy();
      expect(served.invoice).toMatchObject({ status: 'pending' });
      expect(Number(served.invoice.totalAmount)).toBeGreaterThan(0);

      const createdPatient = await prisma.patient.findUniqueOrThrow({
        where: { patientId: served.appointment.patientId },
      });
      expect(createdPatient.status).toBe('draft');

      appointmentId = served.appointment.appointmentId;
      patientId = served.appointment.patientId;
      invoice = served.invoice;
    });

    it('4. [F-04] thu tiền mặt đủ số tiền -> payment success, hoá đơn chuyển paid', async () => {
      const { payment, confirmed } = await flow.payInvoiceByCash(ctx, invoice);

      expect(payment).toMatchObject({ paymentMethod: 'cash', status: 'pending' });
      expect(confirmed).toMatchObject({ paymentId: payment.paymentId, status: 'success' });

      const paidInvoice = await prisma.invoice.findUniqueOrThrow({ where: { invoiceId: invoice.invoiceId } });
      expect(paidInvoice.status).toBe('paid');
    });

    it('5. [F-04] tạo encounter sau thanh toán -> encounter arrived, appointment checked_in, invoice gắn encounter', async () => {
      const encounter = await flow.createEncounter(ctx, appointmentId);

      expect(encounter).toMatchObject({
        appointmentId,
        patientId,
        doctorId: fixtures.doctor.doctorId,
        status: 'arrived',
      });
      expect(encounter.encounterCode).toMatch(/^LK/);

      const appointment = await prisma.appointment.findUniqueOrThrow({ where: { appointmentId } });
      expect(appointment.status).toBe('checked_in');
      const linkedInvoice = await prisma.invoice.findUniqueOrThrow({ where: { invoiceId: invoice.invoiceId } });
      expect(linkedInvoice.encounterId).toBe(encounter.encounterId);

      encounterId = encounter.encounterId;
    });

    it('6. [F-04] khai báo lý do khám + xác minh danh tính -> hoàn tất tiếp đón (patient main, encounter registered, vào triage)', async () => {
      const complaint = await flow.addChiefComplaint(ctx, encounterId);
      expect(complaint).toMatchObject({ encounterId, painLevel: 3 });

      const verification = await flow.verifyIdentity(
        ctx,
        encounterId,
        patientPayload.identityNumber,
        patientPayload.insuranceNumber,
      );
      expect(verification.verificationStatus).toBe('verified');

      const result = await flow.completeRegistration(ctx, encounterId);
      expect(result.encounter).toMatchObject({ encounterId, status: 'registered' });
      expect(result.triageQueueEntry).toMatchObject({ encounterId, status: 'waiting' });
      expect(result.assignedNurse).toMatchObject({ userId: result.triageQueueEntry.assignedNurseUserId });
      expect(result.message).toContain('Đã phân công bệnh nhân cho y tá');

      const assignedNurse = await prisma.user.findUniqueOrThrow({
        where: { userId: result.triageQueueEntry.assignedNurseUserId },
        include: { role: true },
      });
      expect(assignedNurse.status).toBe('active');
      expect(roleCodesOfActorRole(ACTOR_ROLE.NURSE)).toContain(assignedNurse.role.roleCode);

      const mainPatient = await prisma.patient.findUniqueOrThrow({ where: { patientId } });
      expect(mainPatient.status).toBe('main');

      triageQueueEntryId = result.triageQueueEntry.queueEntryId;

      // Gán cố định cho y tá fixture để bước dequeue tiếp theo chạy xác định
      await prisma.triageQueueEntry.update({
        where: { queueEntryId: triageQueueEntryId },
        data: { assignedNurseUserId: fixtures.nurse.userId },
      });

      const encounterDetail = expectSuccess(
        await client(app, fixtures.receptionist.token).get(`/encounters/${encounterId}`),
        'get registered encounter',
      );
      expect(encounterDetail).toMatchObject({ status: 'registered', patientId });
      expect(encounterDetail.patient.status).toBe('main');
      expect(encounterDetail.chiefComplaint).toBeTruthy();
      expect(encounterDetail.identityVerifications).toHaveLength(1);
      expect(Array.isArray(encounterDetail.consents)).toBe(true);
    });

    it('7. [F-05] y tá gọi bệnh nhân (dequeue) -> called, bắt đầu đo -> in_progress', async () => {
      const queue = expectSuccess(
        await client(app, fixtures.nurse.token).get('/triage-queue?status=waiting'),
        'list triage queue',
      );
      expect(queue.map((entry: any) => entry.queueEntryId)).toContain(triageQueueEntryId);

      const dequeued = expectSuccess(
        await client(app, fixtures.nurse.token).post('/triage-queue/dequeue'),
        'dequeue',
      );
      expect(dequeued).toMatchObject({
        queueEntryId: triageQueueEntryId,
        encounterId,
        status: 'called',
        assignedNurseUserId: fixtures.nurse.userId,
      });

      const started = expectSuccess(
        await client(app, fixtures.nurse.token).patch(`/triage-queue/${triageQueueEntryId}/start`),
        'start triage',
      );
      expect(started.status).toBe('in_progress');
    });

    it('8. [F-05] y tá ghi sinh hiệu kèm queueEntryId -> tự tính BMI, triage done, encounter waiting_for_doctor', async () => {
      const session = expectSuccess(
        await client(app, fixtures.nurse.token).post('/vital-sessions', {
          encounterId,
          patientId,
          recordedByUserId: randomUUID(), // phải bị bỏ qua, lấy userId từ JWT
          queueEntryId: triageQueueEntryId,
          ...normalVitals,
        }),
        'record vitals',
      );

      expect(session.recordedByUserId).toBe(fixtures.nurse.userId);
      const byCode = Object.fromEntries(
        session.observations.map((o: any) => [o.item.itemCode, Number(o.observationValue)]),
      );
      expect(byCode).toMatchObject({
        HR: 78,
        SBP: 120,
        DBP: 80,
        TEMP: 36.8,
        RR: 16,
        SPO2: 98,
        HEIGHT: 170,
        WEIGHT: 65,
      });
      expect(byCode.BMI).toBeCloseTo(22.49, 1);

      const triage = expectSuccess(
        await client(app, fixtures.nurse.token).get(`/triage-queue/${triageQueueEntryId}`),
        'get triage entry',
      );
      expect(triage.status).toBe('done');

      const encounter = await prisma.encounter.findUniqueOrThrow({ where: { encounterId } });
      expect(encounter.status).toBe('waiting_for_doctor');

      vitalSessionId = session.vitalSessionId;

      const latest = expectSuccess(
        await client(app, fixtures.nurse.token).get(`/vital-sessions/latest?encounterId=${encounterId}`),
        'latest vitals',
      );
      expect(latest.vitalSessionId).toBe(vitalSessionId);

      const list = expectSuccess(
        await client(app, fixtures.nurse.token).get(`/vital-sessions?encounterId=${encounterId}`),
        'list vitals',
      );
      expect(list).toHaveLength(1);
    });

    it('9. [F-05] điều phối vào hàng đợi bác sĩ -> DoctorQueueEntry waiting, kiểm tra encounter & tra cứu y tá/bác sĩ theo vé', async () => {
      const result = expectSuccess(
        await client(app, fixtures.nurse.token).post(`/encounters/${encounterId}/route-doctor`),
        'route to doctor',
      );

      expect(result.current.encounterStatus).toBe('waiting_for_doctor');
      expect(result.queueEntry).toMatchObject({
        encounterId,
        status: 'waiting',
        intakeChannel: 'walk_in',
      });
      expect(result.queueEntry.queueOrder).toBeGreaterThanOrEqual(1);

      const candidates: { doctorId: string; load: number }[] = result.assignment.candidates;
      const chosenDoctorId: string = result.queueEntry.doctorId;
      const candidateIds = candidates.map((c) => c.doctorId);
      expect(candidateIds).toContain(fixtures.doctor.doctorId);
      expect(candidateIds).toContain(chosenDoctorId);
      expect(['preassigned-doctor', 'round-robin']).toContain(result.assignment.strategy);
      expect(result.current.doctor.doctorId).toBe(chosenDoctorId);
      expect(result.assignedDoctor).toMatchObject({ doctorId: chosenDoctorId });
      expect(result.message).toContain('Bệnh nhân đã được phân công vào hàng đợi của');

      routedDoctorId = chosenDoctorId;

      const finalEncounter = expectSuccess(
        await client(app, fixtures.doctor.token).get(`/encounters/${encounterId}`),
        'final encounter',
      );
      expect(finalEncounter).toMatchObject({ status: 'waiting_for_doctor', doctorId: routedDoctorId });
      expect(finalEncounter.vitalSignSessions).toHaveLength(1);
      expect(finalEncounter.vitalSignSessions[0].observations.length).toBeGreaterThanOrEqual(9);
      expect(finalEncounter.doctorQueueEntry).toMatchObject({ doctorId: routedDoctorId, status: 'waiting' });

      const assignedNurse = expectSuccess(
        await client(app, fixtures.receptionist.token).get(`/queue-tickets/${ticketId}/assigned-nurse`),
        'get assigned nurse for queue ticket',
      );
      expect(assignedNurse).toMatchObject({ ticketId, encounterId });
      expect(assignedNurse.triageAssignment?.nurse?.userId).toBe(fixtures.nurse.userId);

      const assignedDoctor = expectSuccess(
        await client(app, fixtures.receptionist.token).get(`/queue-tickets/${ticketId}/assigned-doctor`),
        'get assigned doctor for queue ticket',
      );
      expect(assignedDoctor).toMatchObject({ ticketId, encounterId });
      expect(assignedDoctor.doctorAssignment?.doctor?.doctorId).toBe(routedDoctorId);
    });

    it('10. [F-04, F-05] walk-in KHÔNG chọn bác sĩ (doctorId optional) -> tự giữ chỗ slot, Doctor Queue chia Round-Robin & đồng bộ doctorId', async () => {
      const optPatient = newPatientPayload();
      const ticket = await flow.takeTicket(ctx);
      await flow.callTicket(ctx, ticket.ticketId);
      const served = await flow.serveTicket(ctx, ticket.ticketId, optPatient, { doctorId: null });

      expect(served.queueTicket.status).toBe('done');
      expect(served.appointment).toMatchObject({
        bookingChannel: 'walk_in',
        status: 'confirmed',
        doctorId: null,
        seatCounted: true,
      });
      expect(served.appointment.slotId).toBeTruthy();

      await flow.payInvoiceByCash(ctx, served.invoice);
      const enc = await flow.createEncounter(ctx, served.appointment.appointmentId);
      expect(enc).toMatchObject({
        appointmentId: served.appointment.appointmentId,
        doctorId: null,
        status: 'arrived',
      });

      await flow.addChiefComplaint(ctx, enc.encounterId);
      await flow.verifyIdentity(ctx, enc.encounterId, optPatient.identityNumber, optPatient.insuranceNumber);
      const registered = await flow.completeRegistration(ctx, enc.encounterId);
      expect(registered.encounter.status).toBe('registered');

      await prisma.triageQueueEntry.update({
        where: { queueEntryId: registered.triageQueueEntry.queueEntryId },
        data: { assignedNurseUserId: fixtures.nurse.userId },
      });

      optionalFlow = {
        ticketId: ticket.ticketId,
        appointmentId: served.appointment.appointmentId,
        patientId: enc.patientId,
        encounterId: enc.encounterId,
        triageQueueEntryId: registered.triageQueueEntry.queueEntryId,
      };

      expectSuccess(await client(app, fixtures.nurse.token).post('/triage-queue/dequeue'), 'dequeue optional');
      expectSuccess(
        await client(app, fixtures.nurse.token).patch(`/triage-queue/${optionalFlow.triageQueueEntryId}/start`),
        'start triage optional',
      );
      expectSuccess(
        await client(app, fixtures.nurse.token).post('/vital-sessions', {
          encounterId: optionalFlow.encounterId,
          patientId: optionalFlow.patientId,
          queueEntryId: optionalFlow.triageQueueEntryId,
          ...normalVitals,
        }),
        'record vitals optional',
      );

      const routed = expectSuccess(
        await client(app, fixtures.nurse.token).post(`/encounters/${optionalFlow.encounterId}/route-doctor`),
        'route optional doctor',
      );

      expect(routed.assignment.strategy).toBe('round-robin');
      expect(routed.assignment.preassignedDoctorId).toBeNull();
      expect(routed.queueEntry).toMatchObject({
        encounterId: optionalFlow.encounterId,
        status: 'waiting',
        intakeChannel: 'walk_in',
      });
      const assignedDoctorId = routed.queueEntry.doctorId;
      expect(assignedDoctorId).toBeTruthy();

      const updatedEncounter = await prisma.encounter.findUniqueOrThrow({ where: { encounterId: optionalFlow.encounterId } });
      const updatedAppointment = await prisma.appointment.findUniqueOrThrow({ where: { appointmentId: optionalFlow.appointmentId } });
      expect(updatedEncounter.doctorId).toBe(assignedDoctorId);
      expect(updatedAppointment.doctorId).toBe(assignedDoctorId);
    });
  });

  // ================================================================================================================
  describe('DS-02 (exception): unpaid encounter, wrong cash amount, incomplete intake, invalid identity/vitals & duplicate routing', () => {
    let patientPayload: ReturnType<typeof newPatientPayload>;
    let appointmentId: string;
    let patientId: string;
    let invoice: { invoiceId: string; totalAmount: string | number };
    let encounterId: string;
    let triageQueueEntryId: string;

    beforeAll(async () => {
      patientPayload = newPatientPayload();
      const ticket = await flow.takeTicket(ctx);
      await flow.callTicket(ctx, ticket.ticketId);
      const served = await flow.serveTicket(ctx, ticket.ticketId, patientPayload);
      appointmentId = served.appointment.appointmentId;
      patientId = served.appointment.patientId;
      invoice = served.invoice;
    }, 180_000);

    it('1. [F-04 exception] chưa trả phí khám thì KHÔNG tạo được encounter (400)', async () => {
      const res = await client(app, fixtures.receptionist.token).post(
        `/encounters/from-paid-appointment/${appointmentId}`,
      );

      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('chưa thanh toán phí khám');
    });

    it('2. [F-04 exception] thu sai số tiền mặt bị từ chối (400)', async () => {
      const res = await client(app, fixtures.receptionist.token).post('/payments/cash', {
        invoiceId: invoice.invoiceId,
        amount: Number(invoice.totalAmount) - 1,
      });

      expect(res.status).toBe(400);
    });

    it('3. [F-04 exception] chưa khai báo lý do khám & danh tính thì hoàn tất tiếp đón bị chặn (400), patient giữ draft', async () => {
      await flow.payInvoiceByCash(ctx, invoice);
      const encounter = await flow.createEncounter(ctx, appointmentId);
      encounterId = encounter.encounterId;

      const res = await client(app, fixtures.receptionist.token).post(
        `/encounters/${encounterId}/complete-registration`,
      );

      expect(res.status).toBe(400);
      const missing: string[] = res.body.missing;
      expect(missing).toHaveLength(2);
      expect(missing.join(' | ')).toContain('chief complaint');
      expect(missing.join(' | ')).toContain('danh tính');

      const patientStillDraft = await prisma.patient.findUniqueOrThrow({ where: { patientId } });
      expect(patientStillDraft.status).toBe('draft');
    });

    it('4. [F-04 exception] xác minh danh tính sai CCCD hoặc sai BHYT bị chặn (400)', async () => {
      await flow.addChiefComplaint(ctx, encounterId);

      const wrongIdRes = await client(app, fixtures.receptionist.token).post(
        `/encounters/${encounterId}/identity-verifications`,
        {
          verificationMethod: 'national_id_card',
          verificationStatus: 'verified',
          identityNumber: '000000000000',
        },
      );
      expect(wrongIdRes.status).toBe(400);

      const wrongInsuranceRes = await client(app, fixtures.receptionist.token).post(
        `/encounters/${encounterId}/identity-verifications`,
        {
          verificationMethod: 'national_id_card',
          verificationStatus: 'verified',
          identityNumber: patientPayload.identityNumber,
          insuranceNumber: 'WRONG_INSURANCE',
        },
      );
      expect(wrongInsuranceRes.status).toBe(400);
    });

    it('5. [F-04 exception] hoàn tất tiếp đón lần 2 bị chặn (400), không tạo trùng entry triage', async () => {
      await flow.verifyIdentity(ctx, encounterId, patientPayload.identityNumber, patientPayload.insuranceNumber);
      const registered = await flow.completeRegistration(ctx, encounterId);
      triageQueueEntryId = registered.triageQueueEntry.queueEntryId;

      await prisma.triageQueueEntry.update({
        where: { queueEntryId: triageQueueEntryId },
        data: { assignedNurseUserId: fixtures.nurse.userId },
      });

      const dupRes = await client(app, fixtures.receptionist.token).post(
        `/encounters/${encounterId}/complete-registration`,
      );
      expect(dupRes.status).toBe(400);
      expect(await prisma.triageQueueEntry.count({ where: { encounterId } })).toBe(1);
    });

    it('6. [F-05 exception] chưa có sinh hiệu thì KHÔNG điều phối được vào hàng đợi bác sĩ (400)', async () => {
      expectSuccess(await client(app, fixtures.nurse.token).post('/triage-queue/dequeue'), 'dequeue ds02');
      expectSuccess(
        await client(app, fixtures.nurse.token).patch(`/triage-queue/${triageQueueEntryId}/start`),
        'start triage ds02',
      );

      const res = await client(app, fixtures.nurse.token).post(`/encounters/${encounterId}/route-doctor`);

      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('chưa có phiên ghi nhận sinh hiệu');
      expect(await prisma.doctorQueueEntry.count({ where: { encounterId } })).toBe(0);
    });

    it('7. [F-05 exception] sinh hiệu ngoài khoảng cho phép bị chặn (400); encounter & patient không tồn tại trả 404', async () => {
      const invalidTempRes = await client(app, fixtures.nurse.token).post('/vital-sessions', {
        encounterId,
        patientId,
        recordedByUserId: fixtures.nurse.userId,
        temperature: 99,
      });
      expect(invalidTempRes.status).toBe(400);

      const notFoundRes = await client(app, fixtures.nurse.token).post('/vital-sessions', {
        encounterId: randomUUID(),
        patientId: randomUUID(),
        pulse: 80,
      });
      expect(notFoundRes.status).toBe(404);
      expect(await prisma.vitalSignSession.count({ where: { encounterId } })).toBe(0);
    });

    it('8. [F-05 exception] điều phối vào hàng đợi bác sĩ lần 2 bị chặn (400), không tạo trùng entry', async () => {
      expectSuccess(
        await client(app, fixtures.nurse.token).post('/vital-sessions', {
          encounterId,
          patientId,
          queueEntryId: triageQueueEntryId,
          ...normalVitals,
        }),
        'record vitals ds02',
      );

      expectSuccess(
        await client(app, fixtures.nurse.token).post(`/encounters/${encounterId}/route-doctor`),
        'route doctor ds02 first time',
      );

      const dupRouteRes = await client(app, fixtures.nurse.token).post(`/encounters/${encounterId}/route-doctor`);
      expect(dupRouteRes.status).toBe(400);
      expect(await prisma.doctorQueueEntry.count({ where: { encounterId } })).toBe(1);
    });
  });
});
