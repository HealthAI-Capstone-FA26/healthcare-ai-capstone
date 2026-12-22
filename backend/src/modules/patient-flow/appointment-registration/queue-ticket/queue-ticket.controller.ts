import { Body, Controller, Get, Ip, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../../../common/guards/permissions.guard';
import { RequirePermissions } from '../../../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../../../common/decorators/current-user.decorator';
import { Action, Resource, Scope } from '../../../../common/constants/permissions.dictionary';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import { QueueTicketService } from './queue-ticket.service';
import { FindQueueTicketsQueryDto } from './dto/find-queue-tickets-query.dto';
import { CallQueueTicketDto } from './dto/call-queue-ticket.dto';
import { ServeQueueTicketDto } from './dto/serve-queue-ticket.dto';
import { CancelQueueTicketDto } from './dto/cancel-queue-ticket.dto';
import { AllocateExtraSlotDto } from './dto/allocate-extra-slot.dto';
import { LockExtraSlotDto } from './dto/lock-extra-slot.dto';

@ApiTags('Queue Ticket')
@Controller('queue-tickets')
export class QueueTicketController {
  constructor(private readonly queueTicketService: QueueTicketService) { }

  @Get()
  @RequirePermissions(`${Resource.QUEUE_TICKET}:${Action.READ}:${Scope.GROUP}`)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @ApiOperation({ summary: 'Danh sách hàng đợi theo khoa/ngày/trạng thái, đã sắp theo thứ tự ưu tiên' })
  findMany(@Query() query: FindQueueTicketsQueryDto) {
    return this.queueTicketService.findMany(query);
  }

  @Get('slot-summary')
  @RequirePermissions(`${Resource.QUEUE_TICKET}:${Action.READ}:${Scope.GROUP}`)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @ApiQuery({
    name: 'date',
    required: false,
    example: '2026-12-17',
    description: 'Ngày cần xem (YYYY-MM-DD), mặc định là hôm nay theo giờ bệnh viện',
  })
  @ApiOperation({
    summary: 'Tổng hợp số lượng online / walk-in / extra (đã phân bổ & đã dùng) theo từng khung giờ trong ngày',
  })
  getSlotSummary(@Query('date') date?: string) {
    return this.queueTicketService.getSlotSummary(date);
  }

  @Post('extra-slots/allocate')
  @RequirePermissions('security-config:update:all')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @ApiOperation({
    summary: 'Admin phân bổ số chỗ extra walk-in cho 1 khung giờ trong ngày (tổng trong ngày <= extraSlotCapacity)',
  })
  allocateExtraSlot(@Body() dto: AllocateExtraSlotDto, @CurrentUser() user: RequestUser) {
    return this.queueTicketService.allocateExtraSlot(dto, user.userId);
  }

  @Patch('extra-slots/lock')
  @RequirePermissions('security-config:update:all')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @ApiOperation({
    summary: 'Admin khoá/mở khoá extra slot đã cấp cho 1 khung giờ (truyền startTime) hoặc toàn bộ khung trong ngày (bỏ trống startTime)',
  })
  lockExtraSlot(@Body() dto: LockExtraSlotDto, @CurrentUser() user: RequestUser) {
    return this.queueTicketService.lockExtraSlot(dto, user.userId);
  }

  @Get(':id/assigned-nurse')
  @RequirePermissions(`${Resource.QUEUE_TICKET}:${Action.READ}:${Scope.GROUP}`)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @ApiOperation({
    summary: 'Xem thông tin y tá triage đã được phân công cho 1 số thứ tự (QueueTicket)',
  })
  getAssignedNurse(@Param('id') id: string) {
    return this.queueTicketService.getAssignedNurse(id);
  }

  @Get(':id/assigned-doctor')
  @RequirePermissions(`${Resource.QUEUE_TICKET}:${Action.READ}:${Scope.GROUP}`)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @ApiOperation({
    summary: 'Xem thông tin bác sĩ đã được phân công cho 1 số thứ tự (QueueTicket)',
  })
  getAssignedDoctor(@Param('id') id: string) {
    return this.queueTicketService.getAssignedDoctor(id);
  }

  @Get(':id/available-doctors')
  @RequirePermissions(`${Resource.QUEUE_TICKET}:${Action.READ}:${Scope.GROUP}`)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @ApiOperation({
    summary:
      'Bác sĩ còn chỗ đúng khung giờ trên số thứ tự (để lễ tân chọn khi tiếp nhận); vé cũ không có khung giờ trả []',
  })
  getAvailableDoctors(@Param('id') id: string) {
    return this.queueTicketService.getAvailableDoctors(id);
  }

  // [MỚI] Bước 1 luồng at-hospital: bốc số trước tại Kiosk public, chưa cần thông tin bệnh nhân / appointment.
  @Post('at-hospital')
  @ApiOperation({
    summary:
      'Bốc số at-hospital (prefix B): giữ chỗ theo khung giờ hiện tại (hoặc khung sau nếu còn <= 15 phút), hết chỗ thì từ chối; chưa tạo patient/appointment/encounter',
  })
  issueAtHospital(@Ip() clientIp: string) {
    return this.queueTicketService.issueWalkInTicket(clientIp);
  }

  // [MỚI] Quầy bấm "Gọi số tiếp theo": server tự chọn vé đầu hàng (FIFO theo giờ cấp số).
  @Patch('call-next')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.QUEUE_TICKET}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({ summary: 'Gọi số tiếp theo ở đầu hàng đợi (chỉ reception staff)' })
  callNext(@Body() dto: CallQueueTicketDto) {
    return this.queueTicketService.callNext(dto);
  }

  @Patch(':id/call')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.QUEUE_TICKET}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({ summary: 'Gọi số (chỉ reception staff)' })
  call(@Param('id') id: string, @Body() dto: CallQueueTicketDto) {
    return this.queueTicketService.call(id, dto);
  }

  @Patch(':id/cancel')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.QUEUE_TICKET}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({ summary: 'Huỷ số thứ tự đang chờ/đã gọi, bắt buộc lý do (chỉ reception staff); chỗ của khung tự được trả' })
  cancel(@Param('id') id: string, @Body() dto: CancelQueueTicketDto, @CurrentUser() user: RequestUser) {
    return this.queueTicketService.cancel(id, dto, user);
  }

  @Patch(':id/skip')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.QUEUE_TICKET}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({ summary: 'Bỏ số (người được gọi không đến) với số đang chờ/đã gọi (chỉ reception staff); chỗ của khung tự được trả' })
  skip(@Param('id') id: string, @CurrentUser() user: RequestUser) {
    return this.queueTicketService.skip(id, user);
  }

  @Patch(':id/done')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.QUEUE_TICKET}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({
    summary:
      'Kết thúc lượt gọi số: chọn bác sĩ trong available-doctors, giữ chỗ slot, tạo Appointment walk-in, tạo ReceptionCheckin và lập invoice phí khám pending. Encounter chỉ tạo sau khi invoice examination fee được thanh toán',
  })
  done(@Param('id') id: string, @Body() dto: ServeQueueTicketDto, @CurrentUser() user: RequestUser) {
    return this.queueTicketService.done(id, dto, user);
  }
}
