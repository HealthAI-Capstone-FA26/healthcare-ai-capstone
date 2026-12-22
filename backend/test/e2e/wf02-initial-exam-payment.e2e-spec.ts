import { INestApplication } from '@nestjs/common';
import { createHmac, randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { ACTOR_ROLE, roleCodesOfActorRole } from '../../src/common/constants/actor-role.constant';
import {
  CreatePaymentLinkInput,
  CreatePaymentLinkOutput,
  PAYMENT_GATEWAY_PORT,
  PaymentGatewayPort,
} from '../../src/modules/payment/payment/ports/payment-gateway.port';
import { client, createE2EApp, expectSuccess, signToken } from './helpers/app';
import { Fixtures, seedFixtures } from './helpers/fixtures';
import { FlowContext, runRegistrationFlow } from './helpers/flow';
import { waitFor } from './helpers/wf03';

/**
 * Test double cho PayOS Gateway (PAYMENT_GATEWAY_PORT) trong CI E2E:
 * - Không gọi mạng ra api-merchant.payos.vn nhưng vẫn kiểm tra chữ ký HMAC_SHA256 thật sự.
 * - Lưu lại orderCode/amount/paymentLinkId cuối cùng để kịch bản DS-03 (webhook code='00') và
 *   DS-04 (webhook code!='00' + chữ ký sai 400) ký đúng hoặc cố tình ký sai payload.
 */
class ControllablePayOsGateway implements PaymentGatewayPort {
  readonly checksumKey = 'e2e-payos-checksum-secret-key';
  lastInput: CreatePaymentLinkInput | null = null;
  lastLink: CreatePaymentLinkOutput | null = null;

  async createPaymentLink(input: CreatePaymentLinkInput): Promise<CreatePaymentLinkOutput> {
    this.lastInput = input;
    const paymentLinkId = `payos-e2e-${input.orderCode}-${randomBytes(3).toString('hex')}`;
    const output: CreatePaymentLinkOutput = {
      checkoutUrl: `https://pay.payos.vn/web/${paymentLinkId}`,
      paymentLinkId,
      qrCode: `00020101021238570010A000000727012700069704220113${input.orderCode}`,
      accountNumber: '19006868',
      accountName: 'PHONG KHAM TIM MACH 4AM',
      bin: '970422',
      description: input.description,
    };
    this.lastLink = output;
    return output;
  }

  verifyWebhookSignature(data: Record<string, any>, signature: string): boolean {
    if (!signature) return false;
    return this.signData(data ?? {}) === signature;
  }

  async getPaymentLinkInformation(_orderCode: number | string): Promise<any> {
    return null;
  }

  signData(fields: Record<string, any>): string {
    const sorted = Object.keys(fields).sort();
    const raw = sorted.map((k) => `${k}=${fields[k]}`).join('&');
    return createHmac('sha256', this.checksumKey).update(raw).digest('hex');
  }
}

interface RoutedWaitingEncounter {
  encounterId: string;
  patientId: string;
  appointmentId: string;
  assignedDoctor: { doctorId: string; userId: string; email: string; token: string };
  otherDoctor: { doctorId: string; userId: string; email: string; token: string };
}

/**
 * WORKFLOW 2 (WF-02) — Patient Initial Examination, Paraclinical Test Ordering, and Payment.
 * E2E automation cho 2 demo scenario trong BM04 Review 2 Commitment Section 6.2:
 *   - DS-03 (Main): Bác sĩ phụ trách mở case overview & bắt đầu khám (bác sĩ khác -> 403 Forbidden)
 *     -> lưu phiếu khám lâm sàng tim mạch -> nhập chẩn đoán sơ bộ ICD-10 I20.9 (initial, primary)
 *     -> chỉ định cận lâm sàng (ECG monitoring + Blood testing) với snapshot giá & task payment_pending
 *     -> lễ tân lập hoá đơn diagnostics -> tạo link/QR PayOS -> webhook PayOS code='00' thanh toán thành công
 *     -> Invoice paid, PDF lưu trên MinIO/S3, cả 2 DiagnosticTask chuyển ready (paymentVerified=true),
 *        gửi thông báo payment_success.
 *   - DS-04 (Exception): Encounter đang awaiting_diagnostics có chỉ định ECG + Blood testing (payment_pending)
 *     -> lễ tân lập hoá đơn diagnostics -> tạo thanh toán QR PayOS -> webhook chữ ký sai bị từ chối (400)
 *     -> webhook chữ ký đúng nhưng code!='00' (thanh toán lỗi) -> Payment chuyển failed, Invoice vẫn pending,
 *        cả 2 task vẫn bị chặn ở payment_pending -> lễ tân chuyển sang thu tiền mặt (Cash) đủ số tiền và xác nhận
 *     -> Cash Payment success, Invoice paid, cả 2 task chuyển ready (paymentVerified=true), PDF lưu MinIO,
 *        gửi thông báo payment_success và lưu vết vào AuditLog.
 */
describe('Workflow 2: patient initial examination, paraclinical test ordering & payment', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fixtures: Fixtures;
  let ctx: FlowContext;
  const payos = new ControllablePayOsGateway();

  /** Dựng thêm 1 bác sĩ khác không phụ trách ca khám để kiểm tra RBAC/Ownership 403 Forbidden (DS-03 precondition). */
  async function createOtherDoctor(): Promise<{ doctorId: string; userId: string; email: string; token: string }> {
    const runId = randomBytes(4).toString('hex');
    const role = await prisma.role.findFirstOrThrow({
      where: { roleCode: { in: roleCodesOfActorRole(ACTOR_ROLE.DOCTOR) } },
    });
    const user = await prisma.user.create({
      data: {
        email: `e2e-other-doctor-${runId}@example.test`,
        passwordHash: 'e2e-not-used',
        status: 'active',
        emailVerified: true,
        roleId: role.roleId,
      },
    });
    const doc = await prisma.doctor.create({
      data: {
        userId: user.userId,
        doctorCode: `E2EO${runId}`,
        fullName: 'BS Khac (Khong phu trach)',
        isActive: true,
      },
    });
    return {
      doctorId: doc.doctorId,
      userId: user.userId,
      email: user.email,
      token: signToken(app, user),
    };
  }

  /**
   * Đưa 1 bệnh nhân đi qua WF-01 (đăng ký -> đóng phí khám -> khai báo -> đo sinh hiệu -> điều phối bác sĩ)
   * tới đúng trạng thái trigger của WF-02: Encounter = 'waiting_for_doctor', DoctorQueueEntry = 'waiting'.
   */
  async function reachWaitingForDoctor(): Promise<RoutedWaitingEncounter> {
    const reg = await runRegistrationFlow(ctx);
    const nurse = client(app, fixtures.nurse.token);

    expectSuccess(await nurse.post('/triage-queue/dequeue'), 'dequeue triage');
    expectSuccess(await nurse.patch(`/triage-queue/${reg.triageQueueEntryId}/start`), 'start triage');
    expectSuccess(
      await nurse.post('/vital-sessions', {
        encounterId: reg.encounterId,
        patientId: reg.patientId,
        recordedByUserId: fixtures.nurse.userId,
        queueEntryId: reg.triageQueueEntryId,
        pulse: 82,
        systolicBp: 125,
        diastolicBp: 82,
        temperature: 36.7,
        respiratoryRate: 17,
        spo2: 98,
        height: 168,
        weight: 62,
      }),
      'record vitals',
    );

    const routed = expectSuccess(await nurse.post(`/encounters/${reg.encounterId}/route-doctor`), 'route doctor');
    const doctorRow = await prisma.doctor.findUniqueOrThrow({
      where: { doctorId: routed.queueEntry.doctorId },
      include: { user: true },
    });

    const assignedDoctor = {
      doctorId: doctorRow.doctorId,
      userId: doctorRow.userId,
      email: doctorRow.user.email,
      token: signToken(app, { userId: doctorRow.userId, email: doctorRow.user.email }),
    };
    const otherDoctor = await createOtherDoctor();

    return {
      encounterId: reg.encounterId,
      patientId: reg.patientId,
      appointmentId: reg.appointmentId,
      assignedDoctor,
      otherDoctor,
    };
  }

  /** Lấy 2 dịch vụ cận lâm sàng chuẩn (ECG monitoring: RESTECG12, Blood testing: BLOODFULL). */
  async function pickEcgAndBloodServices(doctorToken: string) {
    const http = client(app, doctorToken);
    const ecgRes = expectSuccess(await http.get('/doctor-examination/services?modality=ecg'), 'get ecg services');
    const bloodRes = expectSuccess(
      await http.get('/doctor-examination/services?modality=blood_test'),
      'get blood services',
    );
    const ecgList: any[] = Array.isArray(ecgRes) ? ecgRes : (ecgRes.items ?? ecgRes.data ?? []);
    const bloodList: any[] = Array.isArray(bloodRes) ? bloodRes : (bloodRes.items ?? bloodRes.data ?? []);

    const ecgService = ecgList.find((s) => s.serviceCode === 'RESTECG12') ?? ecgList[0];
    const bloodService = bloodList.find((s) => s.serviceCode === 'BLOODFULL') ?? bloodList[0];
    expect(ecgService).toBeTruthy();
    expect(bloodService).toBeTruthy();

    return { ecgService, bloodService };
  }

  beforeAll(async () => {
    app = await createE2EApp((b) => b.overrideProvider(PAYMENT_GATEWAY_PORT).useValue(payos));
    prisma = app.get(PrismaService);
    fixtures = await seedFixtures(app);
    ctx = { app, fixtures };
  }, 180_000);

  afterAll(async () => {
    await app.close();
  });

  // ================================================================================================================
  describe('DS-03 (main): clinical exam -> initial ICD-10 I20.9 -> order ECG & Blood test -> PayOS QR webhook paid', () => {
    let routed: RoutedWaitingEncounter;
    let initialDiagnosisId: string;
    let orderId: string;
    let invoiceId: string;
    let invoiceTotal: number;
    let payosPaymentId: string;

    const assignedDoctorHttp = () => client(app, routed.assignedDoctor.token);
    const otherDoctorHttp = () => client(app, routed.otherDoctor.token);
    const receptionistHttp = () => client(app, fixtures.receptionist.token);

    beforeAll(async () => {
      routed = await reachWaitingForDoctor();
    }, 180_000);

    it('1. tiền điều kiện & phân quyền: encounter đang waiting_for_doctor; bác sĩ không phụ trách bị chặn 403 Forbidden', async () => {
      const encBefore = await prisma.encounter.findUniqueOrThrow({
        where: { encounterId: routed.encounterId },
        include: { doctorQueueEntry: true },
      });
      expect(encBefore.status).toBe('waiting_for_doctor');
      expect(encBefore.doctorQueueEntry?.status).toBe('waiting');

      const forbiddenStart = await otherDoctorHttp().post(
        `/doctor-examination/encounters/${routed.encounterId}/start`,
        {},
      );
      expect(forbiddenStart.status).toBe(403);
    });

    it('2. [F-06] bác sĩ phụ trách mở case overview và bấm bắt đầu khám -> Encounter & DoctorQueueEntry chuyển in_progress', async () => {
      const overview = expectSuccess(
        await assignedDoctorHttp().get(`/doctor-examination/encounters/${routed.encounterId}/overview`),
        'get case overview',
      );
      expect(overview.encounter.encounterId).toBe(routed.encounterId);
      expect(overview.latestVitalSession).toBeTruthy();

      const started = expectSuccess(
        await assignedDoctorHttp().post(`/doctor-examination/encounters/${routed.encounterId}/start`, {}),
        'start clinical examination',
      );
      expect(started).toMatchObject({
        encounterId: routed.encounterId,
        status: 'in_progress',
        doctorId: routed.assignedDoctor.doctorId,
      });

      const queueEntry = await prisma.doctorQueueEntry.findUniqueOrThrow({
        where: { encounterId: routed.encounterId },
      });
      expect(queueEntry.status).toBe('in_progress');
    });

    it('3. [F-06] bác sĩ hoàn thành và lưu phiếu khám lâm sàng tim mạch (nhìn, sờ, gõ, nghe)', async () => {
      const savedExam = expectSuccess(
        await assignedDoctorHttp().post(
          `/doctor-examination/encounters/${routed.encounterId}/clinical-examination`,
          {
            patientPosition: 'Nằm ngửa, đầu cao 30 độ',
            inspectionFindings: 'Lồng ngực cân đối, không tuần hoàn bàng hệ, tĩnh mạch cổ không nổi.',
            palpationFindings: 'Mỏm tim ở khoang liên sườn V đường trung đòn trái, không rung miu.',
            percussionFindings: 'Diện đục của tim trong giới hạn bình thường.',
            auscultationFindings: 'T1, T2 đều rõ, tần số 82 chu kỳ/phút, không tiếng thổi bệnh lý.',
            clinicalNotes: 'Đau thắt ngực khi gắng sức, nghi ngờ thiếu máu cơ tim cục bộ (DS-03).',
          },
        ),
        'save cardiovascular clinical examination form',
      );

      expect(savedExam.encounterId).toBe(routed.encounterId);
      expect(savedExam.doctorId).toBe(routed.assignedDoctor.doctorId);
      expect(savedExam.auscultationFindings).toContain('T1, T2');

      const count = await prisma.clinicalExamination.count({ where: { encounterId: routed.encounterId } });
      expect(count).toBe(1);
    });

    it('4. [F-06] bác sĩ nhập chẩn đoán sơ bộ chính ICD-10 I20.9 (diagnosisType=initial, isPrimary=true)', async () => {
      const diagnosis = expectSuccess(
        await assignedDoctorHttp().post(`/doctor-examination/encounters/${routed.encounterId}/diagnoses`, {
          icd10Code: 'I20.9',
          diagnosisType: 'initial',
          isPrimary: true,
          notes: 'Đau thắt ngực, chưa xác định (Angina pectoris, unspecified)',
        }),
        'create primary initial diagnosis I20.9',
      );

      expect(diagnosis).toMatchObject({
        encounterId: routed.encounterId,
        icd10Code: 'I20.9',
        diagnosisType: 'initial',
        isPrimary: true,
      });
      initialDiagnosisId = diagnosis.diagnosisId;
    });

    it('5. [F-06] bác sĩ hoàn tất khám lâm sàng sau khi có phiếu khám và chẩn đoán chính', async () => {
      const completedExam = expectSuccess(
        await assignedDoctorHttp().post(
          `/doctor-examination/encounters/${routed.encounterId}/clinical-examination/complete`,
        ),
        'complete clinical examination',
      );

      expect(completedExam.status).toBe('completed');
      expect(completedExam.completedAt).toBeTruthy();
    });

    it('6. [F-07] bác sĩ chỉ định 2 cận lâm sàng (ECG monitoring & Blood testing) -> snapshot giá, 2 task payment_pending, Encounter awaiting_diagnostics', async () => {
      const { ecgService, bloodService } = await pickEcgAndBloodServices(routed.assignedDoctor.token);
      const expectedSum = Number(ecgService.price) + Number(bloodService.price);

      const order = expectSuccess(
        await assignedDoctorHttp().post(`/doctor-examination/encounters/${routed.encounterId}/test-orders`, {
          diagnosisId: initialDiagnosisId,
          priority: 'routine',
          clinicalIndication: 'Đánh giá thiếu máu cơ tim và loại trừ hội chứng vành cấp (DS-03)',
          items: [{ serviceId: ecgService.serviceId }, { serviceId: bloodService.serviceId }],
        }),
        'order ECG and Blood testing',
      );

      expect(order.status).toBe('ordered');
      expect(order.items).toHaveLength(2);
      orderId = order.orderId;

      const snapshotSum = order.items.reduce((s: number, it: any) => s + Number(it.unitPrice), 0);
      expect(snapshotSum).toBe(expectedSum);
      invoiceTotal = expectedSum;

      const encounter = await prisma.encounter.findUniqueOrThrow({ where: { encounterId: routed.encounterId } });
      expect(encounter.status).toBe('awaiting_diagnostics');

      const tasks = await prisma.diagnosticTask.findMany({
        where: { orderItem: { orderId } },
      });
      expect(tasks).toHaveLength(2);
      for (const task of tasks) {
        expect(task.status).toBe('payment_pending');
        expect(task.paymentVerified).toBe(false);
      }
    });

    it('7. [F-08] lễ tân lập hoá đơn cận lâm sàng (invoiceType=diagnostics, status=pending, total = tổng 2 dịch vụ)', async () => {
      const invoice = expectSuccess(
        await receptionistHttp().post('/invoices/generate', { encounterId: routed.encounterId }),
        'generate diagnostics invoice',
      );

      expect(invoice).toMatchObject({
        encounterId: routed.encounterId,
        invoiceType: 'diagnostics',
        status: 'pending',
      });
      expect(invoice.items).toHaveLength(2);
      expect(Number(invoice.totalAmount)).toBe(invoiceTotal);
      invoiceId = invoice.invoiceId;
    });

    it('8. [F-08, F-15] lễ tân tạo thanh toán QR PayOS -> webhook PayOS code=00 tới -> Payment success, Invoice paid, PDF lưu MinIO, 2 task ready (paymentVerified=true), gửi thông báo payment_success', async () => {
      const link = expectSuccess(
        await receptionistHttp().post('/payments/bank-transfer', { invoiceId }),
        'create PayOS QR payment',
      );
      expect(link.paymentId).toBeTruthy();
      expect(link.checkoutUrl).toContain('https://pay.payos.vn/web/');
      expect(link.qrCode).toBeTruthy();
      payosPaymentId = link.paymentId;

      const txBefore = await prisma.paymentGatewayTransaction.findUniqueOrThrow({
        where: { paymentId: payosPaymentId },
      });
      expect(txBefore.status).toBe('initiated');
      const orderCode = (txBefore.requestPayload as any).orderCode;

      const webhookData = {
        orderCode,
        amount: invoiceTotal,
        description: link.description,
        accountNumber: '19006868',
        reference: `FT${Date.now()}`,
        transactionDateTime: new Date().toISOString(),
        currency: 'VND',
        paymentLinkId: txBefore.providerTransactionRef,
        code: '00',
        desc: 'Thành công',
      };
      const signature = payos.signData(webhookData);

      const webhookRes = expectSuccess(
        await client(app).post('/payments/bank-transfer/webhook', {
          code: '00',
          desc: 'success',
          success: true,
          data: webhookData,
          signature,
        }),
        'dispatch PayOS webhook success',
      );
      expect(webhookRes).toEqual({ received: true });

      const paymentAfter = await prisma.payment.findUniqueOrThrow({
        where: { paymentId: payosPaymentId },
        include: { gatewayTransaction: true },
      });
      expect(paymentAfter.status).toBe('success');
      expect(paymentAfter.gatewayTransaction?.status).toBe('success');

      const invoiceAfter = await prisma.invoice.findUniqueOrThrow({ where: { invoiceId } });
      expect(invoiceAfter.status).toBe('paid');
      expect(invoiceAfter.pdfFileUrl).toContain(`invoices/${invoiceId}.pdf`);

      const tasksAfter = await waitFor(async () => {
        const list = await prisma.diagnosticTask.findMany({ where: { orderItem: { orderId } } });
        return list.length === 2 && list.every((t) => t.status === 'ready' && t.paymentVerified === true)
          ? list
          : false;
      }, 'both diagnostic tasks transition to ready with paymentVerified=true');
      expect(tasksAfter).toHaveLength(2);

      const notification = await waitFor(
        async () =>
          prisma.notification.findFirst({
            where: {
              recipientPatientId: routed.patientId,
              notificationType: 'payment_success',
              referenceId: invoiceId,
            },
          }),
        'payment_success notification dispatched to patient',
      );
      expect(notification).toBeTruthy();
    });
  });

  // ================================================================================================================
  describe('DS-04 (exception): PayOS QR payment fails (code != 00) -> tasks stay blocked -> fallback to Cash payment succeeds', () => {
    let routed: RoutedWaitingEncounter;
    let orderId: string;
    let invoiceId: string;
    let invoiceTotal: number;
    let failedQrPaymentId: string;

    const assignedDoctorHttp = () => client(app, routed.assignedDoctor.token);
    const receptionistHttp = () => client(app, fixtures.receptionist.token);

    beforeAll(async () => {
      routed = await reachWaitingForDoctor();

      expectSuccess(
        await assignedDoctorHttp().post(`/doctor-examination/encounters/${routed.encounterId}/start`),
        'DS-04 precondition: start clinical examination',
      );
      expectSuccess(
        await assignedDoctorHttp().post(
          `/doctor-examination/encounters/${routed.encounterId}/clinical-examination`,
          {
            patientPosition: 'Nằm ngửa, đầu cao 30 độ',
            inspectionFindings: 'Lồng ngực cân đối, không tuần hoàn bàng hệ, tĩnh mạch cổ không nổi.',
            palpationFindings: 'Mỏm tim ở khoang liên sườn V đường trung đòn trái, không rung miu.',
            percussionFindings: 'Diện đục của tim trong giới hạn bình thường.',
            auscultationFindings: 'T1, T2 đều rõ, tần số 82 chu kỳ/phút, không tiếng thổi bệnh lý.',
            clinicalNotes: 'Đau thắt ngực khi gắng sức (DS-04).',
          },
        ),
        'DS-04 precondition: save clinical examination',
      );

      const diagnosis = expectSuccess(
        await assignedDoctorHttp().post(`/doctor-examination/encounters/${routed.encounterId}/diagnoses`, {
          icd10Code: 'I20.9',
          diagnosisType: 'initial',
          isPrimary: true,
        }),
        'DS-04 precondition: initial diagnosis',
      );

      const completedExam = expectSuccess(
        await assignedDoctorHttp().post(
          `/doctor-examination/encounters/${routed.encounterId}/clinical-examination/complete`,
        ),
        'DS-04 precondition: complete clinical examination',
      );
      expect(completedExam.status).toBe('completed');

      const { ecgService, bloodService } = await pickEcgAndBloodServices(routed.assignedDoctor.token);
      invoiceTotal = Number(ecgService.price) + Number(bloodService.price);

      const order = expectSuccess(
        await assignedDoctorHttp().post(`/doctor-examination/encounters/${routed.encounterId}/test-orders`, {
          diagnosisId: diagnosis.diagnosisId,
          clinicalIndication: 'DS-04 precondition: ordered ECG and Blood testing',
          items: [{ serviceId: ecgService.serviceId }, { serviceId: bloodService.serviceId }],
        }),
        'DS-04 precondition: order tests',
      );
      orderId = order.orderId;
    }, 180_000);

    it('1. lễ tân lập hoá đơn cận lâm sàng (status=pending, tổng tiền = tổng các dịch vụ đã chỉ định)', async () => {
      const enc = await prisma.encounter.findUniqueOrThrow({ where: { encounterId: routed.encounterId } });
      expect(enc.status).toBe('awaiting_diagnostics');

      const invoice = expectSuccess(
        await receptionistHttp().post('/invoices/generate', { encounterId: routed.encounterId }),
        'generate diagnostics invoice (DS-04)',
      );
      expect(invoice).toMatchObject({
        encounterId: routed.encounterId,
        invoiceType: 'diagnostics',
        status: 'pending',
      });
      expect(Number(invoice.totalAmount)).toBe(invoiceTotal);
      invoiceId = invoice.invoiceId;
    });

    it('2. [F-08] lễ tân tạo link QR PayOS; webhook chữ ký giả mạo bị từ chối 401 Unauthorized', async () => {
      const link = expectSuccess(
        await receptionistHttp().post('/payments/bank-transfer', { invoiceId }),
        'create PayOS QR link (DS-04)',
      );
      failedQrPaymentId = link.paymentId;

      const badWebhook = await client(app).post('/payments/bank-transfer/webhook', {
        code: '00',
        desc: 'success',
        success: true,
        data: { orderCode: 999999, amount: invoiceTotal },
        signature: 'invalid-hmac-signature',
      });
      expect(badWebhook.status).toBe(401);
    });

    it('3. thanh toán PayOS thất bại (webhook hợp lệ nhưng code != 00) -> Payment chuyển failed, Invoice vẫn pending, 2 task vẫn bị chặn ở payment_pending', async () => {
      const txRecord = await prisma.paymentGatewayTransaction.findUniqueOrThrow({
        where: { paymentId: failedQrPaymentId },
      });
      const orderCode = (txRecord.requestPayload as any).orderCode;

      const failedWebhookData = {
        orderCode,
        amount: invoiceTotal,
        description: 'Thanh toan that bai',
        paymentLinkId: txRecord.providerTransactionRef,
        code: '01',
        desc: 'Giao dịch bị huỷ hoặc lỗi ngân hàng',
      };
      const signature = payos.signData(failedWebhookData);

      const res = expectSuccess(
        await client(app).post('/payments/bank-transfer/webhook', {
          code: '01',
          desc: 'Cancelled/Failed',
          success: false,
          data: failedWebhookData,
          signature,
        }),
        'dispatch failed PayOS webhook (code != 00)',
      );
      expect(res).toEqual({ received: true });

      const failedPayment = await prisma.payment.findUniqueOrThrow({
        where: { paymentId: failedQrPaymentId },
        include: { gatewayTransaction: true },
      });
      expect(failedPayment.status).toBe('failed');
      expect(failedPayment.gatewayTransaction?.status).toBe('failed');

      const invoiceStillPending = await prisma.invoice.findUniqueOrThrow({ where: { invoiceId } });
      expect(invoiceStillPending.status).toBe('pending');

      const blockedTasks = await prisma.diagnosticTask.findMany({ where: { orderItem: { orderId } } });
      expect(blockedTasks).toHaveLength(2);
      for (const task of blockedTasks) {
        expect(task.status).toBe('payment_pending');
        expect(task.paymentVerified).toBe(false);
      }
    });

    it('4. lễ tân chuyển sang thu tiền mặt (Cash) đủ số tiền và xác nhận -> Cash Payment success, Invoice paid, 2 task ready (paymentVerified=true), PDF lưu MinIO, thông báo & AuditLog đầy đủ', async () => {
      const cashPayment = expectSuccess(
        await receptionistHttp().post('/payments/cash', {
          invoiceId,
          amount: invoiceTotal,
        }),
        'create cash payment fallback',
      );
      expect(cashPayment).toMatchObject({
        invoiceId,
        paymentMethod: 'cash',
        status: 'pending',
      });

      const confirmed = expectSuccess(
        await receptionistHttp().post(`/payments/cash/${cashPayment.paymentId}/confirm`, {}),
        'confirm cash payment receipt',
      );
      expect(confirmed).toMatchObject({
        paymentId: cashPayment.paymentId,
        paymentMethod: 'cash',
        status: 'success',
      });

      const invoicePaid = await prisma.invoice.findUniqueOrThrow({ where: { invoiceId } });
      expect(invoicePaid.status).toBe('paid');
      expect(invoicePaid.pdfFileUrl).toContain(`invoices/${invoiceId}.pdf`);

      const readyTasks = await waitFor(async () => {
        const list = await prisma.diagnosticTask.findMany({ where: { orderItem: { orderId } } });
        return list.length === 2 && list.every((t) => t.status === 'ready' && t.paymentVerified === true)
          ? list
          : false;
      }, 'both diagnostic tasks transition to ready after cash fallback');
      expect(readyTasks).toHaveLength(2);

      const notification = await waitFor(
        async () =>
          prisma.notification.findFirst({
            where: {
              recipientPatientId: routed.patientId,
              notificationType: 'payment_success',
              referenceId: invoiceId,
            },
          }),
        'payment_success notification after cash payment',
      );
      expect(notification).toBeTruthy();

      const auditCount = await waitFor(async () => {
        const count = await prisma.auditLog.count({
          where: { resourceType: 'payments' },
        });
        return count >= 2 ? count : false;
      }, 'payment failure and cash resolution logged in audit trail');
      expect(auditCount).toBeGreaterThanOrEqual(2);
    });
  });
});
