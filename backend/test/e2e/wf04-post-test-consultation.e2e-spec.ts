import { INestApplication } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../prisma/prisma.service';
import { client, createE2EApp, expectSuccess } from './helpers/app';
import { E2E_DOCTOR_PASSWORD, Fixtures, seedFixtures } from './helpers/fixtures';
import { FlowContext } from './helpers/flow';
import {
  ageAt,
  buildBloodValues,
  completeAndSignResult,
  ControllableEcgProvider,
  ECG_ANOMALY_PROVIDER,
  OrderedEncounter,
  orderDiagnostics,
  payDiagnosticsInvoice,
  seedLabActors,
  waitFor,
  Wf03Actors,
} from './helpers/wf03';

/**
 * WORKFLOW 4 (WF-04) — Post-Test Consultation, Final Diagnosis, E-Prescription, Follow-up & Encounter Closure.
 * E2E automation cho 2 demo scenario trong Commitment Section 6.4: DS-07 (main) và DS-08 (exception).
 *
 * Tiền điều kiện (WF-01 -> WF-03) được dựng bằng CHÍNH các API thật:
 *   đăng ký -> sinh hiệu -> điều phối bác sĩ -> chẩn đoán ban đầu -> chỉ định & thanh toán CLS -> KTV nhập nháp, Complete và ký kết quả máu
 *   -> Encounter tự chuyển sang 'awaiting_review'.
 *
 * Lưu ý sự khác biệt giữa Report và Code thực tế:
 *   - POST /prescriptions/:id/sign yêu cầu bác sĩ nhập lại mật khẩu, rồi chuyển draft -> signed (chưa gắn X.509 PIN / PDF signing).
 *   - POST /encounters/:id/finish gửi PDF phiếu khám qua Zalo (best-effort) và email hướng dẫn Portal nếu BN chưa liên kết;
 *     SmsService vẫn là mock.
 */
