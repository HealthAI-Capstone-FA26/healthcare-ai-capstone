import {
    Body,
    Controller,
    Delete,
    Get,
    Param,
    ParseUUIDPipe,
    Patch,
    Post,
    Put,
    Query,
    UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { ActorRolesGuard } from '../../../../common/guards/actor-roles.guard';
import { AllowActorRoles } from '../../../../common/decorators/actor-roles.decorator';
import { CurrentUser } from '../../../../common/decorators/current-user.decorator';
import { ACTOR_ROLE } from '../../../../common/constants/actor-role.constant';
import { InitialDiagnosisService } from './initial-diagnosis.service';
import { CreateInitialDiagnosisDto } from './dto/create-initial-diagnosis.dto';
import { UpdateInitialDiagnosisDto } from './dto/update-initial-diagnosis.dto';
import { FindDiagnosesQueryDto } from './dto/find-diagnoses-query.dto';
import { ReplaceInitialDiagnosesDto } from './dto/replace-initial-diagnoses.dto';
import { PermissionsGuard } from '../../../../common/guards/permissions.guard';
import { RequirePermissions } from '../../../../common/decorators/permissions.decorator';
import { Action, Resource, Scope } from '../../../../common/constants/permissions.dictionary';

/**
 * SE02 — Chẩn đoán ban đầu. Route giữ nguyên `/diagnoses` vì Diagnosis là bảng dùng chung toàn vòng đời
 * lượt khám: GET mặc định trả cả initial/differential/final trừ khi lọc theo diagnosisType.
 */
@ApiTags('Doctor Examination - Initial Diagnosis')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, ActorRolesGuard, PermissionsGuard)
@AllowActorRoles(ACTOR_ROLE.DOCTOR, ACTOR_ROLE.NURSE, ACTOR_ROLE.ADMIN)
@Controller('doctor-examination/encounters/:encounterId/diagnoses')
export class InitialDiagnosisController {
    constructor(private readonly initialDiagnosisService: InitialDiagnosisService) { }

    @Post()
    @RequirePermissions(`${Resource.CONDITION}:${Action.CREATE}:${Scope.GROUP}`)
    @AllowActorRoles(ACTOR_ROLE.DOCTOR)
    @ApiOperation({
        summary: 'Ghi nhận chẩn đoán ban đầu (initial) hoặc chẩn đoán phân biệt (differential)',
        description:
            'Cần có chẩn đoán initial trước khi chỉ định cận lâm sàng. 409 nếu trùng (cùng mã ICD-10 + loại) trong lượt khám.',
    })
    @ApiParam({ name: 'encounterId', format: 'uuid' })
    create(
        @Param('encounterId', ParseUUIDPipe) encounterId: string,
        @Body() dto: CreateInitialDiagnosisDto,
        @CurrentUser('userId') currentUserId: string,
    ) {
        return this.initialDiagnosisService.create(encounterId, dto, currentUserId);
    }

    @Put()
    @RequirePermissions(`${Resource.CONDITION}:${Action.UPDATE}:${Scope.GROUP}`)
    @AllowActorRoles(ACTOR_ROLE.DOCTOR)
    @ApiOperation({
        summary: 'Lưu 1 ICD chính + các ICD phụ của chẩn đoán ban đầu (ghi đè trọn bộ)',
        description: '409 nếu phiếu khám đã hoàn tất, hoặc bỏ mã đã dùng cho chỉ định/đơn thuốc.',
    })
    @ApiParam({ name: 'encounterId', format: 'uuid' })
    replace(
        @Param('encounterId', ParseUUIDPipe) encounterId: string,
        @Body() dto: ReplaceInitialDiagnosesDto,
        @CurrentUser('userId') currentUserId: string,
    ) {
        return this.initialDiagnosisService.replace(encounterId, dto, currentUserId);
    }

    @Get()
    @RequirePermissions(`${Resource.CONDITION}:${Action.READ}:${Scope.GROUP}`)
    @ApiOperation({ summary: 'Danh sách chẩn đoán của 1 lượt khám (mặc định gồm mọi loại)' })
    @ApiParam({ name: 'encounterId', format: 'uuid' })
    @ApiOkResponse({ description: 'Danh sách chẩn đoán, mới nhất trước.' })
    findByEncounterId(
        @Param('encounterId', ParseUUIDPipe) encounterId: string,
        @Query() query: FindDiagnosesQueryDto,
    ) {
        return this.initialDiagnosisService.findByEncounterId(encounterId, query);
    }

    @Patch(':diagnosisId')
    @RequirePermissions(`${Resource.CONDITION}:${Action.UPDATE}:${Scope.GROUP}`)
    @AllowActorRoles(ACTOR_ROLE.DOCTOR)
    @ApiOperation({ summary: 'Sửa tên / ghi chú / đặt làm chẩn đoán chính (không áp dụng cho chẩn đoán final)' })
    @ApiParam({ name: 'encounterId', format: 'uuid' })
    @ApiParam({ name: 'diagnosisId', format: 'uuid' })
    update(
        @Param('encounterId', ParseUUIDPipe) encounterId: string,
        @Param('diagnosisId', ParseUUIDPipe) diagnosisId: string,
        @Body() dto: UpdateInitialDiagnosisDto,
        @CurrentUser('userId') currentUserId: string,
    ) {
        return this.initialDiagnosisService.update(encounterId, diagnosisId, dto, currentUserId);
    }

    @Delete(':diagnosisId')
    @RequirePermissions(`${Resource.CONDITION}:${Action.DELETE}:${Scope.GROUP}`)
    @AllowActorRoles(ACTOR_ROLE.DOCTOR)
    @ApiOperation({
        summary: 'Xoá chẩn đoán nhập nhầm',
        description: '409 nếu đã là căn cứ của chỉ định cận lâm sàng; 400 nếu là chẩn đoán final.',
    })
    @ApiParam({ name: 'encounterId', format: 'uuid' })
    @ApiParam({ name: 'diagnosisId', format: 'uuid' })
    remove(
        @Param('encounterId', ParseUUIDPipe) encounterId: string,
        @Param('diagnosisId', ParseUUIDPipe) diagnosisId: string,
        @CurrentUser('userId') currentUserId: string,
    ) {
        return this.initialDiagnosisService.remove(encounterId, diagnosisId, currentUserId);
    }
}
