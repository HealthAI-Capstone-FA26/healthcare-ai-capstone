import { BadRequestException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../../../../prisma/prisma.service';
import { Action, Resource, Scope } from '../../../common/constants/permissions.dictionary';
import { hasPermissionScope } from '../../../common/utils/permission.util';
import { RequestUser } from '../../identity-access/auth/strategies/jwt.strategy';
import { generateUniqueCode } from '../../../common/utils/code-generator.util';
import { assertNotAwaitingPrepay } from '../../../common/utils/online-prepay.util';
import { ExaminationFeeService } from '../examination-fee/examination-fee.service';
import { GenerateInvoiceDto } from './dtos/generate-invoice.dto';
import { ListInvoicesQueryDto } from './dtos/list-invoices-query.dto';
import { CancelInvoiceDto } from './dtos/cancel-invoice.dto';
import {
  LAB_TASK_PAYMENT_NOTIFIER_PORT,
  LabTaskPaymentNotifierPort,
} from './ports/lab-task-payment-notifier.port';
import {
  INVOICE_PDF_GENERATOR_PORT,
  InvoicePdfGeneratorPort,
} from '../payment/ports/invoice-pdf-generator.port';
import {
  PAYMENT_GATEWAY_PORT,
  PaymentGatewayPort,
} from '../payment/ports/payment-gateway.port';
import { NotificationDispatcherService } from '../notification/notification-dispatcher.service';
import { INVOICE_PAID_EVENT, InvoicePaidEvent } from './events/invoice-paid.event';

@Injectable()
export class InvoiceService {
  private readonly logger = new Logger(InvoiceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly examinationFeeService: ExaminationFeeService,
    @Inject(LAB_TASK_PAYMENT_NOTIFIER_PORT)
    private readonly labTaskPaymentNotifier: LabTaskPaymentNotifierPort,
    @Inject(INVOICE_PDF_GENERATOR_PORT)
    private readonly invoicePdfGenerator: InvoicePdfGeneratorPort,
    private readonly notificationDispatcher: NotificationDispatcherService,
    private readonly eventEmitter: EventEmitter2,
    @Optional()
    @Inject(PAYMENT_GATEWAY_PORT)
    private readonly paymentGateway?: PaymentGatewayPort,
  ) { }

  /**
   * POST /invoices/generate — §3.1.
   * Invoice phí khám có thể được lập từ Appointment trước khi tạo Encounter. Invoice xét nghiệm
   * vẫn phải gắn với Encounter. Mỗi InvoiceItem là phí khám (examinationFeeId) HOẶC dòng chỉ định CLS
   * (orderItemId — unique nên mỗi dòng chỉ được tính tiền 1 lần).
   */
  async generate(dto: GenerateInvoiceDto) {
    if (!dto.encounterId && !dto.appointmentId) {
      throw new BadRequestException('Cần cung cấp encounterId hoặc appointmentId');
    }
    if (dto.encounterId && dto.appointmentId) {
      throw new BadRequestException('Chỉ được cung cấp một trong encounterId hoặc appointmentId');
    }

    const encounter = dto.encounterId
      ? await this.prisma.encounter.findUnique({
          where: { encounterId: dto.encounterId },
          include: { appointment: true },
        })
      : null;
    const appointment = dto.appointmentId
      ? await this.prisma.appointment.findUnique({
          where: { appointmentId: dto.appointmentId },
          include: { encounter: true },
        })
      : null;
    if (!encounter && !appointment) {
      throw new NotFoundException(
        dto.encounterId
          ? `Không tìm thấy lượt khám ${dto.encounterId}`
          : `Không tìm thấy lịch hẹn ${dto.appointmentId}`,
      );
    }
    if (!encounter && !appointment) {
      throw new BadRequestException('Không có ngữ cảnh để lập hoá đơn');
    }
    const targetEncounter = encounter ?? (dto.appointmentId ? appointment?.encounter ?? null : null);
    const targetAppointment = appointment ?? encounter?.appointment;
    const patientId = targetAppointment?.patientId ?? targetAppointment?.suggestedPatientId;
    if (!targetAppointment || !patientId) {
      throw new BadRequestException('Lịch hẹn chưa có hồ sơ bệnh nhân');
    }
    if (targetEncounter && dto.appointmentId && targetEncounter.appointmentId !== dto.appointmentId) {
      throw new BadRequestException('Lịch hẹn không khớp với lượt khám');
    }

    type NewItem = {
      examinationFeeId?: string;
      orderItemId?: string;
      description: string;
      quantity: number;
      unitPrice: number;
      amount: number;
    };
    const newItems: NewItem[] = [];

    // 1. Phí khám: chỉ lập 1 lần cho mỗi lượt khám / lịch hẹn (hoá đơn chưa huỷ).
    const hasConsultationItem = await this.prisma.invoiceItem.findFirst({
      where: {
        examinationFeeId: { not: null },
        invoice: targetEncounter
          ? {
              status: { not: 'cancelled' },
              OR: [
                { encounterId: targetEncounter.encounterId },
                { appointmentId: targetAppointment.appointmentId },
              ],
            }
          : { appointmentId: targetAppointment.appointmentId, status: { not: 'cancelled' } },
      },
      select: { invoiceItemId: true },
    });

    if (!hasConsultationItem) {
      const feeType = targetAppointment.appointmentType === 'follow_up' ? 'follow_up' : 'standard';
      const fee =
        (await this.examinationFeeService.findActiveFee(feeType)) ??
        (feeType !== 'standard' ? await this.examinationFeeService.findActiveFee('standard') : null);
      if (fee) {
        const price = Number(fee.price);
        newItems.push({
          examinationFeeId: fee.feeId,
          description: `Phí khám: ${fee.feeName}`,
          quantity: 1,
          unitPrice: price,
          amount: price,
        });
      }
    }

    // 2. Dòng chỉ định CLS chưa bị huỷ và chưa có InvoiceItem nào (kể cả hoá đơn khác của encounter).
    const orderItems = await this.prisma.diagnosticOrderItem.findMany({
      where: {
        order: { encounterId: targetEncounter?.encounterId ?? '__no_encounter__' },
        status: { not: 'cancelled' },
        invoiceItem: { is: null },
      },
      include: { service: true },
    });
    for (const item of orderItems) {
      const price = Number(item.unitPrice);
      newItems.push({
        orderItemId: item.orderItemId,
        description: `Dịch vụ CLS: ${item.service.serviceName}`,
        quantity: 1,
        unitPrice: price,
        amount: price,
      });
    }

    // 3. Không có item mới -> 400.
    if (newItems.length === 0) {
      throw new BadRequestException(
        'Không có mục chi phí nào mới để lập hoá đơn (phí khám đã lập, dịch vụ CLS đã lập hết hoặc chưa có).',
      );
    }

    // 4. Tính tổng.
    const subtotalAmount = newItems.reduce((sum, item) => sum + item.amount, 0);
    const discountAmount = dto.discountAmount ?? 0;
    const totalAmount = Math.max(subtotalAmount - discountAmount, 0);

    // consultation | diagnostics | other (hỗn hợp)
    const invoiceType = newItems.every((i) => i.examinationFeeId)
      ? 'consultation'
      : newItems.every((i) => i.orderItemId)
        ? 'diagnostics'
        : 'other';

    // 5. Sinh invoiceCode.
    const invoiceCode = await generateUniqueCode('HD', (code) =>
      this.prisma.invoice.findUnique({ where: { invoiceCode: code } }).then(Boolean),
    );

    // 6. Tạo Invoice + InvoiceItem[] trong 1 transaction.
    const invoice = await this.prisma.$transaction(async (tx) => {
      const created = await tx.invoice.create({
        data: {
          invoiceCode,
          encounterId: targetEncounter?.encounterId,
          appointmentId: targetAppointment.appointmentId,
          patientId,
          invoiceType,
          subtotalAmount,
          discountAmount,
          totalAmount,
          currency: 'VND',
          status: 'pending',
          issuedAt: new Date(),
        },
      });

      await tx.invoiceItem.createMany({
        data: newItems.map((item) => ({
          invoiceId: created.invoiceId,
          examinationFeeId: item.examinationFeeId ?? null,
          orderItemId: item.orderItemId ?? null,
          description: item.description,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          amount: item.amount,
        })),
      });

      return created;
    });

    // 7. Dispatch Notification 'invoice_issued' qua email + in_app (Phase 5) — không chặn nếu lỗi
    // (NotificationDispatcherService tự log lỗi từng kênh, không throw ra ngoài).
    await this.dispatchInvoiceIssuedNotification(invoice.invoiceId, patientId);

    return this.findById(invoice.invoiceId);
  }

  /** §3.1 bước 8. */
  private async dispatchInvoiceIssuedNotification(invoiceId: string, patientId: string): Promise<void> {
    const patient = await this.prisma.patient.findUnique({
      where: { patientId },
      select: { email: true },
    });

    await this.notificationDispatcher.dispatch(
      {
        recipient: { patientId, email: patient?.email ?? undefined },
        notificationType: 'invoice_issued',
        referenceType: 'invoice',
        referenceId: invoiceId,
        title: 'Hoá đơn mới đã được lập',
        content: `Hoá đơn ${invoiceId} đã được lập, vui lòng thanh toán.`,
      },
      ['email', 'in_app'],
    );
  }

  private canReadAnyInvoice(currentUser?: RequestUser): boolean {
    if (!currentUser) return true;
    return hasPermissionScope(currentUser.permissions, Resource.INVOICE, Action.READ, Scope.GROUP);
  }

  async findById(invoiceId: string, currentUser?: RequestUser) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { invoiceId },
      include: {
        items: true,
        payments: { orderBy: { createdAt: 'desc' }, include: { gatewayTransaction: true } },
        patient: true,
        encounter: true,
      },
    });
    if (!invoice) {
      throw new NotFoundException(`Không tìm thấy hoá đơn ${invoiceId}`);
    }
    if (currentUser && !this.canReadAnyInvoice(currentUser) && invoice.patient?.userId !== currentUser.userId) {
      throw new ForbiddenException('Bạn không có quyền truy cập hoá đơn này.');
    }
    return invoice;
  }

  async findMany(query: ListInvoicesQueryDto, currentUser?: RequestUser) {
    const restrictToOwnUser = Boolean(currentUser && !this.canReadAnyInvoice(currentUser));
    return this.prisma.invoice.findMany({
      where: {
        ...(query.appointmentId
          ? {
              OR: [
                { appointmentId: query.appointmentId },
                { encounter: { appointmentId: query.appointmentId } },
              ],
            }
          : {}),
        ...(query.patientId ? { patientId: query.patientId } : {}),
        ...(query.encounterId ? { encounterId: query.encounterId } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(restrictToOwnUser ? { patient: { userId: currentUser!.userId } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      include: {
        items: true,
        payments: { orderBy: { createdAt: 'desc' } },
        patient: true,
        encounter: true,
      },
    });
  }

  async cancel(invoiceId: string, dto: CancelInvoiceDto) {
    const invoice = await this.findById(invoiceId);

    if (invoice.status !== 'pending') {
      throw new BadRequestException(
        `Chỉ có thể huỷ hoá đơn đang ở trạng thái 'pending', hoá đơn này đang '${invoice.status}'.`,
      );
    }

    const hasSuccessPayment = invoice.payments.some((p) => p.status === 'success');
    if (hasSuccessPayment) {
      throw new BadRequestException('Không thể huỷ hoá đơn đã có giao dịch thanh toán thành công.');
    }

    // Khoá atomic trong transaction: chỉ chuyển 'cancelled' nếu lúc commit hoá đơn vẫn 'pending'
    // và chưa có giao dịch 'success' nào (chống race condition với webhook PayOS / đối soát).
    // InvoiceItem.orderItemId là UNIQUE: giải phóng các dòng CLS sau khi khoá thành công để có thể lập lại hoá đơn.
    const cancelledInvoice = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.invoice.updateMany({
        where: {
          invoiceId,
          status: 'pending',
          payments: { none: { status: 'success' } },
        },
        data: { status: 'cancelled' },
      });

      if (updated.count === 0) {
        throw new BadRequestException(
          'Hoá đơn đã thay đổi trạng thái hoặc vừa có giao dịch thanh toán thành công, không thể huỷ.',
        );
      }

      await tx.invoiceItem.deleteMany({ where: { invoiceId, orderItemId: { not: null } } });

      const refreshed = await tx.invoice.findUnique({ where: { invoiceId } });
      return refreshed ?? { ...invoice, status: 'cancelled' };
    });

    // Best-effort huỷ link thanh toán PayOS đang mở để khoá mã QR cũ ngay lập tức,
    // giảm tối đa khả năng bệnh nhân quét chuyển khoản sau khi hoá đơn đã huỷ.
    if (this.paymentGateway?.cancelPaymentLink) {
      const pendingOrderCodes = invoice.payments
        .filter((p) => p.paymentMethod === 'bank_transfer' && p.status === 'pending')
        .map((p) => (p.gatewayTransaction?.requestPayload as any)?.orderCode)
        .filter((code): code is number | string => code !== undefined && code !== null);

      if (pendingOrderCodes.length > 0) {
        await Promise.all(
          pendingOrderCodes.map((orderCode) =>
            this.paymentGateway!
              .cancelPaymentLink!(orderCode, dto.cancelReason || 'Hoá đơn đã bị huỷ')
              .catch((err) => {
                this.logger.warn(
                  `Không thể huỷ link PayOS orderCode=${orderCode} khi huỷ hoá đơn ${invoiceId}: ${(err as Error)?.message}`,
                );
              }),
          ),
        );
      }
    }

    return cancelledInvoice;
    // dto.cancelReason: chưa có cột lưu lý do huỷ trong schema hiện tại -> truyền sang PayOS nếu có (TODO lưu DB).
  }

  /**
   * POST /invoices/:id/confirm-paid — Xác nhận thủ công đã nhận tiền khi PayOS lỗi/chậm webhook
   * nhưng khách hàng đã chuyển khoản thành công. Cập nhật payment sang 'success' (hoặc tạo mới
   * nếu chưa có) rồi chạy markPaidIfSettled để mở khoá LabTask, tạo PDF và phát event đầy đủ.
   */
  async confirmManualPaid(invoiceId: string, confirmedByUserId?: string) {
    const invoice = await this.findById(invoiceId);
    if (invoice.status === 'paid') {
      return invoice;
    }
    if (invoice.status !== 'pending') {
      throw new BadRequestException(
        `Chỉ có thể xác nhận thanh toán cho hoá đơn đang chờ thanh toán (trạng thái hiện tại: ${invoice.status}).`,
      );
    }
    await assertNotAwaitingPrepay(this.prisma, invoice.appointmentId);

    const totalPaid = invoice.payments
      .filter((p) => p.status === 'success')
      .reduce((sum, p) => sum + Number(p.amount), 0);
    const remaining = Math.max(Number(invoice.totalAmount) - totalPaid, 0);

    if (remaining > 0) {
      const pendingBankTransfer = invoice.payments.find(
        (p) => p.status === 'pending' && p.paymentMethod === 'bank_transfer',
      );
      const now = new Date();

      if (pendingBankTransfer) {
        await this.prisma.payment.update({
          where: { paymentId: pendingBankTransfer.paymentId },
          data: {
            status: 'success',
            paidAt: now,
            amount: remaining > Number(pendingBankTransfer.amount) ? remaining : pendingBankTransfer.amount,
            ...(confirmedByUserId ? { receivedByUserId: confirmedByUserId } : {}),
          },
        });
      } else {
        await this.prisma.payment.create({
          data: {
            invoiceId,
            paymentMethod: 'bank_transfer',
            amount: remaining,
            status: 'success',
            paidAt: now,
            ...(confirmedByUserId ? { receivedByUserId: confirmedByUserId } : {}),
          },
        });
      }
    }

    return this.markPaidIfSettled(invoiceId);
  }

  /**
   * §3.4 Side-effects khi 1 Payment -> success (dùng chung cho cash-confirm và webhook PayOS).
   * Phase 3 làm bước 1. Phase 4/5/6 nối thêm bước 2/3/4 lần lượt bên dưới — không sửa lại bước 1.
   */
  async markPaidIfSettled(invoiceId: string) {
    const invoice = await this.findById(invoiceId);

    const totalPaid = invoice.payments
      .filter((p) => p.status === 'success')
      .reduce((sum, p) => sum + Number(p.amount), 0);

    if (invoice.status !== 'pending' || totalPaid < Number(invoice.totalAmount)) {
      return invoice;
    }

    // 1. Đã thu đủ tiền -> chuyển Invoice sang 'paid' atomically.
    const paidResult = await this.prisma.invoice.updateMany({
      where: { invoiceId, status: 'pending' },
      data: { status: 'paid' },
    });
    if (paidResult.count === 0) {
      return invoice;
    }

    // 2. Với từng InvoiceItem là dòng chỉ định CLS (orderItemId != null) của invoice vừa paid -> báo DiagnosticTask tương ứng.
    // Chạy song song, KHÔNG throw ra ngoài nếu 1 item lỗi (adapter đã tự log warn khi thiếu LabTask)
    // để 1 item lỗi không chặn các item còn lại hay chặn việc hoá đơn đã được đánh dấu 'paid'.
    const testItems = invoice.items.filter((item) => item.orderItemId);
    await Promise.all(
      testItems.map((item) =>
        this.labTaskPaymentNotifier.verifyPaymentByOrderItemId(item.orderItemId as string).catch((err) => {
          this.logger.error(
            `Lỗi verify-payment DiagnosticTask cho orderItemId=${item.orderItemId} (invoiceId=${invoiceId}): ${(err as Error)?.message}`,
          );
        }),
      ),
    );

    // 3. Generate + upload PDF nếu chưa có pdfFileUrl (§3.5).
    await this.ensurePdfGenerated(invoiceId).catch((err) => {
      this.logger.error(`Lỗi sinh PDF cho hoá đơn ${invoiceId}: ${(err as Error)?.message}`);
    });

    // 4. Emit event 'invoice.paid' -> listener riêng dispatch Notification 'payment_success',
    // tách khỏi luồng chính để không block API xác nhận thanh toán/webhook.
    this.eventEmitter.emit(INVOICE_PAID_EVENT, new InvoicePaidEvent(invoiceId, invoice.patientId));

    return this.findById(invoiceId);
  }

  /**
   * §3.5 — sinh PDF hoá đơn + upload MinIO nếu Invoice.pdfFileUrl chưa có, rồi lưu URL lại.
   * Nếu force = true thì sẽ luôn sinh lại PDF mới nhất với dữ liệu đầy đủ.
   */
  private async ensurePdfGenerated(invoiceId: string, force = false) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { invoiceId },
      include: {
        items: true,
        payments: { orderBy: { createdAt: 'desc' } },
        patient: true,
        encounter: true,
      },
    });

    if (!invoice) {
      throw new NotFoundException(`Không tìm thấy hoá đơn ${invoiceId}`);
    }

    if (invoice.pdfFileUrl && !force) {
      return invoice;
    }

    const latestSuccessPayment = invoice.payments.find((p) => p.status === 'success');
    let paymentMethod = 'Chưa thanh toán';
    let paidAt: Date | undefined = undefined;
    let paymentStatus = invoice.status === 'paid' ? 'Đã thanh toán (Đã thu tiền)' : 'Chờ thanh toán';

    if (latestSuccessPayment) {
      paymentMethod =
        latestSuccessPayment.paymentMethod === 'cash'
          ? 'Tiền mặt tại quầy'
          : 'Chuyển khoản VietQR (PayOS)';
      paidAt = latestSuccessPayment.paidAt ?? latestSuccessPayment.createdAt;
      paymentStatus = 'Đã thanh toán (Đã thu tiền)';
    }

    const patientDob = invoice.patient?.dateOfBirth
      ? new Date(invoice.patient.dateOfBirth).toLocaleDateString('en-GB')
      : undefined;

    const { url } = await this.invoicePdfGenerator.generateAndUpload({
      invoiceId: invoice.invoiceId,
      invoiceCode: invoice.invoiceCode,
      items: invoice.items.map((item) => ({
        description: item.description,
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
        amount: Number(item.amount),
      })),
      subtotalAmount: Number(invoice.subtotalAmount),
      discountAmount: Number(invoice.discountAmount ?? 0),
      totalAmount: Number(invoice.totalAmount),
      currency: invoice.currency,
      issuedAt: invoice.issuedAt,

      // Thông tin người bệnh
      patientName: invoice.patient?.fullName,
      patientCode: invoice.patient?.patientCode,
      patientIdentityNumber: invoice.patient?.identityNumber ?? undefined,
      patientDob,
      patientGender:
        invoice.patient?.gender === 'male'
          ? 'Nam'
          : invoice.patient?.gender === 'female'
            ? 'Nữ'
            : (invoice.patient?.gender ?? undefined),
      patientPhone: invoice.patient?.phoneNumber ?? undefined,
      patientAddress: invoice.patient?.address ?? undefined,

      // Thông tin thanh toán
      paymentMethod,
      paidAt,
      paymentStatus,

      // Thông tin lượt khám & cơ sở y tế
      encounterCode: invoice.encounter?.encounterCode ?? undefined,
      clinicName: 'PHÒNG KHÁM CHUYÊN KHOA TIM MẠCH 4AM',
      clinicAddress: '123 Nguyễn Trãi, Phường 2, Quận 5, TP. Hồ Chí Minh - Hotline: 1900 6868',
    });

    return this.prisma.invoice.update({
      where: { invoiceId },
      data: { pdfFileUrl: url },
    });
  }

  /**
   * GET /invoices/:id/pdf — §3.5. Đã có pdfFileUrl -> trả luôn; chưa có (VD: hoá đơn chưa 'paid',
   * hoặc muốn xem trước) -> generate on-demand rồi trả.
   */
  async getOrGeneratePdfUrl(invoiceId: string, currentUser?: RequestUser): Promise<{ url: string }> {
    if (currentUser && !this.canReadAnyInvoice(currentUser)) {
      await this.findById(invoiceId, currentUser);
    }
    // Luôn force = true để đảm bảo PDF luôn cập nhật mẫu mới nhất và trạng thái thanh toán mới nhất
    const invoice = await this.ensurePdfGenerated(invoiceId, true);
    const url = await this.invoicePdfGenerator.getPresignedUrl(invoice.invoiceId, 900);
    return { url };
  }
}
