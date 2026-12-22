import { Injectable } from '@nestjs/common';
import { RedisService } from '../../../../redis/redis.service';
import { OtpRecordBase, OtpStore } from '../../../identity-access/auth/common/otp-store';
import { GuestBookingDto } from './dto/guest-booking.dto';

export interface GuestAppointmentOtpRecord extends OtpRecordBase {
  phoneNumber: string;
  email: string;
  appointmentData: GuestBookingDto;
}

// Key theo phoneNumber — 1 SĐT chỉ có tối đa 1 yêu cầu OTP đặt lịch đang chờ tại 1 thời điểm.
@Injectable()
export class GuestAppointmentOtpStore extends OtpStore<GuestAppointmentOtpRecord> {
  constructor(redis: RedisService) {
    super(redis, 'guest_appointment_otp:');
  }

  static id(phoneNumber: string): string {
    return phoneNumber;
  }
}
