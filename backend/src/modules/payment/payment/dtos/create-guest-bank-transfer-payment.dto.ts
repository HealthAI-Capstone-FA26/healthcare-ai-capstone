import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsUUID, MaxLength } from 'class-validator';

export class CreateGuestBankTransferPaymentDto {
  @ApiProperty({ description: 'ID hoá đơn nhận được sau bước POST /appointments/guest/verify-otp' })
  @IsUUID()
  invoiceId: string;

  @ApiProperty({
    example: 'LH202612210001',
    description: 'Mã lịch hẹn của khách vãng lai để xác thực quyền tạo link thanh toán',
  })
  @IsString()
  @MaxLength(20)
  appointmentCode: string;
}
