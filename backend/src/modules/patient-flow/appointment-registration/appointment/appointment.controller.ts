import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../../../common/guards/permissions.guard';
import { RequirePermissions } from '../../../../common/decorators/permissions.decorator';
import { Action, Resource, Scope } from '../../../../common/constants/permissions.dictionary';
import { CurrentUser } from '../../../../common/decorators/current-user.decorator';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import { AppointmentService } from './appointment.service';
import { AppointmentCheckInService } from './appointment-check-in.service';
import { StuckPaymentService } from './stuck-payment.service';
import { CreateAppointmentDto } from './dto/create-appointment.dto';
import { FindAppointmentsQueryDto } from './dto/find-appointments-query.dto';
import { CancelAppointmentDto } from './dto/cancel-appointment.dto';
import { RescheduleAppointmentDto } from './dto/reschedule-appointment.dto';
import { SaveIntakeDraftDto } from './dto/save-intake-draft.dto';
import { CheckInAppointmentDto } from './dto/check-in-appointment.dto';
import { ChangeStuckPaymentSlotDto } from './dto/change-stuck-payment-slot.dto';
import { RejectStuckPaymentDto } from './dto/reject-stuck-payment.dto';
import { CreatePatientDto } from '../patient/dto/create-patient.dto';

@ApiTags('Appointment')
@ApiBearerAuth()
@Controller('appointments')
export class AppointmentController {
  constructor(
    private readonly appointmentService: AppointmentService,
    private readonly appointmentCheckInService: AppointmentCheckInService,
    private readonly stuckPaymentService: StuckPaymentService,
  ) { }

