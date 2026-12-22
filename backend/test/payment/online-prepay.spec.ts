import { BadRequestException } from '@nestjs/common';
import { PaymentService } from '../../src/modules/payment/payment/payment.service';
import { AppointmentService } from '../../src/modules/patient-flow/appointment-registration/appointment/appointment.service';
import { confirmPrepaidAppointment } from '../../src/common/utils/online-prepay.util';
import { crc16Ccitt } from '../../src/common/utils/vietqr.util';
import { signGuestToken, verifyGuestToken } from '../../src/common/utils/guest-token.util';
import { installFakeSlotSeat } from '../common/fake-slot-seat';

const slot = {
  status: 'free',
  capacity: 10,
  bookedCount: 0,
  slotStartTime: new Date('2099-01-01T07:30:00.000Z'),
  slotEndTime: new Date('2099-01-01T09:30:00.000Z'),
  schedule: { status: 'active', doctorId: 'doc-01' },
};

// DB giả: appointment.updateMany làm CAS trên (status, seatCounted) giống Postgres.
function makeDb(seat: { capacity: number; bookedCount: number; status: string }) {
  const appt: any = {
    appointmentId: 'apt-01',
    appointmentCode: 'LH123456',
    bookingChannel: 'online',
    status: 'pending',
    seatCounted: false,
    doctorId: 'doc-01',
    slotId: 'slot-01',
  };
  const prisma: any = {
    invoice: { findUnique: jest.fn().mockResolvedValue({ appointmentId: 'apt-01' }), findFirst: jest.fn() },
    appointment: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (appt.status !== where.status || appt.seatCounted !== where.seatCounted) return { count: 0 };
        Object.assign(appt, data);
        return { count: 1 };
      }),
      findUnique: jest.fn(async () => ({ ...appt, slot })),
      update: jest.fn(async ({ data }: any) => Object.assign(appt, data)),
    },
    payment: { updateMany: jest.fn(), update: jest.fn(), create: jest.fn().mockResolvedValue({ paymentId: 'pay-new' }) },
    paymentGatewayTransaction: { create: jest.fn() },
  };
  const slots = installFakeSlotSeat(prisma, { 'slot-01': { ...seat } });
  return { prisma, appt, slots };
}

describe('Tự giữ chỗ khi tiền về', () => {
  it('còn chỗ -> confirmed + giữ 1 chỗ; webhook trùng không tăng lần hai', async () => {
    const { prisma, appt, slots } = makeDb({ capacity: 10, bookedCount: 0, status: 'free' });

    await expect(confirmPrepaidAppointment(prisma, 'inv-01')).resolves.toMatchObject({ slotFull: false });
    await expect(confirmPrepaidAppointment(prisma, 'inv-01')).resolves.toBeNull();

    expect(appt).toMatchObject({ status: 'confirmed', seatCounted: true });
    expect(slots['slot-01'].bookedCount).toBe(1);
  });

  it('slot đã đầy -> giữ pending, chưa tính chỗ (chờ lễ tân)', async () => {
    const { prisma, appt, slots } = makeDb({ capacity: 10, bookedCount: 10, status: 'full' });

    await expect(confirmPrepaidAppointment(prisma, 'inv-01')).resolves.toBeNull();

    expect(appt).toMatchObject({ status: 'pending', seatCounted: false });
    expect(slots['slot-01'].bookedCount).toBe(10);
  });
});

