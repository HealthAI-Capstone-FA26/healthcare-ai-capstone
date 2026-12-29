import { Body, Controller, Get, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { ActorRolesGuard } from '../../../../common/guards/actor-roles.guard';
import { AllowActorRoles } from '../../../../common/decorators/actor-roles.decorator';
import { CurrentUser } from '../../../../common/decorators/current-user.decorator';
import { ACTOR_ROLE } from '../../../../common/constants/actor-role.constant';
import { ClinicalExaminationService } from './clinical-examination.service';
import { UpsertClinicalExaminationDto } from './dto/upsert-clinical-examination.dto';
import { PermissionsGuard } from '../../../../common/guards/permissions.guard';
import { RequirePermissions } from '../../../../common/decorators/permissions.decorator';
import { Action, Resource, Scope } from '../../../../common/constants/permissions.dictionary';

/**
 * SE02 — Phiếu thăm khám lâm sàng tim mạch (tư thế → nhìn → sờ → gõ → nghe → nhận định).
 */
@ApiTags('Doctor Examination - Clinical Examination')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, ActorRolesGuard, PermissionsGuard)
@AllowActorRoles(ACTOR_ROLE.DOCTOR, ACTOR_ROLE.NURSE, ACTOR_ROLE.ADMIN)
@Controller('doctor-examination/encounters/:encounterId')
export class ClinicalExaminationController {
    constructor(private readonly clinicalExaminationService: ClinicalExaminationService) { }

    @Post('start')
    @RequirePermissions(`${Resource.ENCOUNTER}:${Action.UPDATE}:${Scope.GROUP}`)
    @AllowActorRoles(ACTOR_ROLE.DOCTOR)
    @ApiOperation({
        summary: 'Bác sĩ bắt đầu khám (Encounter: waiting_for_doctor → in_progress, Appointment: checked_in → in_progress)',
        description:
            'Idempotent. Đồng bộ DoctorQueueEntry (in_progress + examStartedAt), Appointment (checked_in -> in_progress) và gán Encounter.doctorId nếu còn trống. ' +
            'Có thể bỏ qua: lưu phiếu khám / chẩn đoán lần đầu cũng tự bắt đầu khám.',
    })
    @ApiParam({ name: 'encounterId', format: 'uuid' })
    @ApiOkResponse({ description: '{ encounterId, status, doctorId, started } — started=false nếu đã bắt đầu từ trước.' })
    start(@Param('encounterId', ParseUUIDPipe) encounterId: string, @CurrentUser('userId') currentUserId: string) {
        return this.clinicalExaminationService.startExamination(encounterId, currentUserId);
    }

    @Post('pause')
    @RequirePermissions(`${Resource.ENCOUNTER}:${Action.UPDATE}:${Scope.GROUP}`)
    @AllowActorRoles(ACTOR_ROLE.DOCTOR)
    @ApiOperation({
        summary: 'Bác sĩ tạm dừng khám (DoctorQueueEntry: in_progress → paused) để khám bệnh nhân khác',
        description: 'Idempotent. Encounter giữ nguyên in_progress. Gọi POST .../start để tiếp tục.',
    })
    @ApiParam({ name: 'encounterId', format: 'uuid' })
    @ApiOkResponse({ description: '{ encounterId, queueStatus, paused } — paused=false nếu đã tạm dừng từ trước.' })
    pause(@Param('encounterId', ParseUUIDPipe) encounterId: string, @CurrentUser('userId') currentUserId: string) {
        return this.clinicalExaminationService.pauseExamination(encounterId, currentUserId);
    }

    @Post('clinical-examination')
    @RequirePermissions(`${Resource.ENCOUNTER}:${Action.UPDATE}:${Scope.GROUP}`)
    @AllowActorRoles(ACTOR_ROLE.DOCTOR)
    @ApiOperation({
        summary: 'Ghi nhận (hoặc cập nhật / lưu nháp) phiếu thăm khám lâm sàng cho 1 lượt khám',
        description:
            "Chỉ bác sĩ phụ trách lượt khám. Gửi `structured` theo checkbox của phiếu (nhìn/sờ/gõ/nghe/nhận định) và/hoặc " +
            "ghi chú tự do. Mục gửi lên ghi đè nguyên mục, mục không gửi giữ nguyên. Lượt khám 'waiting_for_doctor' " +
            "sẽ tự chuyển 'in_progress'.",
    })
    @ApiParam({ name: 'encounterId', format: 'uuid' })
    upsert(
        @Param('encounterId', ParseUUIDPipe) encounterId: string,
        @Body() dto: UpsertClinicalExaminationDto,
        @CurrentUser('userId') currentUserId: string,
    ) {
        return this.clinicalExaminationService.upsert(encounterId, dto, currentUserId);
    }

    @Post('clinical-examination/complete')
    @RequirePermissions(`${Resource.ENCOUNTER}:${Action.UPDATE}:${Scope.GROUP}`)
    @AllowActorRoles(ACTOR_ROLE.DOCTOR)
    @ApiOperation({
        summary: 'Hoàn tất khám lâm sàng (draft → completed), sau đó không sửa được phiếu và chẩn đoán ban đầu',
        description: '400 nếu chưa lưu phiếu hoặc chưa có chẩn đoán chính; 409 nếu đã hoàn tất.',
    })
    @ApiParam({ name: 'encounterId', format: 'uuid' })
    complete(@Param('encounterId', ParseUUIDPipe) encounterId: string, @CurrentUser('userId') currentUserId: string) {
        return this.clinicalExaminationService.complete(encounterId, currentUserId);
    }

    @Get('clinical-examination')
    @RequirePermissions(`${Resource.ENCOUNTER}:${Action.READ}:${Scope.GROUP}`)
    @ApiOperation({
        summary: 'Xem phiếu thăm khám lâm sàng đã ghi nhận cho 1 lượt khám',
        description: '404 nếu chưa ghi nhận. Để dựng sẵn form nên gọi GET .../overview (trả clinicalExamination = null khi chưa có).',
    })
    @ApiParam({ name: 'encounterId', format: 'uuid' })
    findByEncounterId(@Param('encounterId', ParseUUIDPipe) encounterId: string) {
        return this.clinicalExaminationService.findByEncounterId(encounterId);
    }
}
