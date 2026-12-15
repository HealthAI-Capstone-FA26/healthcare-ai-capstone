import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEnum, IsOptional, IsString, IsUUID, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { CreatePatientDto } from '../../patient/dto/create-patient.dto';
import { AppointmentPriority } from '../../appointment/dto/create-appointment.dto';

export class ServeQueueTicketDto {
  // Bắt buộc với ticket walk-in (at_hospital): lễ tân chọn bác sĩ trong danh sách
  // GET /queue-tickets/:id/available-doctors của khung giờ trên vé. Ticket đã gắn appointment (vé cũ) thì
  // service dùng bác sĩ trên appointment (xem QueueTicketService.done).
  @ApiPropertyOptional({ description: 'Bác sĩ trong danh sách available-doctors của vé (bắt buộc với vé walk-in)' })
  @IsOptional()
  @IsUUID()
  doctorId?: string;

  // ===== Chỉ dùng cho ticket at-hospital (bốc số trước, chưa có appointment) =====
  // Bắt buộc 1 trong 2: patientId (BN đã có hồ sơ) hoặc patient (BN mới, service tạo hồ sơ ngầm).
  @ApiPropertyOptional({ description: 'BN đã có hồ sơ — dùng thay cho `patient`' })
  @IsOptional()
  @IsUUID()
  patientId?: string;

  @ApiPropertyOptional({ type: CreatePatientDto, description: 'Thông tin BN mới — dùng thay cho `patientId`' })
  @IsOptional()
  @ValidateNested()
  @Type(() => CreatePatientDto)
  patient?: CreatePatientDto;

  @ApiPropertyOptional({ example: 'Đau bụng 2 ngày' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reasonForVisit?: string;

  @ApiPropertyOptional({ example: 'Đau bụng dữ dội kèm buồn nôn từ sáng đến giờ', description: 'Dùng làm reasonForVisit nếu reasonForVisit trống' })
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  symptoms?: string;

  @ApiPropertyOptional({ enum: AppointmentPriority, default: AppointmentPriority.NORMAL })
  @IsOptional()
  @IsEnum(AppointmentPriority)
  priority?: AppointmentPriority;
}