describe('QR cho lịch online', () => {
  const env: Record<string, string> = {
    VIETQR_BANK_BIN: '970422',
    VIETQR_ACCOUNT_NUMBER: '0123456789',
    VIETQR_ACCOUNT_NAME: 'PHONG KHAM',
  };
  let db: ReturnType<typeof makeDb>;
  let gateway: any;
  let service: PaymentService;

  beforeEach(() => {
    db = makeDb({ capacity: 10, bookedCount: 0, status: 'free' });
    db.prisma.$queryRaw = jest.fn().mockResolvedValue([{ order_code: 222 }]);
    db.prisma.invoice.findFirst.mockResolvedValue({
      invoiceId: 'inv-01',
      invoiceCode: 'HD001',
      totalAmount: 250000,
      payments: [
        {
          paymentId: 'pay-old',
          invoiceId: 'inv-01',
          amount: 250000,
          paymentMethod: 'bank_transfer',
          status: 'pending',
          gatewayTransaction: { gatewayTransactionId: 'gt-old', requestPayload: { orderCode: 111 } },
        },
      ],
    });
    gateway = {
      cancelPaymentLink: jest.fn().mockResolvedValue(true),
      createPaymentLink: jest.fn().mockResolvedValue({ checkoutUrl: 'https://pay', paymentLinkId: 'pl-1' }),
      getPaymentLinkInformation: jest.fn(),
    };
    service = new PaymentService(db.prisma, {} as any, {} as any, { get: (k: string) => env[k] } as any, gateway);
  });

  it('tạo lại QR: huỷ link cũ, đánh Payment cũ failed, link mới có expiredAt 10 phút', async () => {
    const before = Math.floor(Date.now() / 1000);

    const qr = await service.createOnlinePrepayQr('apt-01');

    expect(gateway.cancelPaymentLink).toHaveBeenCalledWith(111, expect.any(String));
    expect(db.prisma.payment.updateMany).toHaveBeenCalledWith({
      where: { paymentId: 'pay-old', status: 'pending' },
      data: { status: 'failed' },
    });
    const { expiredAt } = gateway.createPaymentLink.mock.calls[0][0];
    expect(expiredAt - before).toBeGreaterThanOrEqual(600);
    expect(expiredAt - before).toBeLessThanOrEqual(601);
    expect(qr).toMatchObject({ type: 'payos', amount: 250000, checkoutUrl: 'https://pay' });
  });

  it('PayOS lỗi/timeout -> QR tĩnh, nội dung là mã lịch hẹn, không ném 500', async () => {
    gateway.createPaymentLink.mockRejectedValue(new Error('timeout'));

    const qr: any = await service.createOnlinePrepayQr('apt-01');

    expect(qr).toMatchObject({ type: 'static', description: 'LH123456', amount: 250000 });
    expect(qr.qrImage.startsWith('data:image/png;base64,')).toBe(true);
    expect(qr.qrData).toContain('LH123456');
  });

  it('slot đã đầy -> không tạo lại QR', async () => {
    db.prisma.appointment.findUnique.mockResolvedValue({ ...db.appt, slot: { ...slot, status: 'full', bookedCount: 10 } });

    await expect(service.createOnlinePrepayQr('apt-01')).rejects.toThrow(BadRequestException);
    expect(gateway.createPaymentLink).not.toHaveBeenCalled();
  });

  it('hoá đơn đã quá 30 phút -> không cho tạo lại QR', async () => {
    db.prisma.invoice.findFirst.mockResolvedValue({
      invoiceId: 'inv-01',
      invoiceCode: 'HD001',
      totalAmount: 250000,
      createdAt: new Date(Date.now() - 31 * 60 * 1000),
      payments: [],
    });

    await expect(service.createOnlinePrepayQr('apt-01')).rejects.toThrow(BadRequestException);
    expect(gateway.createPaymentLink).not.toHaveBeenCalled();
  });

  it('hoá đơn còn 5 phút -> QR mới bị giới hạn theo thời hạn 30 phút của hoá đơn', async () => {
    const createdAt = new Date(Date.now() - 25 * 60 * 1000);
    const expectedMaxExpire = Math.floor((createdAt.getTime() + 30 * 60 * 1000) / 1000);
    db.prisma.invoice.findFirst.mockResolvedValue({
      invoiceId: 'inv-01',
      invoiceCode: 'HD001',
      totalAmount: 250000,
      createdAt,
      payments: [],
    });

    await service.createOnlinePrepayQr('apt-01');

    const { expiredAt } = gateway.createPaymentLink.mock.calls[0][0];
    expect(expiredAt).toBeLessThanOrEqual(expectedMaxExpire);
  });
});

describe('VietQR CRC và token guest', () => {
  it('CRC16-CCITT đúng vector chuẩn', () => {
    expect(crc16Ccitt('123456789')).toBe('29B1');
  });

  it('token hết hạn hoặc sai secret -> null', () => {
    const token = signGuestToken('apt-01', new Date(1000), 's');
    expect(verifyGuestToken(token, new Date(1000), 's')).toBe('apt-01');
    expect(verifyGuestToken(token, new Date(1001), 's')).toBeNull();
    expect(verifyGuestToken(token, new Date(0), 'khac')).toBeNull();
  });
});