  @Post()
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.CREATE}:${Scope.OWN}`)
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @ApiOperation({ summary: 'Đặt lịch online qua 1 slot còn trống và tạo hoá đơn phí khám để thanh toán online' })
  create(@Body() dto: CreateAppointmentDto, @CurrentUser() user: RequestUser) {
    return this.appointmentService.createOnline(dto, user);
  }

  @Get()
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.READ}:${Scope.OWN}`)
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @ApiOperation({ summary: 'Danh sách lịch hẹn, lọc theo patientId/status/khoảng ngày' })
  findMany(@Query() query: FindAppointmentsQueryDto, @CurrentUser() user: RequestUser) {
    return this.appointmentService.findMany(query, user);
  }

  @Get('stuck-payments')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({
    summary: 'Danh sách lịch online bị kẹt thanh toán chờ lễ tân duyệt (có ảnh chứng từ hoặc có Payment success chưa giữ chỗ)',
  })
  listStuckPayments() {
    return this.stuckPaymentService.listStuckPayments();
  }

  @Post(':id/stuck-payment/confirm')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({
    summary: 'Lễ tân xác nhận thanh toán kẹt giữ nguyên slot cũ (chặn nếu slot đã qua hoặc hết chỗ)',
  })
  confirmStuckPayment(@Param('id') id: string, @CurrentUser() user: RequestUser) {
    return this.stuckPaymentService.confirmStuckPayment(id, user);
  }

  @Post(':id/stuck-payment/change-slot')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({
    summary: 'Lễ tân đổi sang slot mới còn chỗ và xác nhận thanh toán kẹt (kể cả lịch bị cron huỷ vì chưa trả trong 30 phút)',
  })
  changeStuckPaymentSlot(
    @Param('id') id: string,
    @Body() dto: ChangeStuckPaymentSlotDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.stuckPaymentService.changeSlotAndConfirm(id, dto, user);
  }

  @Post(':id/stuck-payment/reject')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({
    summary: 'Lễ tân từ chối chứng từ thanh toán kẹt (bắt buộc có lý do, đặt cancelled và rời danh sách chờ duyệt)',
  })
  rejectStuckPayment(
    @Param('id') id: string,
    @Body() dto: RejectStuckPaymentDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.stuckPaymentService.rejectStuckPayment(id, dto, user);
  }

  @Post(':id/payment-qr')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.UPDATE}:${Scope.OWN}`)
  @ApiOperation({
    summary: 'Tạo lại QR thanh toán PayOS (hạn 10 phút) cho lịch online đang chờ thanh toán trong vòng 30 phút',
  })
  regeneratePaymentQr(@Param('id') id: string, @CurrentUser() user: RequestUser) {
    return this.appointmentService.regeneratePaymentQr(id, user);
  }

  @Post(':id/create-patient')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({
    summary: 'Tạo hồ sơ bệnh nhân mới và gắn vào lịch hẹn (khi đối chiếu không trùng hồ sơ gợi ý)',
  })
  createPatientForAppointment(@Param('id') id: string, @Body() dto: CreatePatientDto) {
    return this.appointmentService.createPatientForAppointment(id, dto);
  }

  @Get(':id/visit-summary')
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.READ}:${Scope.OWN}`)
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @ApiOperation({
    summary: 'Tổng hợp kết quả khám sau khi hoàn thành (sinh hiệu, chẩn đoán, cận lâm sàng, tư vấn, đơn thuốc đã ký)',
  })
  getVisitSummary(@Param('id') id: string, @CurrentUser() user: RequestUser) {
    return this.appointmentService.getVisitSummary(id, user);
  }

  @Get(':id')
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.READ}:${Scope.OWN}`)
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @ApiOperation({ summary: 'Xem chi tiết 1 lịch hẹn' })
  findOne(@Param('id') id: string, @CurrentUser() user: RequestUser) {
    return this.appointmentService.findById(id, user);
  }

  // Nhóm transition thuộc quầy lễ tân: appointment:update:all
  @Patch(':id/confirm')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({ summary: 'Reception xác nhận lịch hẹn (pending -> confirmed)' })
  confirm(@Param('id') id: string) {
    return this.appointmentService.confirm(id);
  }

  @Patch(':id/check-in')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({
    summary:
      'Check-in tại quầy cho lịch online (đã trả tiền -> tạo Encounter + đưa thẳng vào hàng đợi triage) hoặc lịch tái khám (pending -> confirmed + lập hoá đơn tại quầy)',
  })
  checkIn(
    @Param('id') id: string,
    @Body() dto: CheckInAppointmentDto,
    @CurrentUser() user: RequestUser,
    @Req() req: Request,
  ) {
    return this.appointmentCheckInService.checkIn(id, dto, user, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
  }

  @Patch(':id/no-show')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({ summary: 'Đánh dấu bệnh nhân không đến (-> no_show)' })
  markNoShow(@Param('id') id: string) {
    return this.appointmentService.markNoShow(id);
  }

  @Patch(':id/start')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({ summary: 'Reception bắt đầu lượt khám (checked_in -> in_progress)' })
  start(@Param('id') id: string) {
    return this.appointmentService.start(id);
  }

  @Patch(':id/complete')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({ summary: 'Reception hoàn tất lượt khám (in_progress -> completed)' })
  complete(@Param('id') id: string) {
    return this.appointmentService.complete(id);
  }

  @Patch(':id/cancel')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.UPDATE}:${Scope.OWN}`)
  @ApiOperation({ summary: 'Huỷ lịch hẹn (chỉ cho phép từ pending/confirmed)' })
  cancel(
    @Param('id') id: string,
    @Body() dto: CancelAppointmentDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.appointmentService.cancel(id, dto, user);
  }

  @Patch(':id/intake-draft')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({
    summary: 'Lưu hoặc xóa nháp dữ liệu tiếp đón tại quầy (đồng bộ giữa máy Lễ tân và máy Thu ngân)',
  })
  saveIntakeDraft(@Param('id') id: string, @Body() dto: SaveIntakeDraftDto) {
    return this.appointmentService.saveIntakeDraft(id, dto.intakeData ?? null);
  }

  @Patch(':id/reschedule')
  @RequirePermissions(`${Resource.APPOINTMENT}:${Action.UPDATE}:${Scope.OWN}`)
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @ApiOperation({ summary: 'Bệnh nhân đổi ngày/giờ tái khám (chọn slot mới hoặc nhập ngày khác)' })
  reschedule(
    @Param('id') id: string,
    @Body() dto: RescheduleAppointmentDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.appointmentService.rescheduleFollowUp(id, dto, user);
  }
}
