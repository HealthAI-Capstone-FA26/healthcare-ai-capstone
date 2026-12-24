import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { ACTOR_ROLE, roleCodesOfActorRole } from '../../src/common/constants/actor-role.constant';
import { client, createE2EApp, expectSuccess } from './helpers/app';
import { Fixtures, newPatientPayload, seedFixtures } from './helpers/fixtures';
import { flow, FlowContext } from './helpers/flow';

/**
 * WORKFLOW 1 (WF-01) — Patient Registration, Reception, Queue & Vital Signs:
 *   - Phần 1 (Appointment registration — at-hospital):
 *     bốc số -> gọi số -> tạo patient (draft) + appointment walk_in + hoá đơn phí khám
 *     -> thanh toán tiền mặt -> tạo encounter (arrived) -> khai báo lý do khám, xác minh danh tính
 *     (consent AI là tuỳ chọn) -> hoàn tất tiếp đón (patient main, encounter registered, vào hàng đợi triage).
 *   - Phần 2 (Vitals -> Doctor queue):
 *     y tá gọi bệnh nhân (dequeue) -> bắt đầu đo -> ghi sinh hiệu (tự tính BMI, hoàn tất triage +
 *     encounter waiting_for_doctor trong cùng transaction) -> điều phối vào hàng đợi bác sĩ.
 *   - Phần 3 (Walk-in không chọn bác sĩ — optional doctorId -> Round-Robin):
 *     bốc số -> gọi số -> tiếp nhận KHÔNG truyền doctorId (Appointment.doctorId = null, Encounter.doctorId = null)
 *     -> hoàn tất tiếp đón + đo sinh hiệu -> điều phối Doctor Queue tự chọn bác sĩ theo Round-Robin
 *     và đồng bộ ngược doctorId vào cả Encounter và Appointment.
 *
 * => OUTPUT: encounter đã đo sinh hiệu, ở trạng thái 'waiting_for_doctor', và có DoctorQueueEntry 'waiting'
 *    của bác sĩ trực (sẵn sàng cho WF-02).
 *
 * Các `it` chạy TUẦN TỰ và dùng chung `state`; 1 bước fail thì các bước sau cũng fail (đúng ý workflow).
 */
