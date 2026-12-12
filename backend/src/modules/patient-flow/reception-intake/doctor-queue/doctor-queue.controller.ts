import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../../../common/guards/permissions.guard';
import { RequirePermissions } from '../../../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../../../common/decorators/current-user.decorator';
import { Action, Resource, Scope } from '../../../../common/constants/permissions.dictionary';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import { DoctorQueueService } from './doctor-queue.service';
import { FindDoctorQueueQueryDto } from './dto/find-doctor-queue-query.dto';

@ApiTags('Doctor Queue')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('doctor-queue')
export class DoctorQueueController {
  constructor(private readonly doctorQueueService: DoctorQueueService) {}

  @Get()
  @RequirePermissions(`${Resource.DOCTOR_QUEUE_ENTRY}:${Action.READ}:${Scope.GROUP}`)
  @ApiOperation({
    summary: 'Danh sách hàng đợi bác sĩ theo ngày/trạng thái/doctorId',
  })
  findMany(@Query() query: FindDoctorQueueQueryDto) {
    return this.doctorQueueService.findMany(query);
  }

  @Get('my')
  @RequirePermissions(`${Resource.DOCTOR_QUEUE_ENTRY}:${Action.READ}:${Scope.GROUP}`)
  @ApiOperation({
    summary: 'Danh sách bệnh nhân trong hàng đợi bác sĩ được phân công cho chính bác sĩ đang đăng nhập',
  })
  findMyQueue(@CurrentUser() user: RequestUser, @Query() query: FindDoctorQueueQueryDto) {
    return this.doctorQueueService.findMyQueue(user.userId, {
      date: query.date,
      status: query.status,
    });
  }
}
