import { PrismaClient, Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { PaymentService } from '../../src/modules/payment/payment/payment.service';

/**
 * Kiểm chứng trên Postgres thật: tiền về -> giữ chỗ + confirmed trong cùng transaction, kể cả tranh chấp.
 * CHỈ chạy khi đặt PREPAY_TEST_DATABASE_URL: một Postgres local/branch riêng ĐÃ có schema (prisma db push) — KHÔNG dùng DB demo.
 * Test tự tạo dữ liệu rồi xoá lại các dòng đã tạo.
 */
const url = process.env.PREPAY_TEST_DATABASE_URL;
const maybeDescribe = url ? describe : describe.skip;

maybeDescribe('Tự giữ chỗ khi tiền về (Postgres thật)', () => {
  let prisma: PrismaClient;
  let service: PaymentService;
  let emitted: any[];
  const created: Array<{ model: string; where: Record<string, string> }> = [];
  let n = 0;

  // Dựng 1 dòng, điền MỌI cột vô hướng bằng giá trị mặc định (không có FK nên chỉ cần cột vô hướng).
  // Metadata runtime của Prisma 7 không có cờ isRequired/isId nên không phân biệt được cột bắt buộc.
  const make = async (model: string, over: Record<string, any>) => {
    const meta = Prisma.dmmf.datamodel.models.find((m) => m.name === model)!;
    const data: Record<string, any> = {};
    for (const f of meta.fields) {
      if (f.kind === 'object') continue;
      if (f.kind === 'enum') data[f.name] = Prisma.dmmf.datamodel.enums.find((e) => e.name === f.type)!.values[0].name;
      else if (f.type === 'String') data[f.name] = `t${++n}`.slice(0, 15);
      else if (f.type === 'DateTime') data[f.name] = new Date();
      else if (f.type === 'Boolean') data[f.name] = false;
      else if (f.type === 'Json') data[f.name] = {};
      else data[f.name] = 0;
    }
    const key = meta.fields[0].name; // mọi model ở đây khai báo khoá chính uuid ở field đầu tiên
    data[key] = randomUUID();
    const row = await (prisma as any)[model[0].toLowerCase() + model.slice(1)].create({ data: { ...data, ...over } });
    created.push({ model, where: { [key]: row[key] } });
    return row;
  };

  // 1 lịch online pending + invoice + payment pending + gateway tx, cùng slot.
  const makeBooking = async (slotId: string, i: number) => {
    const appointment = await make('Appointment', { bookingChannel: 'online', status: 'pending', seatCounted: false, slotId });
    const invoice = await make('Invoice', { appointmentId: appointment.appointmentId, status: 'pending', totalAmount: 100 });
    const payment = await make('Payment', { invoiceId: invoice.invoiceId, status: 'pending', paymentMethod: 'bank_transfer', amount: 100 });
    const gt = await make('PaymentGatewayTransaction', { paymentId: payment.paymentId, status: 'initiated' });
    return { appointment, invoice, payment, gt, i };
  };
  const settle = (b: Awaited<ReturnType<typeof makeBooking>>) =>
    (service as any).settleBankTransferPayment({
      paymentId: b.payment.paymentId,
      gatewayTransactionId: b.gt.gatewayTransactionId,
      invoiceId: b.invoice.invoiceId,
      expectedAmount: 100,
      gatewayPayload: {},
      paidAmount: 100,
    });
  const makeSlot = async (capacity: number) => {
    const schedule = await make('DoctorSchedule', { status: 'active' });
    return make('AppointmentSlot', {
      scheduleId: schedule.scheduleId,
      capacity,
      bookedCount: 0,
      status: 'free',
      slotStartTime: new Date('2099-01-01T07:30:00Z'),
      slotEndTime: new Date('2099-01-01T09:30:00Z'),
    });
  };
  const slotOf = (id: string) => prisma.appointmentSlot.findUniqueOrThrow({ where: { slotId: id } });
  const apptOf = (id: string) => prisma.appointment.findUniqueOrThrow({ where: { appointmentId: id } });

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  });

  beforeEach(() => {
    emitted = [];
    const invoiceService: any = { markPaidIfSettled: jest.fn().mockResolvedValue(undefined) };
    const emitter: any = { emit: (...args: any[]) => emitted.push(args) };
    service = new PaymentService(prisma as any, invoiceService, {} as any, { get: () => undefined } as any, {} as any, undefined, emitter);
  });

  afterAll(async () => {
    for (const { model, where } of created.reverse()) {
      await (prisma as any)[model[0].toLowerCase() + model.slice(1)].deleteMany({ where });
    }
    await prisma.$disconnect();
  });

  it('hai người trả tiền cùng lúc cho chỗ cuối: 1 người confirmed, người kia giữ pending; slot full', async () => {
    const slot = await makeSlot(1);
    const [a, b] = await Promise.all([makeBooking(slot.slotId, 1), makeBooking(slot.slotId, 2)]);

    await Promise.all([settle(a), settle(b)]);

    const statuses = [(await apptOf(a.appointment.appointmentId)), (await apptOf(b.appointment.appointmentId))];
    expect(statuses.filter((s) => s.status === 'confirmed' && s.seatCounted)).toHaveLength(1);
    expect(statuses.filter((s) => s.status === 'pending' && !s.seatCounted)).toHaveLength(1);
    expect(await slotOf(slot.slotId)).toMatchObject({ bookedCount: 1, status: 'full' });
    // Payment của cả hai đều đã ghi nhận success (tiền đã về)
    for (const x of [a, b]) {
      expect((await prisma.payment.findUniqueOrThrow({ where: { paymentId: x.payment.paymentId } })).status).toBe('success');
    }
    expect(emitted).toHaveLength(1);
  });

  it('webhook trùng chạy song song cho cùng 1 payment: bookedCount chỉ tăng 1', async () => {
    const slot = await makeSlot(5);
    const a = await makeBooking(slot.slotId, 1);

    await Promise.all([settle(a), settle(a), settle(a)]);

    expect((await slotOf(slot.slotId)).bookedCount).toBe(1);
    expect(await apptOf(a.appointment.appointmentId)).toMatchObject({ status: 'confirmed', seatCounted: true });
  });

  it('link cũ và link mới của cùng 1 lịch cùng báo đã trả: chỉ giữ 1 chỗ', async () => {
    const slot = await makeSlot(5);
    const a = await makeBooking(slot.slotId, 1);
    const payment2 = await make('Payment', { invoiceId: a.invoice.invoiceId, status: 'pending', paymentMethod: 'bank_transfer', amount: 100 });
    const gt2 = await make('PaymentGatewayTransaction', { paymentId: payment2.paymentId, status: 'initiated' });

    await Promise.all([
      settle(a),
      (service as any).settleBankTransferPayment({
        paymentId: payment2.paymentId,
        gatewayTransactionId: gt2.gatewayTransactionId,
        invoiceId: a.invoice.invoiceId,
        expectedAmount: 100,
        gatewayPayload: {},
        paidAmount: 100,
      }),
    ]);

    expect((await slotOf(slot.slotId)).bookedCount).toBe(1);
  });
});