describe('Workflow 1: patient registration, reception, queue & vital signs', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fixtures: Fixtures;
  let ctx: FlowContext;

  const state: Record<string, any> = {};

  const vitals = {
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

  // ------------------------------------------------------------------ Phần 1: Appointment registration (at-hospital)
  describe('Phần 1: appointment registration (at-hospital -> triage queue)', () => {
    it('1. bệnh nhân bốc số at-hospital -> ticket B### ở trạng thái waiting, chưa có appointment', async () => {
      const ticket = await flow.takeTicket(ctx);

      expect(ticket).toMatchObject({ ticketPrefix: 'B', status: 'waiting', appointmentId: null });
      expect(ticket.ticketNumber).toBeGreaterThanOrEqual(1);
      state.ticketId = ticket.ticketId;
    });

    it('2. lễ tân gọi số -> ticket chuyển sang called', async () => {
      const called = await flow.callTicket(ctx, state.ticketId);

      expect(called.status).toBe('called');
      expect(called.counterNumber).toBe('Quầy 1');
    });

    it('3. lễ tân nhập thông tin -> tạo patient (status draft) + appointment walk_in (confirmed) + hoá đơn phí khám pending', async () => {
      const patientPayload = newPatientPayload();
      const served = await flow.serveTicket(ctx, state.ticketId, patientPayload);

      expect(served.queueTicket.status).toBe('done');
      expect(served.appointment).toMatchObject({
        bookingChannel: 'walk_in',
        status: 'confirmed',
        doctorId: fixtures.doctor.doctorId,
      });
      expect(served.appointment.patientId).toBeTruthy();
      expect(served.invoice).toMatchObject({ status: 'pending' });
      expect(Number(served.invoice.totalAmount)).toBeGreaterThan(0);

      // Lúc lễ tân mới tạo walk-in patient, hồ sơ ở trạng thái 'draft' cho đến khi hoàn tất đăng ký.
      const createdPatient = await prisma.patient.findUniqueOrThrow({
        where: { patientId: served.appointment.patientId },
      });
      expect(createdPatient.status).toBe('draft');

      state.patientPayload = patientPayload;
      state.appointmentId = served.appointment.appointmentId;
      state.patientId = served.appointment.patientId;
      state.invoice = served.invoice;
    });

    it('4. [exception] chưa trả phí khám thì KHÔNG tạo được encounter', async () => {
      const res = await client(app, fixtures.receptionist.token).post(
        `/encounters/from-paid-appointment/${state.appointmentId}`,
      );

      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('chưa thanh toán phí khám');
    });

    it('5. [exception] thu sai số tiền bị từ chối', async () => {
      const res = await client(app, fixtures.receptionist.token).post('/payments/cash', {
        invoiceId: state.invoice.invoiceId,
        amount: Number(state.invoice.totalAmount) - 1,
      });

      expect(res.status).toBe(400);
    });

    it('6. thu tiền mặt đúng số tiền -> payment success, hoá đơn chuyển paid', async () => {
      const { payment, confirmed } = await flow.payInvoiceByCash(ctx, state.invoice);

      expect(payment).toMatchObject({ paymentMethod: 'cash', status: 'pending' });
      expect(confirmed).toMatchObject({ paymentId: payment.paymentId, status: 'success' });

      const invoice = await prisma.invoice.findUniqueOrThrow({ where: { invoiceId: state.invoice.invoiceId } });
      expect(invoice.status).toBe('paid');
    });

    it('7. tạo encounter sau thanh toán -> encounter arrived, appointment checked_in, invoice gắn vào encounter', async () => {
      const encounter = await flow.createEncounter(ctx, state.appointmentId);

      expect(encounter).toMatchObject({
        appointmentId: state.appointmentId,
        patientId: state.patientId,
        doctorId: fixtures.doctor.doctorId,
        status: 'arrived',
      });
      expect(encounter.encounterCode).toMatch(/^LK/);

      const appointment = await prisma.appointment.findUniqueOrThrow({ where: { appointmentId: state.appointmentId } });
      expect(appointment.status).toBe('checked_in');
      const invoice = await prisma.invoice.findUniqueOrThrow({ where: { invoiceId: state.invoice.invoiceId } });
      expect(invoice.encounterId).toBe(encounter.encounterId);

      state.encounterId = encounter.encounterId;
    });

    it('8. [exception] chưa khai báo xong thì hoàn tất tiếp đón bị chặn và báo đủ các mục còn thiếu', async () => {
      const res = await client(app, fixtures.receptionist.token).post(
        `/encounters/${state.encounterId}/complete-registration`,
      );

      expect(res.status).toBe(400);
      const missing: string[] = res.body.missing;
      expect(missing).toHaveLength(2); // lý do khám + danh tính (phí khám đã trả)
      expect(missing.join(' | ')).toContain('chief complaint');
      expect(missing.join(' | ')).toContain('danh tính');

      // Chưa hoàn tất đăng ký thì patient vẫn giữ trạng thái 'draft'
      const patientStillDraft = await prisma.patient.findUniqueOrThrow({
        where: { patientId: state.patientId },
      });
      expect(patientStillDraft.status).toBe('draft');
    });

    it('9. khai báo lý do khám + xác minh danh tính (kiểm tra khớp CCCD/BHYT)', async () => {
      const complaint = await flow.addChiefComplaint(ctx, state.encounterId);
      expect(complaint).toMatchObject({ encounterId: state.encounterId, painLevel: 3 });

      // [exception] Truyền sai CCCD hoặc BHYT so với hồ sơ trong encounter bị chặn 400
      const wrongIdRes = await client(app, fixtures.receptionist.token).post(
        `/encounters/${state.encounterId}/identity-verifications`,
        {
          verificationMethod: 'national_id_card',
          verificationStatus: 'verified',
          identityNumber: '000000000000',
        },
      );
      expect(wrongIdRes.status).toBe(400);

      const wrongInsuranceRes = await client(app, fixtures.receptionist.token).post(
        `/encounters/${state.encounterId}/identity-verifications`,
        {
          verificationMethod: 'national_id_card',
          verificationStatus: 'verified',
          identityNumber: state.patientPayload.identityNumber,
          insuranceNumber: 'WRONG_INSURANCE',
        },
      );
      expect(wrongInsuranceRes.status).toBe(400);

      const verification = await flow.verifyIdentity(
        ctx,
        state.encounterId,
        state.patientPayload.identityNumber,
        state.patientPayload.insuranceNumber,
      );
      expect(verification.verificationStatus).toBe('verified');

    });

    it('10. hoàn tất tiếp đón -> patient chuyển sang main, encounter registered + vào hàng đợi triage (waiting, gán y tá)', async () => {
      const result = await flow.completeRegistration(ctx, state.encounterId);

      expect(result.encounter).toMatchObject({ encounterId: state.encounterId, status: 'registered' });
      expect(result.triageQueueEntry).toMatchObject({
        encounterId: state.encounterId,
        status: 'waiting',
      });
      expect(result.assignedNurse).toMatchObject({
        userId: result.triageQueueEntry.assignedNurseUserId,
      });
      expect(result.message).toContain('Đã phân công bệnh nhân cho y tá');
      // Y tá được gán là người ít việc nhất trong TẤT CẢ y tá đang active; DB dùng chung có thể có y tá thật
      // nên chỉ khẳng định đã gán 1 y tá đang active có role nurse, không ép đúng y tá fixture.
      const assignedNurse = await prisma.user.findUniqueOrThrow({
        where: { userId: result.triageQueueEntry.assignedNurseUserId },
        include: { role: true },
      });
      expect(assignedNurse.status).toBe('active');
      expect(roleCodesOfActorRole(ACTOR_ROLE.NURSE)).toContain(assignedNurse.role.roleCode);

      const mainPatient = await prisma.patient.findUniqueOrThrow({
        where: { patientId: state.patientId },
      });
      expect(mainPatient.status).toBe('main');

      state.triageQueueEntryId = result.triageQueueEntry.queueEntryId;
    });

    it('11. [exception] hoàn tất tiếp đón lần 2 bị chặn, không tạo trùng entry triage', async () => {
      const res = await client(app, fixtures.receptionist.token).post(
        `/encounters/${state.encounterId}/complete-registration`,
      );

      expect(res.status).toBe(400);
      const entries = await prisma.triageQueueEntry.count({ where: { encounterId: state.encounterId } });
      expect(entries).toBe(1);
    });

    it('12. kết quả phần tiếp đón: GET /encounters/:id và GET /triage-queue phản ánh đúng', async () => {
      const encounter = (await client(app, fixtures.receptionist.token).get(`/encounters/${state.encounterId}`)).body;
      expect(encounter).toMatchObject({ status: 'registered', patientId: state.patientId });
      expect(encounter.patient.status).toBe('main');
      expect(encounter.chiefComplaint).toBeTruthy();
      expect(encounter.identityVerifications).toHaveLength(1);
      expect(Array.isArray(encounter.consents)).toBe(true);

      const queue = (await client(app, fixtures.nurse.token).get('/triage-queue?status=waiting')).body;
      expect(queue.map((entry: any) => entry.queueEntryId)).toContain(state.triageQueueEntryId);
    });
  });

  // ------------------------------------------------------------------ Phần 2: Vitals -> Doctor queue
  describe('Phần 2: vitals -> doctor queue', () => {
    beforeAll(async () => {
      // Gán cố định entry từ Phần 1 cho y tá fixture để bước dequeue ở Phần 2 chạy xác định
      // (không bị phụ thuộc y tá seed khác trong DB).
      await prisma.triageQueueEntry.update({
        where: { queueEntryId: state.triageQueueEntryId },
        data: { assignedNurseUserId: fixtures.nurse.userId },
      });
    });

    it('13. tiền điều kiện: encounter registered, patient đã là main và đang waiting ở hàng đợi triage của y tá', async () => {
      const encounter = await prisma.encounter.findUniqueOrThrow({
        where: { encounterId: state.encounterId },
        include: { patient: true },
      });
      expect(encounter.status).toBe('registered');
      expect(encounter.patient.status).toBe('main');

      const queue = expectSuccess(
        await client(app, fixtures.nurse.token).get('/triage-queue?status=waiting'),
        'list triage queue',
      );
      expect(queue.map((entry: any) => entry.queueEntryId)).toContain(state.triageQueueEntryId);
    });

    it('14. y tá gọi bệnh nhân tiếp theo (dequeue) -> entry called', async () => {
      const entry = expectSuccess(await client(app, fixtures.nurse.token).post('/triage-queue/dequeue'), 'dequeue');

      expect(entry).toMatchObject({
        queueEntryId: state.triageQueueEntryId,
        encounterId: state.encounterId,
        status: 'called',
        assignedNurseUserId: fixtures.nurse.userId,
      });
    });

    it('15. y tá bắt đầu đo -> entry in_progress', async () => {
      const entry = expectSuccess(
        await client(app, fixtures.nurse.token).patch(`/triage-queue/${state.triageQueueEntryId}/start`),
        'start triage',
      );

      expect(entry.status).toBe('in_progress');
    });

    it('16. [exception] chưa có sinh hiệu thì KHÔNG điều phối được vào hàng đợi bác sĩ', async () => {
      const res = await client(app, fixtures.nurse.token).post(`/encounters/${state.encounterId}/route-doctor`);

      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('chưa có phiên ghi nhận sinh hiệu');
      expect(await prisma.doctorQueueEntry.count({ where: { encounterId: state.encounterId } })).toBe(0);
    });

    it('17. [exception] giá trị sinh hiệu ngoài khoảng cho phép bị validation chặn', async () => {
      const res = await client(app, fixtures.nurse.token).post('/vital-sessions', {
        encounterId: state.encounterId,
        patientId: state.patientId,
        recordedByUserId: fixtures.nurse.userId,
        temperature: 99,
      });

      expect(res.status).toBe(400);
    });

    it('17b. [exception] encounter và bệnh nhân đều không tồn tại -> 404 (không còn rơi về UUID 0000 rồi lỗi FK 500)', async () => {
      const res = await client(app, fixtures.nurse.token).post('/vital-sessions', {
        encounterId: randomUUID(),
        patientId: randomUUID(),
        pulse: 80,
      });

      expect(res.status).toBe(404);
      expect(await prisma.vitalSignSession.count({ where: { encounterId: state.encounterId } })).toBe(0);
    });

    it('18. y tá ghi sinh hiệu kèm queueEntryId -> có BMI tự tính, triage done, encounter waiting_for_doctor', async () => {
      const session = expectSuccess(
        await client(app, fixtures.nurse.token).post('/vital-sessions', {
          encounterId: state.encounterId,
          patientId: state.patientId,
          recordedByUserId: randomUUID(), // client cố gửi người khác -> phải bị bỏ qua, người ghi là user trong JWT
          queueEntryId: state.triageQueueEntryId,
          ...vitals,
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
      expect(byCode.BMI).toBeCloseTo(22.49, 1); // 65 / 1.7^2

      const triage = expectSuccess(
        await client(app, fixtures.nurse.token).get(`/triage-queue/${state.triageQueueEntryId}`),
        'get triage entry',
      );
      expect(triage.status).toBe('done');

      const encounter = await prisma.encounter.findUniqueOrThrow({ where: { encounterId: state.encounterId } });
      expect(encounter.status).toBe('waiting_for_doctor');

      state.vitalSessionId = session.vitalSessionId;
    });

    it('19. lịch sử sinh hiệu: /vital-sessions/latest và danh sách trả đúng phiên vừa ghi', async () => {
      const http = client(app, fixtures.nurse.token);

      const latest = expectSuccess(
        await http.get(`/vital-sessions/latest?encounterId=${state.encounterId}`),
        'latest vitals',
      );
      expect(latest.vitalSessionId).toBe(state.vitalSessionId);

      const list = expectSuccess(await http.get(`/vital-sessions?encounterId=${state.encounterId}`), 'list vitals');
      expect(list).toHaveLength(1);
    });

    it('20. điều phối vào hàng đợi bác sĩ -> bác sĩ trực nhận bệnh nhân, entry waiting', async () => {
      const result = expectSuccess(
        await client(app, fixtures.nurse.token).post(`/encounters/${state.encounterId}/route-doctor`),
        'route to doctor',
      );

      expect(result.current.encounterStatus).toBe('waiting_for_doctor');
      expect(result.queueEntry).toMatchObject({
        encounterId: state.encounterId,
        status: 'waiting',
        intakeChannel: 'walk_in',
      });
      expect(result.queueEntry.queueOrder).toBeGreaterThanOrEqual(1);

      // DB có thể còn bác sĩ thật đang trong ca (dữ liệu dùng chung) nên kiểm tra bác sĩ được chọn
      // nằm trong danh sách ứng viên đang trong ca (ưu tiên bác sĩ gán sẵn hoặc xoay vòng round-robin).
      const candidates: { doctorId: string; load: number }[] = result.assignment.candidates;
      const chosenDoctorId: string = result.queueEntry.doctorId;
      const candidateIds = candidates.map((c) => c.doctorId);
      expect(candidateIds).toContain(fixtures.doctor.doctorId);
      expect(candidateIds).toContain(chosenDoctorId);
      expect(['preassigned-doctor', 'round-robin']).toContain(result.assignment.strategy);
      expect(result.current.doctor.doctorId).toBe(chosenDoctorId);
      expect(result.assignedDoctor).toMatchObject({ doctorId: chosenDoctorId });
      expect(result.message).toContain('Bệnh nhân đã được phân công vào hàng đợi của');

      state.routedDoctorId = chosenDoctorId;
    });

    it('21. [exception] điều phối lần 2 bị chặn, không tạo trùng entry', async () => {
      const res = await client(app, fixtures.nurse.token).post(`/encounters/${state.encounterId}/route-doctor`);

      expect(res.status).toBe(400);
      expect(await prisma.doctorQueueEntry.count({ where: { encounterId: state.encounterId } })).toBe(1);
    });

    it('22. kết quả cuối: encounter đã đo vital + nằm trong doctor queue', async () => {
      const encounter = expectSuccess(
        await client(app, fixtures.doctor.token).get(`/encounters/${state.encounterId}`),
        'final encounter',
      );

      expect(encounter).toMatchObject({ status: 'waiting_for_doctor', doctorId: state.routedDoctorId });
      expect(encounter.vitalSignSessions).toHaveLength(1);
      expect(encounter.vitalSignSessions[0].observations.length).toBeGreaterThanOrEqual(9); // 8 chỉ số + BMI
      expect(encounter.doctorQueueEntry).toMatchObject({ doctorId: state.routedDoctorId, status: 'waiting' });

      const assignedNurse = expectSuccess(
        await client(app, fixtures.receptionist.token).get(`/queue-tickets/${state.ticketId}/assigned-nurse`),
        'get assigned nurse for queue ticket',
      );
      expect(assignedNurse).toMatchObject({
        ticketId: state.ticketId,
        encounterId: state.encounterId,
      });
      expect(assignedNurse.triageAssignment?.nurse?.userId).toBe(fixtures.nurse.userId);

      const assignedDoctor = expectSuccess(
        await client(app, fixtures.receptionist.token).get(`/queue-tickets/${state.ticketId}/assigned-doctor`),
        'get assigned doctor for queue ticket',
      );
      expect(assignedDoctor).toMatchObject({
        ticketId: state.ticketId,
        encounterId: state.encounterId,
      });
      expect(assignedDoctor.doctorAssignment?.doctor?.doctorId).toBe(state.routedDoctorId);
    });
  });

  // ------------------------------------------------------------------ Phần 3: Optional doctorId -> Round-Robin
  describe('Phần 3: walk-in không chọn bác sĩ (optional doctorId -> Round-Robin Doctor Queue)', () => {
    it('23. tiếp nhận walk-in KHÔNG chọn doctorId -> Appointment & Encounter có doctorId = null, tự giữ chỗ slot', async () => {
      const patientPayload = newPatientPayload();
      const ticket = await flow.takeTicket(ctx);
      await flow.callTicket(ctx, ticket.ticketId);
      const served = await flow.serveTicket(ctx, ticket.ticketId, patientPayload, { doctorId: null });

      expect(served.queueTicket.status).toBe('done');
      expect(served.appointment).toMatchObject({
        bookingChannel: 'walk_in',
        status: 'confirmed',
        doctorId: null,
        seatCounted: true,
      });
      expect(served.appointment.slotId).toBeTruthy();

      await flow.payInvoiceByCash(ctx, served.invoice);
      const encounter = await flow.createEncounter(ctx, served.appointment.appointmentId);
      expect(encounter).toMatchObject({
        appointmentId: served.appointment.appointmentId,
        doctorId: null,
        status: 'arrived',
      });

      await flow.addChiefComplaint(ctx, encounter.encounterId);
      await flow.verifyIdentity(
        ctx,
        encounter.encounterId,
        patientPayload.identityNumber,
        patientPayload.insuranceNumber,
      );
      const registered = await flow.completeRegistration(ctx, encounter.encounterId);
      expect(registered.encounter.status).toBe('registered');

      await prisma.triageQueueEntry.update({
        where: { queueEntryId: registered.triageQueueEntry.queueEntryId },
        data: { assignedNurseUserId: fixtures.nurse.userId },
      });

      state.optionalFlow = {
        ticketId: ticket.ticketId,
        appointmentId: served.appointment.appointmentId,
        patientId: encounter.patientId,
        encounterId: encounter.encounterId,
        triageQueueEntryId: registered.triageQueueEntry.queueEntryId,
      };
    });

    it('24. đo sinh hiệu và điều phối vào Doctor Queue -> tự chia Round-Robin và đồng bộ doctorId vào Encounter & Appointment', async () => {
      const opt = state.optionalFlow;
      expectSuccess(await client(app, fixtures.nurse.token).post('/triage-queue/dequeue'), 'dequeue optional');
      expectSuccess(
        await client(app, fixtures.nurse.token).patch(`/triage-queue/${opt.triageQueueEntryId}/start`),
        'start triage optional',
      );
      expectSuccess(
        await client(app, fixtures.nurse.token).post('/vital-sessions', {
          encounterId: opt.encounterId,
          patientId: opt.patientId,
          queueEntryId: opt.triageQueueEntryId,
          ...vitals,
        }),
        'record vitals optional',
      );

      const routed = expectSuccess(
        await client(app, fixtures.nurse.token).post(`/encounters/${opt.encounterId}/route-doctor`),
        'route optional doctor',
      );

      expect(routed.assignment.strategy).toBe('round-robin');
      expect(routed.assignment.preassignedDoctorId).toBeNull();
      expect(routed.queueEntry).toMatchObject({
        encounterId: opt.encounterId,
        status: 'waiting',
        intakeChannel: 'walk_in',
      });
      const assignedDoctorId = routed.queueEntry.doctorId;
      expect(assignedDoctorId).toBeTruthy();

      const updatedEncounter = await prisma.encounter.findUniqueOrThrow({ where: { encounterId: opt.encounterId } });
      const updatedAppointment = await prisma.appointment.findUniqueOrThrow({ where: { appointmentId: opt.appointmentId } });
      expect(updatedEncounter.doctorId).toBe(assignedDoctorId);
      expect(updatedAppointment.doctorId).toBe(assignedDoctorId);
    });
  });
});
