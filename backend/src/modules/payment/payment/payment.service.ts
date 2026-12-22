import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomInt } from 'crypto';
import * as QRCode from 'qrcode';
import { Prisma } from '@prisma/client';
import { AppointmentStatus } from '../../../common/utils/appointment-status.util';
import { PatientStatus } from '../../../common/constants/patient-status.constants';
import {
  assertNotAwaitingPrepay,
  assertSlotOpenForOnline,
  confirmPrepaidAppointment,
  isAwaitingPrepay,
} from '../../../common/utils/online-prepay.util';
import { buildVietQrString } from '../../../common/utils/vietqr.util';
import {
  PREPAID_APPOINTMENT_CONFIRMED_EVENT,
  PrepaidAppointmentConfirmedEvent,
} from './events/prepaid-appointment-confirmed.event';
import { PrismaService } from '../../../../prisma/prisma.service';
import { RequestUser } from '../../identity-access/auth/strategies/jwt.strategy';
import { Action, Resource, Scope } from '../../../common/constants/permissions.dictionary';
import { hasPermissionScope } from '../../../common/utils/permission.util';
import { InvoiceService } from '../invoice/invoice.service';
import { NotificationDispatcherService } from '../notification/notification-dispatcher.service';
import { ActorRoleService } from '../../identity-access/user/actor-role.service';
import { ACTOR_ROLE, roleCodesOfActorRole } from '../../../common/constants/actor-role.constant';
import { CreateCashPaymentDto } from './dtos/create-cash-payment.dto';
import { ConfirmCashPaymentDto } from './dtos/confirm-cash-payment.dto';
import { CreateBankTransferPaymentDto } from './dtos/create-bank-transfer-payment.dto';
import { CreateGuestBankTransferPaymentDto } from './dtos/create-guest-bank-transfer-payment.dto';
import { PayOsWebhookDto } from './dtos/payos-webhook.dto';
import { PAYMENT_GATEWAY_PORT, PaymentGatewayPort } from './ports/payment-gateway.port';

// Link PayOS hết hạn sau 10 phút; Invoice & Appointment online chưa thanh toán tồn tại tối đa 30 phút.
export const PREPAY_LINK_TTL_SECONDS = 10 * 60;
export const ONLINE_INVOICE_TTL_MS = 30 * 60 * 1000;

/** Phản hồi QR cho lịch online: link PayOS, hoặc QR tĩnh khi PayOS lỗi. */
export type PrepayQr =
  | {
      type: 'payos';
      paymentId: string;
      amount: number;
      expiresAt: string;
      checkoutUrl: string;
      qrCode?: string;
      accountNumber?: string;
      accountName?: string;
      bin?: string;
      description: string;
    }
  | {
      type: 'static';
      checkoutUrl?: undefined;
      amount: number;
      bin: string;
      accountNumber: string;
      accountName: string;
      description: string;
      qrData: string;
      qrImage: string; // data URL base64
    };

/**
 * Phase 3: 'cash'. Phase 7 nối thêm 'bank_transfer' (PayOS) ở cuối file — §3.2b, §3.3, §4.
 * Không sửa lại các method 'cash' đã có ở Phase 3.
 */
