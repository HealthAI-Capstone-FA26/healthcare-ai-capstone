import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBadRequestResponse, ApiConflictResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../../../common/decorators/current-user.decorator';
import { DiagnosisConclusionService } from './diagnosis-conclusion.service';
import { CreateDiagnosisConclusionDto } from './dto/create-diagnosis-conclusion.dto';
import { UpdateDiagnosisConclusionDto } from './dto/update-diagnosis-conclusion.dto';
import { FindFinalDiagnosesQueryDto } from './dto/find-final-diagnoses-query.dto';
import { PermissionsGuard } from '../../../../common/guards/permissions.guard';
import { RequirePermissions } from '../../../../common/decorators/permissions.decorator';
import { Action, Resource, Scope } from '../../../../common/constants/permissions.dictionary';

/**
 * SE05, "Kết luận chuyên môn (Bác sĩ)". Chỉ DOCTOR được ghi (assert trong service); GET mặc định CHỈ gồm chẩn đoán
 * 'final' (khác SE02 — xem FindFinalDiagnosesQueryDto), vì Diagnosis là bảng dùng chung toàn vòng đời lượt khám.
 */
@ApiTags('Post-Test Consultation - Diagnosis Conclusion')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('post-test-consultation/encounters/:encounterId/diagnosis-conclusion')
export class DiagnosisConclusionController {
    constructor(private readonly diagnosisConclusionService: DiagnosisConclusionService) { }

    @Post()
    @RequirePermissions(`${Resource.CONDITION}:${Action.CREATE}:${Scope.GROUP}`)
    @ApiOperation({
        summary: 'Ghi nhận 1 chẩn đoán chính thức (diagnosisType=final) cho lượt khám',
        description:
            "Chỉ khi lượt khám đang 'awaiting_review' (mọi cận lâm sàng đã hoàn tất). Chẩn đoán final đầu tiên tự là " +
            'primary nếu không chỉ định; đặt isPrimary=true sẽ hạ primary cũ. Không cho trùng mã ICD-10 trong cùng lượt khám.',
    })
    @ApiParam({ name: 'encounterId', format: 'uuid' })
    @ApiBadRequestResponse({ description: "Lượt khám chưa 'awaiting_review', hoặc mã ICD-10 không hợp lệ/ngưng dùng." })
    @ApiConflictResponse({ description: 'Đã có chẩn đoán chính thức cùng mã ICD-10.' })
    create(
        @Param('encounterId') encounterId: string,
        @Body() dto: CreateDiagnosisConclusionDto,
        @CurrentUser('userId') currentUserId: string,
    ) {
        return this.diagnosisConclusionService.create(encounterId, dto, currentUserId);
    }

    @Patch(':diagnosisId')
    @RequirePermissions(`${Resource.CONDITION}:${Action.UPDATE}:${Scope.GROUP}`)
    @ApiOperation({
        summary: 'Cập nhật chẩn đoán chính thức (diagnosisType=final) đã ghi nhận',
        description:
            "Chỉ cho phép cập nhật khi lượt khám đang ở trạng thái 'awaiting_review'. Có thể sửa ghi chú, tên chẩn đoán, " +
            'cờ isPrimary hoặc đổi sang mã ICD-10 khác (không trùng mã final đã có trong lượt khám).',
    })
    @ApiParam({ name: 'encounterId', format: 'uuid' })
    @ApiParam({ name: 'diagnosisId', format: 'uuid' })
    @ApiOkResponse({ description: 'Chẩn đoán chính thức sau khi cập nhật.' })
    @ApiBadRequestResponse({ description: "Lượt khám chưa 'awaiting_review', hoặc mã ICD-10 không hợp lệ/ngưng dùng." })
    @ApiNotFoundResponse({ description: 'Không tìm thấy chẩn đoán chính thức cần cập nhật.' })
    @ApiConflictResponse({ description: 'Mã ICD-10 mới bị trùng với chẩn đoán chính thức khác trong cùng lượt khám.' })
    update(
        @Param('encounterId') encounterId: string,
        @Param('diagnosisId') diagnosisId: string,
        @Body() dto: UpdateDiagnosisConclusionDto,
        @CurrentUser('userId') currentUserId: string,
    ) {
        return this.diagnosisConclusionService.update(encounterId, diagnosisId, dto, currentUserId);
    }

    @Get()
    @RequirePermissions(`${Resource.CONDITION}:${Action.READ}:${Scope.GROUP}`)
    @ApiOperation({ summary: "Danh sách chẩn đoán của 1 lượt khám — mặc định chỉ chẩn đoán 'final'" })
    @ApiParam({ name: 'encounterId', format: 'uuid' })
    @ApiOkResponse({ description: 'Danh sách chẩn đoán, mới nhất trước.' })
    findByEncounterId(@Param('encounterId') encounterId: string, @Query() query: FindFinalDiagnosesQueryDto) {
        return this.diagnosisConclusionService.findByEncounterId(encounterId, query);
    }
}