describe('Polling trạng thái thanh toán cho Guest (syncAppointmentPaymentStatus)', () => {
  it('khi PayOS trả PAID -> gọi getById chốt thanh toán, confirm appointment và trả paid=true, confirmed=true', async () => {
    const appt = { appointmentId: 'apt-01', appointmentCode: 'LH123456', status: 'pending', seatCounted: false };
    const inv = {
      invoiceId: 'inv-01',
      invoiceCode: 'HD001',
      status: 'pending',
      payments: [{ paymentId: 'pay-01', paymentMethod: 'bank_transfer', status: 'pending', paidAt: null }],
    };
    const prisma: any = {
      appointment: { findUnique: jest.fn(async () => ({ ...appt })) },
      invoice: { findFirst: jest.fn(async () => ({ ...inv, payments: inv.payments.map((p) => ({ ...p })) })) },
    };
    const service = new PaymentService(prisma, {} as any, {} as any, { get: () => undefined } as any, {} as any);
    const getByIdSpy = jest.spyOn(service, 'getById').mockImplementation(async () => {
      appt.status = 'confirmed';
      appt.seatCounted = true;
      inv.status = 'paid';
      inv.payments[0] = { ...inv.payments[0], status: 'success', paidAt: new Date('2026-12-17T04:00:00Z') as any };
      return inv.payments[0] as any;
    });

    const status = await service.syncAppointmentPaymentStatus('apt-01');

    expect(getByIdSpy).toHaveBeenCalledWith('pay-01');
    expect(status).toMatchObject({
      appointmentId: 'apt-01',
      appointmentStatus: 'confirmed',
      seatCounted: true,
      invoiceStatus: 'paid',
      paymentStatus: 'success',
      paid: true,
      confirmed: true,
    });
  });

  it('khi chưa thanh toán -> trả paid=false, confirmed=false', async () => {
    const prisma: any = {
      appointment: {
        findUnique: jest.fn().mockResolvedValue({
          appointmentId: 'apt-01',
          appointmentCode: 'LH123456',
          status: 'pending',
          seatCounted: false,
        }),
      },
      invoice: {
        findFirst: jest.fn().mockResolvedValue({
          invoiceId: 'inv-01',
          invoiceCode: 'HD001',
          status: 'pending',
          payments: [{ paymentId: 'pay-01', paymentMethod: 'bank_transfer', status: 'pending', paidAt: null }],
        }),
      },
    };
    const service = new PaymentService(prisma, {} as any, {} as any, { get: () => undefined } as any, {} as any);
    jest.spyOn(service, 'getById').mockResolvedValue({ paymentId: 'pay-01', status: 'pending' } as any);

    const status = await service.syncAppointmentPaymentStatus('apt-01');

    expect(status).toMatchObject({
      appointmentStatus: 'pending',
      invoiceStatus: 'pending',
      paymentStatus: 'pending',
      paid: false,
      confirmed: false,
    });
  });
});

describe('Huỷ lịch hẹn (AppointmentService.cancel) -> huỷ payment & invoice pending', () => {
  it('huỷ link PayOS best-effort, đặt Payment pending -> failed, PaymentGatewayTransaction -> failed và Invoice pending -> cancelled', async () => {
    const appt = {
      appointmentId: 'apt-01',
      status: 'pending',
      slotId: 'slot-01',
      seatCounted: false,
      bookedByUserId: 'user-01',
    };
    const prisma: any = {
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      appointment: {
        findUnique: jest.fn().mockResolvedValue(appt),
        update: jest.fn().mockResolvedValue({ ...appt, status: 'cancelled' }),
      },
      payment: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      paymentGatewayTransaction: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      invoice: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const paymentService: any = {
      cancelPendingLinksForAppointment: jest.fn().mockResolvedValue(undefined),
    };
    const service = new AppointmentService(
      prisma,
      {} as any,
      paymentService,
      { get: () => 'secret' } as any,
    );

    const res = await service.cancel(
      'apt-01',
      { cancelReason: 'Bệnh nhân bận' } as any,
      { userId: 'user-01', permissions: [] } as any,
    );

    expect(res.status).toBe('cancelled');
    expect(paymentService.cancelPendingLinksForAppointment).toHaveBeenCalledWith('apt-01');
    expect(prisma.payment.updateMany).toHaveBeenCalledWith({
      where: { invoice: { appointmentId: 'apt-01' }, status: 'pending' },
      data: { status: 'failed' },
    });
    expect(prisma.paymentGatewayTransaction.updateMany).toHaveBeenCalledWith({
      where: {
        payment: { invoice: { appointmentId: 'apt-01' } },
        status: { in: ['initiated', 'pending'] },
      },
      data: { status: 'failed', completedAt: expect.any(Date) },
    });
    expect(prisma.invoice.updateMany).toHaveBeenCalledWith({
      where: {
        appointmentId: 'apt-01',
        status: 'pending',
        payments: { none: { status: 'success' } },
      },
      data: { status: 'cancelled' },
    });
  });
});
