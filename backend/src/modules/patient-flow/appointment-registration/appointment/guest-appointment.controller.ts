import { BadRequestException, Body, Controller, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { paymentProofUploadConfig } from '../../../../common/configs/upload.config';
import { GuestAppointmentService } from './guest-appointment.service';
import { StuckPaymentService } from './stuck-payment.service';
import { GuestBookingDto } from './dto/guest-booking.dto';
import { GuestVerifyOtpDto } from './dto/guest-verify-otp.dto';
import { GuestPaymentQrDto } from './dto/guest-payment-qr.dto';
import { UploadPaymentProofDto } from './dto/upload-payment-proof.dto';

// Đặt lịch cho khách vãng lai (chưa có tài khoản) — KHÔNG gắn JwtAuthGuard, ai cũng gọi được.
// Flow: request-otp (nhập thông tin đặt lịch + email nhận OTP) -> verify-otp (xác thực OTP -> tạo lịch pending,
// invoice, QR PayOS và accessToken) -> tiền về thì tự 'confirmed' + gửi mail giấy hẹn.
@ApiTags('Guest Appointment')
@Controller('appointments/guest')
export class GuestAppointmentController {
  constructor(
    private readonly guestAppointmentService: GuestAppointmentService,
    private readonly stuckPaymentService: StuckPaymentService,
  ) {}

  @Post('request-otp')
  @ApiOperation({
    summary:
      'Bước 1: Khách vãng lai nhập thông tin đặt lịch + email để nhận mã OTP xác thực qua email',
  })
  requestOtp(@Body() dto: GuestBookingDto) {
    return this.guestAppointmentService.requestOtp(dto);
  }

  @Post('verify-otp')
  @ApiOperation({
    summary:
      'Bước 2: Nhập OTP để xác nhận — verify đúng sẽ tạo lịch pending, invoice, QR PayOS và accessToken',
  })
  verifyOtp(@Body() dto: GuestVerifyOtpDto) {
    return this.guestAppointmentService.verifyOtp(dto);
  }

  @Post()
  @ApiOperation({
    summary: 'Đã ngưng đặt trực tiếp — khách vãng lai bắt buộc xác thực OTP qua email (request-otp -> verify-otp)',
  })
  book(@Body() _dto: GuestBookingDto) {
    throw new BadRequestException(
      'Đặt lịch online cho khách vãng lai yêu cầu xác thực OTP qua email. Vui lòng gọi POST /appointments/guest/request-otp rồi POST /appointments/guest/verify-otp',
    );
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
