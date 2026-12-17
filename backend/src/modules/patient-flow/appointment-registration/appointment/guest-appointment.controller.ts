import { Body, Controller, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { paymentProofUploadConfig } from '../../../../common/configs/upload.config';
import { GuestAppointmentService } from './guest-appointment.service';
import { StuckPaymentService } from './stuck-payment.service';
import { GuestBookingDto } from './dto/guest-booking.dto';
import { GuestPaymentQrDto } from './dto/guest-payment-qr.dto';
import { UploadPaymentProofDto } from './dto/upload-payment-proof.dto';

// Đặt lịch cho khách vãng lai (chưa có tài khoản) — KHÔNG gắn JwtAuthGuard, ai cũng gọi được.
// Flow: đặt lịch (pending, chưa giữ chỗ) -> trả QR -> tiền về thì tự 'confirmed' + gửi mail giấy hẹn.
@ApiTags('Guest Appointment')
@Controller('appointments/guest')
export class GuestAppointmentController {
  constructor(
    private readonly guestAppointmentService: GuestAppointmentService,
    private readonly stuckPaymentService: StuckPaymentService,
  ) {}

  @Post()
  @ApiOperation({
    summary: 'Đặt lịch trả trước: trả lịch pending, invoice, QR PayOS (hoặc QR tĩnh) và accessToken',
  })
  book(@Body() dto: GuestBookingDto) {
    return this.guestAppointmentService.book(dto);
  }

  @Post('payment-qr')
  @ApiOperation({ summary: 'Tạo lại QR thanh toán bằng accessToken (còn chỗ và còn hơn 1 tiếng)' })
  paymentQr(@Body() dto: GuestPaymentQrDto) {
    return this.guestAppointmentService.regeneratePaymentQr(dto.token);
  }

  @Post('payment-status')
  @ApiOperation({
    summary: 'Kiểm tra & đồng bộ chủ động trạng thái thanh toán từ PayOS cho Guest bằng accessToken',
  })
  paymentStatus(@Body() dto: GuestPaymentQrDto) {
    return this.guestAppointmentService.getPaymentStatus(dto.token);
  }

  @Post('payment-proof')
  @UseInterceptors(FileInterceptor('file', paymentProofUploadConfig))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['token', 'file'],
      properties: {
        token: { type: 'string', description: 'accessToken ký HMAC nhận được khi đặt lịch' },
        reason: { type: 'string', description: 'Ghi chú / lý do chuyển khoản kẹt (tối đa 500 ký tự)' },
        file: { type: 'string', format: 'binary', description: 'Ảnh chứng từ chuyển khoản (JPEG, PNG, WebP <= 5MB)' },
      },
    },
  })
  @ApiOperation({
    summary: 'Upload ảnh chứng từ chuyển khoản bằng accessToken (cho phép upload lại tới khi lễ tân duyệt)',
  })
  uploadPaymentProof(
    @Body() dto: UploadPaymentProofDto,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.stuckPaymentService.uploadPaymentProof(dto, file);
  }
}
