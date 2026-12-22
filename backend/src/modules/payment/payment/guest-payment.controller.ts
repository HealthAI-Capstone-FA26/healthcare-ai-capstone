import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { PaymentService } from './payment.service';
import { CreateGuestBankTransferPaymentDto } from './dtos/create-guest-bank-transfer-payment.dto';

/**
 * Public endpoints cho khách vãng lai (chưa đăng nhập, không có JWT) thanh toán online hoá đơn
 * đặt lịch qua PayOS và kiểm tra trạng thái thanh toán bằng cặp (invoiceId/paymentId + appointmentCode).
 */
@ApiTags('Payment - Guest Online Payment')
@Controller('payments/bank-transfer/guest')
export class GuestPaymentController {
  constructor(private readonly paymentService: PaymentService) {}

  @Post()
  @ApiOperation({
    summary: 'Khách vãng lai tạo link/QR thanh toán PayOS cho hoá đơn đặt lịch online (không cần JWT)',
  })
  createGuestBankTransfer(@Body() dto: CreateGuestBankTransferPaymentDto) {
    return this.paymentService.createGuestBankTransferPayment(dto);
  }

  @Get(':id')
  @ApiQuery({ name: 'appointmentCode', required: true, example: 'LH202612210001' })
  @ApiOperation({
    summary: 'Khách vãng lai kiểm tra trạng thái giao dịch PayOS (đồng bộ trực tiếp từ PayOS nếu đang pending)',
  })
  getGuestPayment(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('appointmentCode') appointmentCode: string,
  ) {
    return this.paymentService.getGuestPaymentById(id, appointmentCode);
  }
}
