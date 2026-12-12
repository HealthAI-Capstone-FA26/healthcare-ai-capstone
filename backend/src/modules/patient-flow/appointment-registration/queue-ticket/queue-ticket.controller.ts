import { Body, Controller, Get, Ip, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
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

  // [MỚI] Bước 1 luồng at-hospital: bốc số trước tại Kiosk public, chưa cần thông tin bệnh nhân / appointment.
  @Post('at-hospital')
  @ApiOperation({
    summary: 'Bốc số at-hospital (prefix B): chỉ đưa vào hàng đợi, chưa tạo patient/appointment/encounter',
  })
  issueAtHospital(@Ip() clientIp: string) {
    return this.queueTicketService.issueWalkInTicket(clientIp);
  }

  // [MỚI] Quầy bấm "Gọi số tiếp theo": server tự chọn vé đầu hàng (online ưu tiên, FIFO).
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

  @Patch(':id/done')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(`${Resource.QUEUE_TICKET}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({
    summary:
      'Kết thúc lượt gọi số: tạo/gắn Appointment, tạo ReceptionCheckin và lập invoice phí khám pending. Encounter chỉ tạo sau khi invoice examination fee được thanh toán',
  })
  done(@Param('id') id: string, @Body() dto: ServeQueueTicketDto, @CurrentUser() user: RequestUser) {
    return this.queueTicketService.done(id, dto, user);
  }
}