@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly invoiceService: InvoiceService,
    private readonly actorRoleService: ActorRoleService,
    private readonly configService: ConfigService,
    @Inject(PAYMENT_GATEWAY_PORT)
    private readonly paymentGateway: PaymentGatewayPort,
    @Optional()
    private readonly notificationDispatcher?: NotificationDispatcherService,
    @Optional()
    private readonly eventEmitter?: EventEmitter2,
  ) {}

  /** POST /payments/cash — §3.2a. */
  async createCashPayment(dto: CreateCashPaymentDto) {
    const invoice = await this.invoiceService.findById(dto.invoiceId);

    if (invoice.status !== 'pending') {
      throw new BadRequestException(
        `Chỉ có thể thanh toán hoá đơn đang ở trạng thái 'pending', hoá đơn này đang '${invoice.status}'.`,
      );
    }

    await assertNotAwaitingPrepay(this.prisma, invoice.appointmentId);

    const totalPaid = invoice.payments
      .filter((p) => p.status === 'success')
      .reduce((sum, p) => sum + Number(p.amount), 0);
    const remaining = Number(invoice.totalAmount) - totalPaid;

    if (dto.amount !== remaining) {
      throw new BadRequestException(
        `Số tiền không khớp: hoá đơn còn phải thu ${remaining}, nhận được ${dto.amount}.`,
      );
    }

    return this.prisma.payment.create({
      data: {
        invoiceId: dto.invoiceId,
        paymentMethod: 'cash',
        amount: dto.amount,
        status: 'pending',
      },
    });
  }

  /**
   * POST /payments/cash/:id/confirm — §3.2a.
   * actor lấy từ @CurrentUser() (RECEPTIONIST) ở controller, truyền receivedByUserId vào đây.
   * Phase 3: bỏ qua §3.4 bước 2-4 (LabTask/PDF/notification) — markPaidIfSettled hiện chỉ set
   * Invoice.status='paid'. Các phase sau nối thêm vào chính markPaidIfSettled, không sửa ở đây.
   */
  async confirmCashPayment(paymentId: string, _dto: ConfirmCashPaymentDto, receivedByUserId: string) {
    const payment = await this.prisma.payment.findUnique({ where: { paymentId } });
    if (!payment) {
      throw new NotFoundException(`Không tìm thấy giao dịch thanh toán ${paymentId}`);
    }
    if (payment.paymentMethod !== 'cash') {
      throw new ForbiddenException('Chỉ xác nhận được giao dịch thanh toán tiền mặt qua endpoint này.');
    }
    if (payment.status !== 'pending') {
      throw new BadRequestException(
        `Giao dịch đang ở trạng thái '${payment.status}', chỉ có thể xác nhận khi đang 'pending'.`,
      );
    }

    const invoice = await this.prisma.invoice.findUnique({
      where: { invoiceId: payment.invoiceId },
      select: { appointmentId: true },
    });
    await assertNotAwaitingPrepay(this.prisma, invoice?.appointmentId);

    await this.prisma.payment.update({
      where: { paymentId },
      data: { status: 'success', paidAt: new Date(), receivedByUserId },
    });

    await this.invoiceService.markPaidIfSettled(payment.invoiceId);

    return this.getById(paymentId);
  }

  /**
   * POST /payments/bank-transfer — §3.2b. Actor RECEPTIONIST hoặc PATIENT (§2.3).
   * Route gắn permission scope OWN ở controller (Scope.OWN có rank thấp nhất — xem
   * permission.util.ts SCOPE_RANK) nên user có scope ALL (RECEPTIONIST) hay OWN (PATIENT) đều
   * qua được PermissionsGuard; ở đây chỉ cần validate thêm cho case scope OWN: PATIENT chỉ được
   * thanh toán đúng hoá đơn của chính mình (tra qua Patient.userId), giống pattern đã dùng ở
   * PatientService.getFullProfile(). Cần gán thêm permission 'payment:create:own' cho role
   * PATIENT qua RolePermissionController (giống cách §5 đã gán 'payment:create:all' cho
   * RECEPTIONIST/ADMIN) — không cần Resource mới.
   *
   * KHÔNG nhận `amount` từ FE — server tự tính số tiền còn thiếu, tránh lệch với PayOS.
   */
  async createBankTransferPayment(dto: CreateBankTransferPaymentDto, currentUser: RequestUser) {
    const invoice = await this.invoiceService.findById(dto.invoiceId);

    const hasFullScope = hasPermissionScope(currentUser.permissions, Resource.PAYMENT, Action.CREATE, Scope.ALL);
    const actorRole = await this.actorRoleService.getActorRole(currentUser.userId);
    const canPayForAnyPatient =
      hasFullScope || actorRole === ACTOR_ROLE.RECEPTIONIST || actorRole === ACTOR_ROLE.ADMIN;

    if (!canPayForAnyPatient) {
      // Chỉ có scope 'own' (PATIENT) -> phải là chủ hoá đơn.
      const ownPatient = await this.prisma.patient.findUnique({ where: { userId: currentUser.userId } });
      if (!ownPatient || ownPatient.patientId !== invoice.patientId) {
        throw new ForbiddenException('Chỉ được thanh toán hoá đơn của chính mình.');
      }
    }

    return this.createPayOsBankTransferForInvoice(invoice);
  }

  /**
   * POST /payments/bank-transfer/guest — Khách vãng lai (không có JWT) tạo link/QR thanh toán PayOS
   * cho hoá đơn đặt lịch online vừa tạo sau khi xác thực OTP. Xác thực bằng cặp (invoiceId + appointmentCode).
   */
  async createGuestBankTransferPayment(dto: CreateGuestBankTransferPaymentDto) {
    const invoice = await this.invoiceService.findById(dto.invoiceId);
    if (!invoice.appointmentId) {
      throw new ForbiddenException('Hoá đơn này không gắn với lịch hẹn đặt online của khách vãng lai.');
    }

    const appointment = await this.prisma.appointment.findUnique({
      where: { appointmentId: invoice.appointmentId },
      select: { appointmentCode: true, bookingChannel: true, bookedByUserId: true },
    });

    if (
      !appointment ||
      appointment.bookingChannel !== 'online' ||
      appointment.bookedByUserId !== null ||
      appointment.appointmentCode !== dto.appointmentCode.trim()
    ) {
      throw new ForbiddenException('Mã lịch hẹn không khớp hoặc không phải lịch đặt online của khách vãng lai.');
    }

    return this.createPayOsBankTransferForInvoice(invoice);
  }

  /**
   * GET /payments/bank-transfer/guest/:id?appointmentCode=... — Khách vãng lai kiểm tra trạng thái thanh toán.
   */
  async getGuestPaymentById(paymentId: string, appointmentCode: string) {
    if (!appointmentCode?.trim()) {
      throw new BadRequestException('Cần cung cấp appointmentCode để tra cứu giao dịch thanh toán.');
    }

    const payment = await this.prisma.payment.findUnique({
      where: { paymentId },
      include: {
        invoice: {
          include: {
            appointment: {
              select: { appointmentCode: true, bookingChannel: true, bookedByUserId: true },
            },
          },
        },
      },
    });

    if (!payment) {
      throw new NotFoundException(`Không tìm thấy giao dịch thanh toán ${paymentId}`);
    }

    const appointment = payment.invoice.appointment;
    if (
      !appointment ||
      appointment.bookingChannel !== 'online' ||
      appointment.bookedByUserId !== null ||
      appointment.appointmentCode !== appointmentCode.trim()
    ) {
      throw new ForbiddenException('Mã lịch hẹn không khớp với giao dịch thanh toán này.');
    }

    return this.getById(paymentId);
  }

  private async createPayOsBankTransferForInvoice(invoice: Awaited<ReturnType<InvoiceService['findById']>>) {
    if (invoice.status !== 'pending') {
      throw new BadRequestException(
        `Chỉ có thể thanh toán hoá đơn đang ở trạng thái 'pending', hoá đơn này đang '${invoice.status}'.`,
      );
    }

    const totalPaid = invoice.payments
      .filter((p) => p.status === 'success')
      .reduce((sum, p) => sum + Number(p.amount), 0);
    const remaining = Number(invoice.totalAmount) - totalPaid;

    if (remaining <= 0) {
      throw new BadRequestException('Hoá đơn đã được thanh toán đủ.');
    }

    // Lịch online trả trước: đi chung luồng QR của đặt lịch (hạn 10 phút, huỷ link cũ, kiểm tra slot).
    if (invoice.appointmentId) {
      const appointment = await this.prisma.appointment.findUnique({
        where: { appointmentId: invoice.appointmentId },
        select: { bookingChannel: true, status: true, seatCounted: true },
      });
      if (isAwaitingPrepay(appointment)) {
        return this.createOnlinePrepayQr(invoice.appointmentId);
      }
    }

    const expiredAt = Math.floor(Date.now() / 1000) + PREPAY_LINK_TTL_SECONDS;
    const link = await this.issuePayOsLink(invoice, remaining, expiredAt);
    if ('error' in link) throw link.error;
    return link;
  }

  /**
   * Đặt lịch online: lập invoice phí khám rồi tạo QR. Lập invoice lỗi thì huỷ luôn lịch vừa tạo
   * (chưa giữ chỗ nên không phải trả chỗ). Tạo QR lỗi thì vẫn giữ lịch, bệnh nhân bấm tạo lại.
   */
  async startOnlinePrepay(appointmentId: string) {
    let invoice: Awaited<ReturnType<InvoiceService['generate']>>;
    try {
      invoice = await this.invoiceService.generate({ appointmentId });
    } catch (err) {
      await this.prisma.appointment.update({
        where: { appointmentId },
        data: {
          status: AppointmentStatus.CANCELLED,
          cancelledAt: new Date(),
          cancelReason: 'invoice_generation_failed',
        },
      });
      throw err;
    }

    let payment: PrepayQr | null = null;
    try {
      payment = await this.createOnlinePrepayQr(appointmentId);
    } catch (err) {
      this.logger.error(`Không tạo được QR cho lịch ${appointmentId}: ${(err as Error).message}`);
    }

    return {
      invoice: {
        invoiceId: invoice.invoiceId,
        invoiceCode: invoice.invoiceCode,
        totalAmount: Number(invoice.totalAmount),
      },
      payment,
    };
  }

  /** Tạo / tạo lại QR cho lịch online chưa trả. Người gọi tự kiểm tra quyền (token guest hoặc chủ hoá đơn). */
  async createOnlinePrepayQr(appointmentId: string): Promise<PrepayQr> {
    const appointment = await this.prisma.appointment.findUnique({
      where: { appointmentId },
      include: { slot: { include: { schedule: true } } },
    });
    if (!appointment || appointment.status !== AppointmentStatus.PENDING || !isAwaitingPrepay(appointment)) {
      throw new BadRequestException('Lịch hẹn không còn ở trạng thái chờ thanh toán');
    }
    assertSlotOpenForOnline(appointment.slot, appointment.doctorId);

    const invoice = await this.prisma.invoice.findFirst({
      where: { appointmentId, status: 'pending' },
      include: { payments: { include: { gatewayTransaction: true } } },
    });
    if (!invoice) {
      throw new NotFoundException('Không tìm thấy hoá đơn chờ thanh toán của lịch hẹn');
    }
    if (invoice.payments.some((p) => p.status === 'success')) {
      throw new BadRequestException('Đã nhận được tiền cho lịch này, vui lòng chờ lễ tân xử lý');
    }

    // Invoice online chỉ tồn tại trong 30 phút kể từ lúc tạo.
    const nowMs = Date.now();
    let invoiceExpireSec: number | null = null;
    if (invoice.createdAt) {
      const invoiceExpireMs = new Date(invoice.createdAt).getTime() + ONLINE_INVOICE_TTL_MS;
      if (nowMs >= invoiceExpireMs) {
        throw new BadRequestException('Hoá đơn thanh toán đã quá hạn 30 phút, vui lòng đặt lại lịch mới');
      }
      invoiceExpireSec = Math.floor(invoiceExpireMs / 1000);
    }

    // Huỷ link cũ trước khi tạo mới để bệnh nhân không trả 2 lần.
    for (const old of invoice.payments) {
      if (old.paymentMethod === 'bank_transfer' && old.status === 'pending') {
        await this.retirePendingPayment(old);
      }
    }

    const amount = Number(invoice.totalAmount);
    const defaultExpireSec = Math.floor(nowMs / 1000) + PREPAY_LINK_TTL_SECONDS; // giờ thật (PayOS), không phải giờ "UTC giả"
    const expiredAt =
      invoiceExpireSec !== null ? Math.min(defaultExpireSec, invoiceExpireSec) : defaultExpireSec;
    const link = await this.issuePayOsLink(invoice, amount, expiredAt);
    if (!('error' in link)) {
      return { type: 'payos', amount, expiresAt: new Date(expiredAt * 1000).toISOString(), ...link };
    }
    return this.buildStaticQr(amount, appointment.appointmentCode);
  }

  /** Slot vừa đầy: huỷ (best-effort) các link QR còn lại của slot. */
  async cancelPendingLinksForSlot(slotId: string): Promise<void> {
    const payments = await this.prisma.payment.findMany({
      where: {
        paymentMethod: 'bank_transfer',
        status: 'pending',
        invoice: {
          appointment: { slotId, bookingChannel: 'online', status: AppointmentStatus.PENDING, seatCounted: false },
        },
      },
      include: { gatewayTransaction: true },
    });
    for (const payment of payments ?? []) {
      await this.retirePendingPayment(payment).catch((err) =>
        this.logger.warn(`Không huỷ được link của Payment ${payment.paymentId}: ${(err as Error).message}`),
      );
    }
  }

  /**
   * Huỷ (best-effort) các link PayOS còn pending của 1 appointment và đánh Payment pending -> 'failed'.
   * Dùng khi cron huỷ lịch online chưa trả tiền (phase 6). Nếu PayOS báo đã PAID thì ghi nhận thay vì huỷ.
   */
  async cancelPendingLinksForAppointment(appointmentId: string): Promise<void> {
    const payments = await this.prisma.payment.findMany({
      where: {
        status: 'pending',
        invoice: { appointmentId },
      },
      include: { gatewayTransaction: true },
    });
    for (const payment of payments ?? []) {
      await this.retirePendingPayment(payment).catch((err) =>
        this.logger.warn(`Không huỷ được link của Payment ${payment.paymentId}: ${(err as Error).message}`),
      );
    }
  }

  // Huỷ link PayOS và đánh Payment 'failed'. Nếu PayOS báo link đã PAID thì ghi nhận tiền thay vì huỷ.
  private async retirePendingPayment(payment: {
    paymentId: string;
    invoiceId: string;
    amount: unknown;
    gatewayTransaction: { gatewayTransactionId: string; requestPayload: unknown } | null;
  }): Promise<void> {
    const orderCode = (payment.gatewayTransaction?.requestPayload as any)?.orderCode;
    if (orderCode) {
      const cancelled = await this.paymentGateway.cancelPaymentLink?.(orderCode, 'Huỷ link cũ');
      if (!cancelled) {
        const info = await this.paymentGateway.getPaymentLinkInformation(orderCode);
        if (info?.status === 'PAID') {
          await this.settleBankTransferPayment({
            paymentId: payment.paymentId,
            gatewayTransactionId: payment.gatewayTransaction!.gatewayTransactionId,
            invoiceId: payment.invoiceId,
            expectedAmount: Number(payment.amount),
            gatewayPayload: info,
            paidAmount: Number(info.amountPaid ?? info.amount),
          });
          throw new BadRequestException('Giao dịch trước đã được thanh toán, không tạo QR mới');
        }
      }
    }
    await this.prisma.payment.updateMany({
      where: { paymentId: payment.paymentId, status: 'pending' },
      data: { status: 'failed' },
    });
  }

  private async buildStaticQr(amount: number, content: string): Promise<PrepayQr> {
    const bin = this.configService.get<string>('VIETQR_BANK_BIN');
    const accountNumber = this.configService.get<string>('VIETQR_ACCOUNT_NUMBER');
    const accountName = this.configService.get<string>('VIETQR_ACCOUNT_NAME');
    if (!bin || !accountNumber || !accountName) {
      throw new ServiceUnavailableException('Cổng thanh toán đang lỗi, vui lòng thử lại sau');
    }
    const qrData = buildVietQrString({ bankBin: bin, accountNumber, amount, content });
    return {
      type: 'static',
      amount,
      bin,
      accountNumber,
      accountName,
      description: content,
      qrData,
      qrImage: await QRCode.toDataURL(qrData),
    };
  }

  // Tạo Payment pending + link PayOS. Gọi PayOS lỗi -> Payment 'failed' và trả { error } cho caller quyết định.
  private async issuePayOsLink(
    invoice: { invoiceId: string; invoiceCode: string },
    remaining: number,
    expiredAt?: number,
  ) {
    const payment = await this.prisma.payment.create({
      data: {
        invoiceId: invoice.invoiceId,
        paymentMethod: 'bank_transfer',
        amount: remaining,
        status: 'pending',
      },
    });

    // §3.2b bước 3 — PayOS yêu cầu orderCode là số nguyên dương (<= Number.MAX_SAFE_INTEGER).
    // Sinh mã 15 chữ số (timestamp millis + 2 số ngẫu nhiên) và kiểm tra không trùng trong DB.
    const orderCode = await this.generateUniqueOrderCode();
    // PayOS giới hạn description ngắn (~25 ký tự) -> cắt gọn, chỉ giữ mã hoá đơn.
    const description = `Thanh toan HD ${invoice.invoiceCode}`.slice(0, 25);
    const cancelUrl = this.configService.get<string>('PAYOS_CANCEL_URL') ?? '';
    const returnUrl = this.configService.get<string>('PAYOS_RETURN_URL') ?? '';

    let checkoutUrl: string;
    let paymentLinkId: string;
    let qrCode: string | undefined;
    let accountNumber: string | undefined;
    let accountName: string | undefined;
    let bin: string | undefined;
    let transferDescription: string = description;
    try {
      const link = await this.paymentGateway.createPaymentLink({
        orderCode,
        amount: remaining,
        description,
        cancelUrl,
        returnUrl,
        ...(expiredAt ? { expiredAt } : {}),
      });
      checkoutUrl = link.checkoutUrl;
      paymentLinkId = link.paymentLinkId;
      qrCode = link.qrCode;
      accountNumber = link.accountNumber;
      accountName = link.accountName;
      bin = link.bin;
      if (link.description) {
        transferDescription = link.description;
      }
    } catch (err) {
      // Tạo link PayOS thất bại -> đánh dấu luôn Payment 'pending' vừa tạo thành 'failed' để
      // không để lại rác, cho phép người dùng bấm thử lại (tạo Payment mới).
      await this.prisma.payment.update({ where: { paymentId: payment.paymentId }, data: { status: 'failed' } });
      return { error: err };
    }

    // §3.2b bước 6. initiatedAt bắt buộc theo schema (PaymentGatewayTransaction.initiatedAt: DateTime, không có default).
    await this.prisma.paymentGatewayTransaction.create({
      data: {
        paymentId: payment.paymentId,
        provider: 'payos',
        providerTransactionRef: paymentLinkId,
        qrCodeData: qrCode ? qrCode.slice(0, 255) : checkoutUrl.slice(0, 255),
        requestPayload: { orderCode, amount: remaining, description: transferDescription, cancelUrl, returnUrl },
        responsePayload: {
          bin,
          accountNumber,
          accountName,
          qrCode,
          description: transferDescription,
        },
        status: 'initiated',
        initiatedAt: new Date(),
      },
    });

    return {
      paymentId: payment.paymentId,
      checkoutUrl,
      qrCode,
      accountNumber,
      accountName,
      bin,
      description: transferDescription,
    };
  }

  /**
   * POST /payments/bank-transfer/webhook — §3.3. KHÔNG guard (route nằm ở PaymentWebhookController
   * riêng, xem payment-webhook.controller.ts) — bảo vệ bằng xác thực signature ở đây.
   * Dùng chung §3.4 markPaidIfSettled với cash-confirm, không viết lại logic side-effects.
   *
   * Xử lý an toàn trước webhook trùng (duplicate), đến trễ (delayed), đảo thứ tự (out-of-order),
   * và lệch số tiền (amount mismatch):
   * - Ưu tiên tra cứu theo khóa unique (provider, paymentLinkId); fallback orderCode có check trùng.
   * - Không bao giờ hạ trạng thái Payment từ 'success'/'refunded' xuống 'failed'.
   * - Đối chiếu số tiền webhook với Payment.amount trước khi xác nhận thanh toán.
   * - Không tự mở khóa hoá đơn đã bị 'cancelled'/'refunded' khi callback thành công đến trễ.
   * - Cập nhật PaymentGatewayTransaction + Payment trong cùng 1 transaction theo khóa chính.
   */
  async handlePayOsWebhook(dto: PayOsWebhookDto) {
    // 2. Xác thực signature -> sai hoặc thiếu cấu hình thì 401, KHÔNG xử lý tiếp.
    const isValidSignature = this.paymentGateway.verifyWebhookSignature(dto.data, dto.signature);
    if (!isValidSignature) {
      throw new UnauthorizedException('Chữ ký PayOS không hợp lệ.');
    }

    const orderCode = dto.data?.orderCode;
    const paymentLinkId =
      typeof dto.data?.paymentLinkId === 'string' && dto.data.paymentLinkId.trim() !== ''
        ? dto.data.paymentLinkId.trim()
        : undefined;

    // 3. Tìm PaymentGatewayTransaction: ưu tiên khóa unique (provider, providerTransactionRef).
    const transaction = await this.findPayOsTransactionForWebhook(paymentLinkId, orderCode);
    if (!transaction) {
      return { received: true };
    }

    const payment =
      transaction.payment ??
      (await this.prisma.payment.findUnique({
        where: { paymentId: transaction.paymentId },
        include: { invoice: true },
      }));

    if (!payment) {
      this.logger.warn(
        `Webhook PayOS: không tìm thấy Payment ${transaction.paymentId} cho orderCode=${orderCode}.`,
      );
      return { received: true };
    }

    // Idempotency guard: giao dịch đã ở trạng thái kết thúc thành công/hoàn tiền -> không ghi đè ngược.
    if (payment.status === 'success' || payment.status === 'refunded') {
      this.logger.log(
        `Webhook PayOS: bỏ qua callback lặp/đến trễ cho Payment ${payment.paymentId} (đang '${payment.status}', orderCode=${orderCode}).`,
      );
      if (payment.status === 'success' && payment.invoice?.status === 'pending') {
        await this.invoiceService.markPaidIfSettled(payment.invoiceId);
      }
      return { received: true };
    }

    const isSuccess = dto.success === true && dto.code === '00';

    if (isSuccess) {
      // Kiểm tra khớp số tiền giữa webhook PayOS và Payment.amount
      const webhookAmount = dto.data?.amount;
      if (webhookAmount !== undefined && Number(webhookAmount) !== Number(payment.amount)) {
        this.logger.error(
          `Webhook PayOS LỆCH SỐ TIỀN cho Payment ${payment.paymentId} (orderCode=${orderCode}): ` +
            `kỳ vọng ${Number(payment.amount)}, nhận được ${Number(webhookAmount)}. Giữ nguyên trạng thái để đối soát.`,
        );
        await this.prisma.paymentGatewayTransaction.update({
          where: { gatewayTransactionId: transaction.gatewayTransactionId },
          data: {
            responsePayload: {
              ...(dto.data ?? {}),
              _mismatchReason: 'amount_mismatch',
              _expectedAmount: Number(payment.amount),
            },
          },
        });
        return { received: true };
      }

      // Chặn callback thành công đến trễ làm lệch hoá đơn đã huỷ/hoàn tiền
      if (payment.invoice && (payment.invoice.status === 'cancelled' || payment.invoice.status === 'refunded')) {
        this.logger.error(
          `Webhook PayOS thành công đến trễ cho hoá đơn ${payment.invoiceId} đang '${payment.invoice.status}' ` +
            `(Payment ${payment.paymentId}, orderCode=${orderCode}) — cần đối soát/hoàn tiền thủ công.`,
        );
        await this.prisma.paymentGatewayTransaction.update({
          where: { gatewayTransactionId: transaction.gatewayTransactionId },
          data: {
            responsePayload: {
              ...(dto.data ?? {}),
              _lateCallbackForInvoiceStatus: payment.invoice.status,
            },
            completedAt: new Date(),
            status: 'success',
          },
        });
        await this.notifyStaffLatePaymentOnClosedInvoice({
          invoiceId: payment.invoiceId,
          paymentId: payment.paymentId,
          invoiceStatus: payment.invoice.status,
          orderCode,
          amount: webhookAmount !== undefined ? Number(webhookAmount) : Number(payment.amount),
        });
        return { received: true };
      }

      // 5. Cập nhật atomic PaymentGatewayTransaction + Payment trong 1 transaction -> §3.4 markPaidIfSettled.
      await this.settleBankTransferPayment({
        paymentId: payment.paymentId,
        gatewayTransactionId: transaction.gatewayTransactionId,
        invoiceId: payment.invoiceId,
        expectedAmount: Number(payment.amount),
        gatewayPayload: dto.data,
        paidAmount: webhookAmount !== undefined ? Number(webhookAmount) : undefined,
      });
    } else {
      // 6. Callback thất bại: chỉ chuyển 'failed' nếu Payment vẫn đang 'pending' và gateway chưa 'success'.
      await this.prisma.$transaction(async (tx) => {
        await tx.paymentGatewayTransaction.updateMany({
          where: {
            gatewayTransactionId: transaction.gatewayTransactionId,
            status: { not: 'success' },
          },
          data: {
            responsePayload: dto.data,
            completedAt: new Date(),
            status: 'failed',
          },
        });
        await tx.payment.updateMany({
          where: { paymentId: transaction.paymentId, status: 'pending' },
          data: { status: 'failed' },
        });
      });
    }

    // 7. Luôn trả 200 cho payload đã xác thực chữ ký hợp lệ.
    return { received: true };
  }

  /** GET /payments/:id — đã login. */
  async getById(paymentId: string) {
    let payment = await this.prisma.payment.findUnique({
      where: { paymentId },
      include: { gatewayTransaction: true, invoice: true },
    });
    if (!payment) {
      throw new NotFoundException(`Không tìm thấy giao dịch thanh toán ${paymentId}`);
    }

    // Nếu là bank_transfer và đang pending -> chủ động kiểm tra trạng thái từ PayOS
    if (payment.paymentMethod === 'bank_transfer' && payment.status === 'pending') {
      const orderCode = (payment.gatewayTransaction?.requestPayload as any)?.orderCode;
      if (orderCode && payment.gatewayTransaction) {
        const payosInfo = await this.paymentGateway.getPaymentLinkInformation(orderCode);
        if (payosInfo?.status === 'PAID') {
          const paidAmount = payosInfo.amountPaid ?? payosInfo.amount;
          const settled = await this.settleBankTransferPayment({
            paymentId: payment.paymentId,
            gatewayTransactionId: payment.gatewayTransaction.gatewayTransactionId,
            invoiceId: payment.invoiceId,
            expectedAmount: Number(payment.amount),
            gatewayPayload: payosInfo,
            paidAmount: paidAmount !== undefined ? Number(paidAmount) : undefined,
            invoiceStatus: payment.invoice?.status,
          });
          if (settled) {
            const refreshed = await this.prisma.payment.findUnique({
              where: { paymentId: payment.paymentId },
              include: { gatewayTransaction: true },
            });
            return refreshed ?? payment;
          }
        }
      }

      // Kiểm tra thêm trường hợp đặc biệt: người dùng quét mã trước đó của hoá đơn này và đã thanh toán
      const invoice = await this.prisma.invoice.findUnique({
        where: { invoiceId: payment.invoiceId },
        include: { payments: { include: { gatewayTransaction: true } } },
      });

      if (invoice) {
        for (const siblingPayment of invoice.payments) {
          if (siblingPayment.paymentId === payment.paymentId) continue;
          if (siblingPayment.status === 'success') {
            await this.invoiceService.markPaidIfSettled(invoice.invoiceId);
            return siblingPayment;
          }
          if (
            siblingPayment.paymentMethod === 'bank_transfer' &&
            siblingPayment.status === 'pending' &&
            siblingPayment.gatewayTransaction
          ) {
            const siblingOrderCode = (siblingPayment.gatewayTransaction.requestPayload as any)?.orderCode;
            if (siblingOrderCode) {
              const siblingPayos = await this.paymentGateway.getPaymentLinkInformation(siblingOrderCode);
              if (siblingPayos?.status === 'PAID') {
                const paidAmount = siblingPayos.amountPaid ?? siblingPayos.amount;
                const settled = await this.settleBankTransferPayment({
                  paymentId: siblingPayment.paymentId,
                  gatewayTransactionId: siblingPayment.gatewayTransaction.gatewayTransactionId,
                  invoiceId: invoice.invoiceId,
                  expectedAmount: Number(siblingPayment.amount),
                  gatewayPayload: siblingPayos,
                  paidAmount: paidAmount !== undefined ? Number(paidAmount) : undefined,
                  invoiceStatus: invoice.status,
                });
                if (settled) {
                  const updatedSibling = await this.prisma.payment.findUnique({
                    where: { paymentId: siblingPayment.paymentId },
                    include: { gatewayTransaction: true },
                  });
                  return updatedSibling ?? siblingPayment;
                }
              }
            }
          }
        }
      }
    }

    return payment;
  }

  /**
   * Tra cứu + đồng bộ chủ động trạng thái thanh toán của 1 lịch hẹn online (dùng cho Guest polling
   * bằng accessToken khi chạy local không nhận được webhook PayOS).
   */
  async syncAppointmentPaymentStatus(appointmentId: string) {
    const loadSnapshot = async () => {
      const appointment = await this.prisma.appointment.findUnique({
        where: { appointmentId },
        select: { appointmentId: true, appointmentCode: true, status: true, seatCounted: true },
      });
      if (!appointment) {
        throw new NotFoundException('Không tìm thấy lịch hẹn');
      }
      const invoice = await this.prisma.invoice.findFirst({
        where: { appointmentId, status: { not: 'cancelled' } },
        include: {
          payments: { orderBy: { createdAt: 'desc' } },
        },
        orderBy: { createdAt: 'desc' },
      });
      return { appointment, invoice };
    };

    let snapshot = await loadSnapshot();
    const pendingTransfer = snapshot.invoice?.payments.find(
      (p) => p.paymentMethod === 'bank_transfer' && p.status === 'pending',
    );
    if (pendingTransfer) {
      await this.getById(pendingTransfer.paymentId);
      snapshot = await loadSnapshot();
    }

    const { appointment, invoice } = snapshot;
    const latestPayment =
      invoice?.payments.find((p) => p.status === 'success') ?? invoice?.payments[0] ?? null;

    return {
      appointmentId: appointment.appointmentId,
      appointmentCode: appointment.appointmentCode,
      appointmentStatus: appointment.status,
      seatCounted: appointment.seatCounted,
      invoiceId: invoice?.invoiceId ?? null,
      invoiceCode: invoice?.invoiceCode ?? null,
      invoiceStatus: invoice?.status ?? null,
      paymentId: latestPayment?.paymentId ?? null,
      paymentStatus: latestPayment?.status ?? null,
      paidAt: latestPayment?.paidAt ?? null,
      paid: latestPayment?.status === 'success' || invoice?.status === 'paid',
      confirmed: appointment.status === AppointmentStatus.CONFIRMED && appointment.seatCounted,
    };
  }

  /**
   * Đối soát định kỳ (chạy từ PaymentReconciliationCron):
   * 1. Quét các Payment bank_transfer còn 'pending' trong 24h qua -> hỏi trực tiếp PayOS để đồng bộ
   *    khi webhook bị mất/trễ, đánh dấu 'failed'/'expired' khi link đã huỷ/hết hạn hoặc pending quá 10 phút.
   *    Nếu PayOS không phản hồi (null) thì giữ nguyên 'pending' và ghi cảnh báo để chu kỳ sau hỏi lại.
   * 2. Quét các Invoice bị kẹt 'pending' dù đã có Payment 'success' (do crash giữa chừng) -> gọi lại
   *    markPaidIfSettled để chuyển 'paid' và mở khóa DiagnosticTask.
   * 3. Quét các Invoice/Appointment online quá 30 phút chưa thanh toán và chưa upload ảnh chứng từ ->
   *    kiểm tra lại PayOS lần cuối (nếu PayOS lỗi thì bỏ qua, nếu đã PAID thì chốt tiền), còn lại
   *    xoá Payment + InvoiceItem + Invoice + Appointment (+ Patient nếu status = 'draft', giữ nếu 'main').
   */
  async reconcilePendingPayments() {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const pendingPayments = await this.prisma.payment.findMany({
      where: {
        paymentMethod: 'bank_transfer',
        status: 'pending',
        createdAt: { gte: since },
      },
      include: { gatewayTransaction: true, invoice: true },
      take: 100,
    });

    let settledCount = 0;
    let failedCount = 0;
    let stalePendingCount = 0;
    const paymentTtlMs = PREPAY_LINK_TTL_SECONDS * 1000;

    for (const payment of pendingPayments) {
      const txRecord = payment.gatewayTransaction;
      const orderCode = (txRecord?.requestPayload as any)?.orderCode;
      if (!txRecord || !orderCode) continue;

      const payosInfo = await this.paymentGateway.getPaymentLinkInformation(orderCode);
      if (payosInfo?.status === 'PAID') {
        const paidAmount = payosInfo.amountPaid ?? payosInfo.amount;
        const settled = await this.settleBankTransferPayment({
          paymentId: payment.paymentId,
          gatewayTransactionId: txRecord.gatewayTransactionId,
          invoiceId: payment.invoiceId,
          expectedAmount: Number(payment.amount),
          gatewayPayload: payosInfo,
          paidAmount: paidAmount !== undefined ? Number(paidAmount) : undefined,
          invoiceStatus: payment.invoice?.status,
        });
        if (settled) settledCount += 1;
      } else if (payosInfo?.status === 'CANCELLED' || payosInfo?.status === 'EXPIRED') {
        await this.prisma.$transaction(async (tx) => {
          await tx.paymentGatewayTransaction.updateMany({
            where: { gatewayTransactionId: txRecord.gatewayTransactionId, status: { not: 'success' } },
            data: {
              responsePayload: payosInfo,
              completedAt: new Date(),
              status: payosInfo.status === 'EXPIRED' ? 'expired' : 'failed',
            },
          });
          await tx.payment.updateMany({
            where: { paymentId: payment.paymentId, status: 'pending' },
            data: { status: 'failed' },
          });
        });
        failedCount += 1;
      } else if (payment.createdAt && Date.now() - new Date(payment.createdAt).getTime() >= paymentTtlMs) {
        if (payosInfo) {
          // Đã hỏi được PayOS và chưa PAID, quá 10 phút -> chủ động huỷ link và đánh Payment 'failed'.
          await this.paymentGateway.cancelPaymentLink?.(orderCode, 'Hết hạn thanh toán sau 10 phút');
          await this.prisma.$transaction(async (tx) => {
            await tx.paymentGatewayTransaction.updateMany({
              where: { gatewayTransactionId: txRecord.gatewayTransactionId, status: { not: 'success' } },
              data: {
                responsePayload: payosInfo,
                completedAt: new Date(),
                status: 'expired',
              },
            });
            await tx.payment.updateMany({
              where: { paymentId: payment.paymentId, status: 'pending' },
              data: { status: 'failed' },
            });
          });
          failedCount += 1;
        } else {
          // PayOS không phản hồi (lỗi mạng/timeout) -> giữ pending để chu kỳ sau hỏi lại.
          stalePendingCount += 1;
          this.logger.warn(
            `[EARLY WARNING] Giao dịch PayOS pending quá 10 phút và không kết nối được PayOS ` +
              `(paymentId=${payment.paymentId}, invoiceId=${payment.invoiceId}, orderCode=${orderCode}) — giữ pending để đối soát lại.`,
          );
        }
      }
    }

    // Tự phục hồi các hoá đơn còn 'pending' nhưng đã có giao dịch 'success'
    const stuckInvoices = await this.prisma.invoice.findMany({
      where: {
        status: 'pending',
        payments: { some: { status: 'success' } },
      },
      select: { invoiceId: true },
      take: 100,
    });

    let healedInvoices = 0;
    for (const inv of stuckInvoices) {
      const updated = await this.invoiceService.markPaidIfSettled(inv.invoiceId);
      if (updated?.status === 'paid') {
        healedInvoices += 1;
      }
    }

    const { deletedInvoices, deletedAppointments, deletedDraftPatients, settledDuringCleanup } =
      await this.cleanupExpiredOnlineUnpaid();
    settledCount += settledDuringCleanup;

    if (
      settledCount > 0 ||
      failedCount > 0 ||
      healedInvoices > 0 ||
      stalePendingCount > 0 ||
      deletedAppointments > 0
    ) {
      this.logger.log(
        `Đối soát PayOS hoàn tất: settled=${settledCount}, failed/expired=${failedCount}, ` +
          `healedInvoices=${healedInvoices}, stalePendingOver10m=${stalePendingCount}, ` +
          `deletedInvoices=${deletedInvoices}, deletedAppointments=${deletedAppointments}, deletedDraftPatients=${deletedDraftPatients}`,
      );
    }

    return {
      settledCount,
      failedCount,
      healedInvoices,
      stalePendingCount,
      deletedInvoices,
      deletedAppointments,
      deletedDraftPatients,
    };
  }

  /**
   * Dọn các đơn đặt lịch online chưa thanh toán quá 30 phút (tính từ Invoice.createdAt) và không có
   * ảnh chứng từ chuyển khoản (paymentProofUrl = null):
   *  - Kiểm tra lại PayOS cho mọi Payment còn pending; nếu PayOS lỗi (null) thì BỎ QUA không xoá;
   *    nếu PayOS báo PAID thì chốt tiền thay vì xoá.
   *  - Xoá Payment + InvoiceItem + Invoice + Appointment.
   *  - Nếu Patient có status = 'draft' và không còn dữ liệu liên quan nào khác thì xoá luôn Patient;
   *    nếu status = 'main' thì giữ nguyên Patient.
   */
  async cleanupExpiredOnlineUnpaid() {
    const cutoff = new Date(Date.now() - ONLINE_INVOICE_TTL_MS);
    const expiredInvoices = await this.prisma.invoice.findMany({
      where: {
        status: 'pending',
        createdAt: { lte: cutoff },
        payments: { none: { status: 'success' } },
        appointment: {
          bookingChannel: 'online',
          seatCounted: false,
          paymentProofUrl: null,
          encounter: null,
          OR: [
            { status: AppointmentStatus.PENDING },
            { status: AppointmentStatus.CANCELLED, cancelReason: 'unpaid_expired' },
          ],
        },
      },
      include: {
        appointment: {
          select: {
            appointmentId: true,
            appointmentCode: true,
            patientId: true,
            status: true,
            seatCounted: true,
            paymentProofUrl: true,
            cancelReason: true,
          },
        },
        payments: {
          where: { paymentMethod: 'bank_transfer', status: 'pending' },
          include: { gatewayTransaction: true },
        },
      },
      take: 100,
    });

    let deletedInvoices = 0;
    let deletedAppointments = 0;
    let deletedDraftPatients = 0;
    let settledDuringCleanup = 0;
    const processedAppointments = new Set<string>();

    for (const inv of expiredInvoices ?? []) {
      const appt = inv.appointment;
      if (!appt || processedAppointments.has(appt.appointmentId)) continue;
      processedAppointments.add(appt.appointmentId);

      // Bước 1: Xác nhận lại với PayOS cho mọi Payment còn pending của hoá đơn.
      let blockedByPayOs = false;
      for (const payment of inv.payments ?? []) {
        const txRecord = payment.gatewayTransaction;
        const orderCode = (txRecord?.requestPayload as any)?.orderCode;
        if (!txRecord || !orderCode) continue;

        const payosInfo = await this.paymentGateway.getPaymentLinkInformation(orderCode);
        if (!payosInfo) {
          // PayOS đang lỗi/unreachable -> không được xoá nhầm.
          this.logger.warn(
            `Bỏ qua xoá lịch quá hạn 30 phút ${appt.appointmentCode}: không kết nối được PayOS cho orderCode=${orderCode}`,
          );
          blockedByPayOs = true;
          break;
        }
        if (payosInfo.status === 'PAID') {
          const paidAmount = payosInfo.amountPaid ?? payosInfo.amount;
          const settled = await this.settleBankTransferPayment({
            paymentId: payment.paymentId,
            gatewayTransactionId: txRecord.gatewayTransactionId,
            invoiceId: inv.invoiceId,
            expectedAmount: Number(payment.amount),
            gatewayPayload: payosInfo,
            paidAmount: paidAmount !== undefined ? Number(paidAmount) : undefined,
            invoiceStatus: inv.status,
          });
          if (settled) settledDuringCleanup += 1;
          blockedByPayOs = true;
          break;
        }
        if (payosInfo.status !== 'CANCELLED' && payosInfo.status !== 'EXPIRED') {
          await this.paymentGateway.cancelPaymentLink?.(orderCode, 'Hết hạn hoá đơn sau 30 phút');
        }
      }
      if (blockedByPayOs) continue;

      // Bước 2: Xoá Payment + InvoiceItem + Invoice + Appointment trong 1 transaction.
      let draftPatientIdToDelete: string | null = null;
      let removedInvoiceCount = 0;
      let removedAppointment = false;

      try {
        await this.prisma.$transaction(async (tx) => {
          const freshAppt = await tx.appointment.findUnique({
            where: { appointmentId: appt.appointmentId },
            select: {
              appointmentId: true,
              patientId: true,
              status: true,
              seatCounted: true,
              paymentProofUrl: true,
              cancelReason: true,
              encounter: { select: { encounterId: true } },
            },
          });
          if (!freshAppt) return;
          const statusStillEligible =
            freshAppt.status === AppointmentStatus.PENDING ||
            (freshAppt.status === AppointmentStatus.CANCELLED &&
              freshAppt.cancelReason === 'unpaid_expired');
          if (
            !statusStillEligible ||
            freshAppt.seatCounted ||
            freshAppt.paymentProofUrl !== null ||
            freshAppt.encounter !== null
          ) {
            return;
          }

          const apptInvoices = await tx.invoice.findMany({
            where: { appointmentId: appt.appointmentId },
            select: { invoiceId: true },
          });
          const invoiceIds = apptInvoices.map((i) => i.invoiceId);

          if (invoiceIds.length > 0) {
            const paidCount = await tx.payment.count({
              where: { invoiceId: { in: invoiceIds }, status: 'success' },
            });
            if (paidCount > 0) return;

            await tx.payment.deleteMany({
              where: { invoiceId: { in: invoiceIds }, status: { not: 'success' } },
            });
            await tx.invoiceItem.deleteMany({
              where: { invoiceId: { in: invoiceIds } },
            });
            const delInv = await tx.invoice.deleteMany({
              where: { invoiceId: { in: invoiceIds } },
            });
            removedInvoiceCount = delInv.count;
          }

          await tx.appointment.delete({ where: { appointmentId: appt.appointmentId } });
          removedAppointment = true;

          if (freshAppt.patientId) {
            const patient = await tx.patient.findUnique({
              where: { patientId: freshAppt.patientId },
              select: { patientId: true, status: true },
            });
            if (patient?.status === PatientStatus.DRAFT) {
              draftPatientIdToDelete = patient.patientId;
            }
          }
        });
      } catch (err) {
        this.logger.warn(
          `Không xoá được lịch quá hạn 30 phút ${appt.appointmentCode}: ${(err as Error).message}`,
        );
        continue;
      }

      if (removedAppointment) {
        deletedAppointments += 1;
        deletedInvoices += removedInvoiceCount;
      }

      // Bước 3: Nếu Patient là 'draft' và không còn dữ liệu tham chiếu nào khác -> xoá luôn Patient.
      // (Chạy ở transaction riêng để nếu dính FK P2003 sẽ không rollback việc xoá Appointment/Invoice.)
      if (draftPatientIdToDelete) {
        try {
          const patientDeleted = await this.prisma.$transaction(async (tx) => {
            const [otherAppts, otherSuggested, otherInvoices, otherEncounters] = await Promise.all([
              tx.appointment.count({ where: { patientId: draftPatientIdToDelete! } }),
              tx.appointment.count({ where: { suggestedPatientId: draftPatientIdToDelete! } }),
              tx.invoice.count({ where: { patientId: draftPatientIdToDelete! } }),
              tx.encounter.count({ where: { patientId: draftPatientIdToDelete! } }),
            ]);
            if (otherAppts > 0 || otherSuggested > 0 || otherInvoices > 0 || otherEncounters > 0) {
              return false;
            }
            if (tx.notification?.updateMany) {
              await tx.notification.updateMany({
                where: { recipientPatientId: draftPatientIdToDelete! },
                data: { recipientPatientId: null },
              });
            }
            await tx.patient.delete({ where: { patientId: draftPatientIdToDelete! } });
            return true;
          });
          if (patientDeleted) deletedDraftPatients += 1;
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') {
            this.logger.warn(
              `Bỏ qua xoá patient draft ${draftPatientIdToDelete}: còn dữ liệu khác tham chiếu (FK constraint)`,
            );
          } else {
            this.logger.warn(
              `Lỗi xoá patient draft ${draftPatientIdToDelete}: ${(err as Error).message}`,
            );
          }
        }
      }
    }

    return { deletedInvoices, deletedAppointments, deletedDraftPatients, settledDuringCleanup };
  }

  /** GET /payments?invoiceId= — đã login. */
  async findByInvoice(invoiceId: string) {
    return this.prisma.payment.findMany({
      where: { invoiceId },
      orderBy: { createdAt: 'desc' },
      include: { gatewayTransaction: true },
    });
  }

  /**
   * Sinh orderCode duy nhất trực tiếp từ PostgreSQL SEQUENCE (`payos_order_code_seq`).
   * Fallback sang mã 15 chữ số (epoch millis + random + check DB) nếu môi trường chưa chạy migration sequence.
   */
  private async generateUniqueOrderCode(): Promise<number> {
    if (typeof this.prisma.$queryRaw === 'function') {
      try {
        const rows = await this.prisma.$queryRaw<Array<{ order_code: string | bigint | number }>>`
          SELECT nextval('payos_order_code_seq') AS order_code
        `;
        const nextVal = rows?.[0]?.order_code;
        if (nextVal !== undefined && nextVal !== null) {
          const parsed = Number(nextVal);
          if (Number.isSafeInteger(parsed) && parsed > 0) {
            return parsed;
          }
        }
      } catch (err) {
        this.logger.warn(
          `Không thể lấy nextval('payos_order_code_seq'), chuyển sang fallback sinh orderCode: ${(err as Error)?.message}`,
        );
      }
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = Date.now() * 100 + randomInt(10, 100);
      const existing = await this.prisma.paymentGatewayTransaction.findFirst({
        where: {
          provider: 'payos',
          requestPayload: { path: ['orderCode'], equals: candidate },
        },
        select: { gatewayTransactionId: true },
      });
      if (!existing) {
        return candidate;
      }
    }
    throw new BadRequestException('Không thể sinh mã giao dịch PayOS duy nhất, vui lòng thử lại.');
  }

  /**
   * Tra cứu PaymentGatewayTransaction cho webhook PayOS:
   * 1. Ưu tiên dùng khóa unique (provider, providerTransactionRef = paymentLinkId).
   * 2. Fallback theo orderCode trong requestPayload, nhưng từ chối cập nhật nếu phát hiện > 1 bản ghi trùng.
   */
  private async findPayOsTransactionForWebhook(paymentLinkId: string | undefined, orderCode: any) {
    if (paymentLinkId && typeof this.prisma.paymentGatewayTransaction.findUnique === 'function') {
      const byUniqueRef = await this.prisma.paymentGatewayTransaction.findUnique({
        where: {
          provider_providerTransactionRef: {
            provider: 'payos',
            providerTransactionRef: paymentLinkId,
          },
        },
        include: { payment: { include: { invoice: true } } },
      });
      if (byUniqueRef) {
        return byUniqueRef;
      }
    }

    if (orderCode === undefined || orderCode === null) {
      this.logger.warn('Webhook PayOS: thiếu cả paymentLinkId và orderCode.');
      return null;
    }

    if (typeof this.prisma.paymentGatewayTransaction.findMany === 'function') {
      const matches = await this.prisma.paymentGatewayTransaction.findMany({
        where: {
          provider: 'payos',
          requestPayload: { path: ['orderCode'], equals: orderCode },
        },
        include: { payment: { include: { invoice: true } } },
        take: 2,
      });

      if (matches.length === 0) {
        this.logger.warn(`Webhook PayOS: không tìm thấy giao dịch ứng với orderCode=${orderCode}.`);
        return null;
      }
      if (matches.length > 1) {
        this.logger.error(
          `Webhook PayOS: phát hiện nhiều hơn 1 giao dịch trùng orderCode=${orderCode} — bỏ qua tự động cập nhật để tránh lệch hoá đơn.`,
        );
        return null;
      }
      return matches[0];
    }

    const fallback = await this.prisma.paymentGatewayTransaction.findFirst({
      where: {
        provider: 'payos',
        requestPayload: { path: ['orderCode'], equals: orderCode },
      },
      include: { payment: { include: { invoice: true } } },
    });
    if (!fallback) {
      this.logger.warn(`Webhook PayOS: không tìm thấy giao dịch ứng với orderCode=${orderCode}.`);
      return null;
    }
    return fallback;
  }

  /**
   * Cập nhật atomic PaymentGatewayTransaction + Payment thành 'success' trong cùng 1 transaction,
   * kiểm tra khớp số tiền và trạng thái hoá đơn trước khi gọi markPaidIfSettled.
   */
  private async settleBankTransferPayment(params: {
    paymentId: string;
    gatewayTransactionId: string;
    invoiceId: string;
    expectedAmount: number;
    gatewayPayload: any;
    paidAmount?: number;
    invoiceStatus?: string;
  }): Promise<boolean> {
    if (params.paidAmount !== undefined && params.paidAmount < params.expectedAmount) {
      this.logger.error(
        `Đối soát PayOS LỆCH SỐ TIỀN cho Payment ${params.paymentId}: ` +
          `kỳ vọng ${params.expectedAmount}, thực nhận ${params.paidAmount}.`,
      );
      return false;
    }

    if (params.invoiceStatus === 'cancelled' || params.invoiceStatus === 'refunded') {
      this.logger.error(
        `Đối soát PayOS: giao dịch ${params.paymentId} đã PAID nhưng hoá đơn ${params.invoiceId} đang '${params.invoiceStatus}' — cần hoàn tiền thủ công.`,
      );
      await this.notifyStaffLatePaymentOnClosedInvoice({
        invoiceId: params.invoiceId,
        paymentId: params.paymentId,
        invoiceStatus: params.invoiceStatus,
        orderCode: params.gatewayPayload?.orderCode,
        amount: params.paidAmount ?? params.expectedAmount,
      });
      return false;
    }

    const confirmed = await this.prisma.$transaction(async (tx) => {
      await tx.paymentGatewayTransaction.update({
        where: { gatewayTransactionId: params.gatewayTransactionId },
        data: {
          responsePayload: params.gatewayPayload,
          completedAt: new Date(),
          status: 'success',
        },
      });
      await tx.payment.updateMany({
        where: { paymentId: params.paymentId, status: { not: 'success' } },
        data: { status: 'success', paidAt: new Date() },
      });
      // Lịch online trả trước: giữ chỗ + 'confirmed' trong cùng transaction với việc ghi nhận tiền.
      return confirmPrepaidAppointment(tx, params.invoiceId);
    });

    await this.invoiceService.markPaidIfSettled(params.invoiceId);
    if (confirmed) {
      // Sau commit: mail bill + giấy hẹn (listener), huỷ link còn lại nếu slot vừa đầy.
      this.eventEmitter?.emit(
        PREPAID_APPOINTMENT_CONFIRMED_EVENT,
        new PrepaidAppointmentConfirmedEvent(confirmed.appointmentId, params.invoiceId),
      );
      if (confirmed.slotFull) {
        await this.cancelPendingLinksForSlot(confirmed.slotId).catch((err) =>
          this.logger.warn(`Không huỷ được link của slot ${confirmed.slotId}: ${(err as Error).message}`),
        );
      }
    }
    return true;
  }

  /**
   * Gửi cảnh báo in-app cho lễ tân & admin khi PayOS báo tiền đã vào nhưng hoá đơn đã bị huỷ/hoàn tiền,
   * để nhân sự kịp thời đối soát và hoàn tiền thủ công cho bệnh nhân. Không bao giờ throw ra ngoài.
   */
  private async notifyStaffLatePaymentOnClosedInvoice(params: {
    invoiceId: string;
    paymentId: string;
    invoiceStatus: string;
    orderCode?: number | string;
    amount?: number;
  }): Promise<void> {
    if (!this.notificationDispatcher || typeof this.prisma.user?.findMany !== 'function') {
      return;
    }

    try {
      const staffRoleCodes = [
        ...roleCodesOfActorRole(ACTOR_ROLE.RECEPTIONIST),
        ...roleCodesOfActorRole(ACTOR_ROLE.ADMIN),
      ];
      const staffUsers = await this.prisma.user.findMany({
        where: {
          status: 'active',
          role: { roleCode: { in: staffRoleCodes } },
        },
        select: { userId: true },
      });
      if (staffUsers.length === 0) {
        return;
      }

      const amountLabel = params.amount !== undefined ? `${params.amount.toLocaleString('vi-VN')} VND` : 'chưa rõ số tiền';
      const orderLabel = params.orderCode !== undefined ? ` (orderCode=${params.orderCode})` : '';

      await Promise.all(
        staffUsers.map((staff) =>
          this.notificationDispatcher!.dispatch(
            {
              recipient: { userId: staff.userId },
              notificationType: 'payment_late_callback',
              referenceType: 'invoice',
              referenceId: params.invoiceId,
              title: 'Cảnh báo đối soát/hoàn tiền PayOS',
              content:
                `PayOS báo đã nhận ${amountLabel}${orderLabel} cho giao dịch ${params.paymentId}, ` +
                `nhưng hoá đơn ${params.invoiceId} đang ở trạng thái '${params.invoiceStatus}'. Vui lòng kiểm tra và hoàn tiền thủ công.`,
            },
            ['in_app'],
          ),
        ),
      );
    } catch (err) {
      this.logger.warn(
        `Không gửi được cảnh báo in-app đối soát hoàn tiền cho hoá đơn ${params.invoiceId}: ${(err as Error)?.message}`,
      );
    }
  }
}