describe('Workflow 4: post-test consultation, e-prescription & follow-up', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fixtures: Fixtures;
  let ctx: FlowContext;
  let labActors: Wf03Actors;
  const ai = new ControllableEcgProvider();

  const labStaff = () => client(app, labActors.labStaff.token);

  /** Dựng 1 lượt khám đi hết WF-01..WF-03 tới trạng thái 'awaiting_review'. */
  async function reachAwaitingReview(): Promise<OrderedEncounter> {
    const ordered = await orderDiagnostics(ctx, labActors, ['blood_test']);
    await payDiagnosticsInvoice(ctx, ordered);

    const taskId = ordered.tasks.blood_test.taskId;
    expectSuccess(
      await labStaff().post(`/lab-tasks/${taskId}/receive`, { specimenCode: `WF04-${Date.now()}` }),
      'receive blood task',
    );

    const detail = expectSuccess(await labStaff().get(`/lab-tasks/${taskId}`), 'blood task detail');
    const { values } = buildBloodValues(
      detail,
      { age: ageAt(ordered.patientDob), gender: 'male' },
      { parameterCode: /^(HGB|HB)$/i },
    );

    // Vòng đời chốt kết quả: nộp NHÁP -> Complete -> KTV ký bằng mật khẩu (final); chỉ khi đó task completed -> awaiting_review.
    const draft = expectSuccess(
      await labStaff().post(`/lab-tasks/${taskId}/results`, {
        values,
        overallConclusion: 'Chỉ số trong giới hạn bình thường (E2E WF-04)',
      }),
      'submit blood result',
    );
    await completeAndSignResult(app, labActors.labStaff, draft.resultId);

    await waitFor(
      async () => {
        const enc = await prisma.encounter.findUnique({ where: { encounterId: ordered.encounterId } });
        return enc?.status === 'awaiting_review' ? enc : false;
      },
      'encounter chuyển sang awaiting_review',
    );

    return ordered;
  }

  /** Tìm hoặc tạo slot trống sau 14 ngày cho bác sĩ để test đặt lịch tái khám (F-14). */
  async function ensureFutureSlotForDoctor(doctorId: string) {
    const targetDate = new Date(Date.now() + 14 * 86_400_000);
    const workDate = new Date(Date.UTC(targetDate.getUTCFullYear(), targetDate.getUTCMonth(), targetDate.getUTCDate()));
    const slotStartTime = new Date(Date.UTC(targetDate.getUTCFullYear(), targetDate.getUTCMonth(), targetDate.getUTCDate(), 9, 0, 0));
    const slotEndTime = new Date(Date.UTC(targetDate.getUTCFullYear(), targetDate.getUTCMonth(), targetDate.getUTCDate(), 9, 30, 0));

    const existing = await prisma.appointmentSlot.findFirst({
      where: {
        status: 'free',
        slotStartTime: { gt: workDate },
        schedule: { doctorId, status: 'active' },
      },
      orderBy: { slotStartTime: 'asc' },
    });
    if (existing && existing.bookedCount < existing.capacity) {
      return existing;
    }

    const schedule = await prisma.doctorSchedule.upsert({
      where: {
        doctorId_workDate_session: { doctorId, workDate, session: 'morning' },
      },
      update: { status: 'active' },
      create: {
        doctorId,
        workDate,
        session: 'morning',
        startTime: new Date('1970-01-01T08:00:00.000Z'),
        endTime: new Date('1970-01-01T11:30:00.000Z'),
        slotDurationMins: 30,
        maxPatientsPerSlot: 5,
        status: 'active',
      },
    });

    return prisma.appointmentSlot.create({
      data: {
        scheduleId: schedule.scheduleId,
        slotStartTime,
        slotEndTime,
        capacity: 5,
        bookedCount: 0,
        status: 'free',
      },
    });
  }

  beforeAll(async () => {
    app = await createE2EApp((b) => b.overrideProvider(ECG_ANOMALY_PROVIDER).useValue(ai));
    prisma = app.get(PrismaService);
    fixtures = await seedFixtures(app);
    labActors = await seedLabActors(app);
    ctx = { app, fixtures };
  }, 180_000);

  afterAll(async () => {
    await app.close();
  });

  // ================================================================================================================
  describe('DS-07 (main): final diagnosis I20.9 -> prescription -> sign -> follow-up 14d -> finish encounter', () => {
    let ordered: OrderedEncounter;
    let finalDiagnosisId: string;
    let prescriptionId: string;
    let followUpSlotId: string;
    let slotBookedBefore: number;

    const doctorHttp = () => client(app, ordered.doctor.token);

    beforeAll(async () => {
      ordered = await reachAwaitingReview();
    }, 180_000);

    it('1. bác sĩ xem CaseTimeline khi encounter đang awaiting_review -> readyForConclusion = true', async () => {
      const timeline = expectSuccess(
        await doctorHttp().get(`/post-test-consultation/encounters/${ordered.encounterId}/timeline`),
        'get case timeline',
      );

      expect(timeline.encounter.status).toBe('awaiting_review');
      expect(timeline.readyForConclusion).toBe(true);
    });

    it('2. [F-12] bác sĩ xác nhận chẩn đoán cuối cùng ICD-10 I20.9 (diagnosisType=final, isPrimary=true)', async () => {
      const diagnosis = expectSuccess(
        await doctorHttp().post(`/post-test-consultation/encounters/${ordered.encounterId}/diagnosis-conclusion`, {
          icd10Code: 'I20.9',
          isPrimary: true,
          notes: 'Đau thắt ngực ổn định sau khi loại trừ nhồi máu cơ tim cấp (E2E)',
        }),
        'create final diagnosis',
      );

      expect(diagnosis.diagnosisType).toBe('final');
      expect(diagnosis.isPrimary).toBe(true);
      expect(diagnosis.icd10Code).toBe('I20.9');
      finalDiagnosisId = diagnosis.diagnosisId;
    });

    it('3. [F-13] bác sĩ tạo đơn thuốc nháp (status=draft) từ danh mục thuốc tim mạch', async () => {
      const drugs = expectSuccess(await doctorHttp().get('/drugs/all'), 'get all drugs');
      expect(Array.isArray(drugs) && drugs.length > 0).toBe(true);

      const selectedDrugs = drugs.slice(0, Math.min(2, drugs.length));
      const prescription = expectSuccess(
        await doctorHttp().post('/prescriptions', {
          encounterId: ordered.encounterId,
          diagnosisId: finalDiagnosisId,
          items: selectedDrugs.map((d: any) => ({
            drugId: d.drugId,
            quantity: 30,
            dosage: '1 viên/lần',
            frequency: '1 lần/ngày',
            durationDays: 30,
            instruction: 'Uống sau ăn tối',
          })),
        }),
        'create draft prescription',
      );

      expect(prescription.status).toBe('draft');
      expect(prescription.items.length).toBe(selectedDrugs.length);
      prescriptionId = prescription.prescriptionId;
    });

    it('4. [Validation] KHÔNG thể kết thúc lượt khám khi đơn thuốc mới ở trạng thái draft (400)', async () => {
      const res = await doctorHttp().post(`/encounters/${ordered.encounterId}/finish`, {});

      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('đơn thuốc đã ký');
    });

    it('5. [F-13] bác sĩ ký xác nhận đơn thuốc bằng mật khẩu -> status=signed, có signedAt (sai/thiếu mật khẩu bị chặn 401)', async () => {
      // Bác sĩ được điều phối có thể là bác sĩ thật trong DB dùng chung (không phải fixture) -> đặt tạm mật khẩu đã biết rồi trả lại nguyên trạng.
      const doctorUserId = ordered.doctor.userId;
      const originalHash = (await prisma.user.findUniqueOrThrow({ where: { userId: doctorUserId }, select: { passwordHash: true } })).passwordHash;
      await prisma.user.update({ where: { userId: doctorUserId }, data: { passwordHash: bcrypt.hashSync(E2E_DOCTOR_PASSWORD, 4) } });

      let signed: any;
      try {
        const noPassword = await doctorHttp().post(`/prescriptions/${prescriptionId}/sign`, {});
        expect([400, 401]).toContain(noPassword.status); // DTO validation (400) hoặc service (401): đều không được ký

        const wrongPassword = await doctorHttp().post(`/prescriptions/${prescriptionId}/sign`, { password: 'sai-mat-khau' });
        expect(wrongPassword.status).toBe(401);
        expect((await prisma.prescription.findUniqueOrThrow({ where: { prescriptionId } })).status).toBe('draft');

        signed = expectSuccess(
          await doctorHttp().post(`/prescriptions/${prescriptionId}/sign`, { password: E2E_DOCTOR_PASSWORD }),
          'sign prescription',
        );
      } finally {
        await prisma.user.update({ where: { userId: doctorUserId }, data: { passwordHash: originalHash } });
      }

      expect(signed.status).toBe('signed');
      expect(signed.signedAt).toBeTruthy();
    });

    it('6. [F-12, F-14] lưu tư vấn điều trị và đặt lịch tái khám sau 14 ngày -> tạo Appointment follow_up & bookedCount +1', async () => {
      const slot = await ensureFutureSlotForDoctor(ordered.doctor.doctorId);
      followUpSlotId = slot.slotId;
      slotBookedBefore = slot.bookedCount;

      const consultation = expectSuccess(
        await doctorHttp().put(`/post-test-consultation/encounters/${ordered.encounterId}/treatment-consultation`, {
          conditionExplanation: 'Giải thích kết quả xét nghiệm máu bình thường và hướng theo dõi đau thắt ngực.',
          treatmentPlan: 'Duy trì thuốc theo đơn 30 ngày và tái khám sau 14 ngày.',
          lifestyleAdvice: 'Hạn chế gắng sức đột ngột, kiêng thuốc lá.',
          nutritionAdvice: 'Ăn nhạt, giảm mỡ bão hòa.',
          followUpRequired: true,
          followUpIntervalDays: 14,
          followUpSlotId,
        }),
        'upsert treatment consultation with follow-up',
      );

      expect(consultation.followUpRequired).toBe(true);

      const followUp = await prisma.appointment.findFirst({
        where: { sourceEncounterId: ordered.encounterId, appointmentType: 'follow_up' },
      });
      expect(followUp).toBeTruthy();
      expect(followUp?.bookingChannel).toBe('doctor_follow_up');

      const updatedSlot = await prisma.appointmentSlot.findUniqueOrThrow({ where: { slotId: followUpSlotId } });
      expect(updatedSlot.bookedCount).toBe(slotBookedBefore + 1);
    });

    it('7. [Closure] bác sĩ kết thúc lượt khám -> Encounter finished, Appointment completed, QueueEntry done', async () => {
      const finished = expectSuccess(
        await doctorHttp().post(`/encounters/${ordered.encounterId}/finish`, {}),
        'finish encounter',
      );

      expect(finished.encounter.status).toBe('finished');
      expect(finished.encounter.finishedAt).toBeTruthy();
      expect(finished.appointment.status).toBe('completed');
      expect(finished.doctorQueueEntry?.status).toBe('done');
      expect(finished).toHaveProperty('pdfDelivery');
      expect(finished).toHaveProperty('portalGuideEmail');
    });
  });

  // ================================================================================================================
  describe('DS-08 (exception): inconclusive review -> order additional Chest X-ray -> encounter back to awaiting_diagnostics', () => {
    let ordered: OrderedEncounter;
    let initialDiagnosisId: string;

    const doctorHttp = () => client(app, ordered.doctor.token);

    beforeAll(async () => {
      ordered = await reachAwaitingReview();
      const existingDiag = await prisma.diagnosis.findFirstOrThrow({
        where: { encounterId: ordered.encounterId },
        orderBy: { diagnosedAt: 'desc' },
      });
      initialDiagnosisId = existingDiag.diagnosisId;
    }, 180_000);

    it('bác sĩ chỉ định thêm X-quang ngực (CXRPA) từ awaiting_review -> encounter quay lại awaiting_diagnostics', async () => {
      const services = expectSuccess(
        await doctorHttp().get('/doctor-examination/services?modality=xray'),
        'get xray services',
      );
      const list: any[] = Array.isArray(services) ? services : (services.items ?? services.data ?? []);
      const cxr = list.find((s) => s.serviceCode === 'CXRPA') ?? list[0];
      expect(cxr).toBeTruthy();

      const newOrder = expectSuccess(
        await doctorHttp().post(`/doctor-examination/encounters/${ordered.encounterId}/test-orders`, {
          diagnosisId: initialDiagnosisId,
          clinicalIndication: 'Kết quả ban đầu chưa đủ kết luận — chỉ định thêm X-quang ngực (DS-08)',
          items: [{ serviceId: cxr.serviceId }],
        }),
        'create additional test order',
      );

      expect(newOrder.orderId).toBeTruthy();

      const encounter = await prisma.encounter.findUniqueOrThrow({ where: { encounterId: ordered.encounterId } });
      expect(encounter.status).toBe('awaiting_diagnostics');
    });
  });
});
