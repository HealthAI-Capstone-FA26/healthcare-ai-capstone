import { Body, Controller, Get, Param, Patch, Post, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
    ApiBadRequestResponse,
    ApiBearerAuth,
    ApiBody,
    ApiConflictResponse,
    ApiConsumes,
    ApiCreatedResponse,
    ApiForbiddenResponse,
    ApiNotFoundResponse,
    ApiOkResponse,
    ApiOperation,
    ApiParam,
    ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { EcgRecordingService } from './ecg-recording.service';
import { CreateEcgRecordingDto } from './dto/create-ecg-recording.dto';
import { ecgUploadConfig } from './ecg-upload.config';
import { PermissionsGuard } from '../../../common/guards/permissions.guard';
import { RequirePermissions } from '../../../common/decorators/permissions.decorator';
import { Action, Resource, Scope } from '../../../common/constants/permissions.dictionary';

/** SE04 — Bản ghi ECG. Toàn bộ route yêu cầu đăng nhập; ghi/huỷ chỉ LAB_STAFF phụ trách nhiệm vụ. */
@ApiTags('ECG Recordings')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller()
export class EcgRecordingController {
    constructor(private readonly ecgRecordingService: EcgRecordingService) {}

    @Post('lab-tasks/:taskId/ecg-recordings')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.CREATE}:${Scope.GROUP}`)
    @UseInterceptors(FileInterceptor('file', ecgUploadConfig))
    @ApiConsumes('multipart/form-data')
    @ApiOperation({
        summary: 'Tải bản ghi ECG (file upload) cho 1 nhiệm vụ ECG',
        description:
            "Nhiệm vụ phải là ECG, 'in_progress' và do bạn phụ trách. Tệp tối đa 50MB. Định dạng suy ra theo đuôi tệp; " +
            'bản ghi cố định 2 đạo trình I, II, 1 Hz và tự động phân tích AI.',
    })
    @ApiParam({ name: 'taskId', format: 'uuid' })
    @ApiBody({
        schema: {
            type: 'object',
            required: ['file'],
            properties: {
                file: { type: 'string', format: 'binary' },
                durationMs: { type: 'integer' },
            },
        },
    })
    @ApiCreatedResponse({ description: 'Bản ghi ECG đã lưu (status completed).' })
    @ApiBadRequestResponse({ description: 'Sai định dạng/metadata, không phải nhiệm vụ ECG, hoặc task chưa in_progress.' })
    @ApiForbiddenResponse({ description: 'Chưa thanh toán, không phải LAB_STAFF, hoặc task do KTV khác phụ trách.' })
    @ApiConflictResponse({ description: 'Tệp trùng (cùng checksum) đã tải cho nhiệm vụ này.' })
    async upload(
        @Param('taskId') taskId: string,
        @Body() dto: CreateEcgRecordingDto,
        @UploadedFile() file: Express.Multer.File | undefined,
        @CurrentUser('userId') userId: string,
    ) {
        return this.ecgRecordingService.createFromFile(taskId, dto, file, userId);
    }

    @Get('lab-tasks/:taskId/ecg-recordings')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.READ}:${Scope.GROUP}`)
    @ApiOperation({ summary: 'Danh sách bản ghi ECG của 1 nhiệm vụ (kèm tóm tắt phân tích hiện hành)' })
    @ApiParam({ name: 'taskId', format: 'uuid' })
    @ApiOkResponse({ description: 'Danh sách bản ghi, mới nhất trước.' })
    async listByTask(@Param('taskId') taskId: string) {
        return this.ecgRecordingService.listByTask(taskId);
    }

    @Get('ecg-recordings/:id')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.READ}:${Scope.GROUP}`)
    @ApiOperation({ summary: 'Chi tiết bản ghi ECG', description: 'Kèm mọi lần phân tích AI (mới nhất trước) và các sự kiện bất thường.' })
    @ApiParam({ name: 'id', format: 'uuid' })
    @ApiNotFoundResponse({ description: 'Không tìm thấy bản ghi.' })
    async detail(@Param('id') id: string) {
        return this.ecgRecordingService.getById(id);
    }

    @Get('ecg-recordings/:id/signal-url')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.READ}:${Scope.GROUP}`)
    @ApiOperation({ summary: 'URL tạm (10 phút) để tải/hiển thị tín hiệu gốc' })
    @ApiParam({ name: 'id', format: 'uuid' })
    async signalUrl(@Param('id') id: string) {
        return this.ecgRecordingService.getSignalUrl(id);
    }

    @Get('ecg-recordings/:id/ground-truth-url')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.READ}:${Scope.GROUP}`)
    @ApiOperation({ summary: 'URL tạm để tải ground-truth labels của dataset ECG nếu object tồn tại' })
    @ApiParam({ name: 'id', format: 'uuid' })
    @ApiNotFoundResponse({ description: 'Bản ghi không gắn dataset ECG_A..F hoặc labels chưa có trên storage.' })
    async groundTruthUrl(@Param('id') id: string) {
        return this.ecgRecordingService.getGroundTruthUrl(id);
    }

    @Patch('ecg-recordings/:id/cancel')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.UPDATE}:${Scope.GROUP}`)
    @ApiOperation({ summary: 'Huỷ bản ghi tải nhầm (chỉ khi nhiệm vụ còn in_progress)' })
    @ApiParam({ name: 'id', format: 'uuid' })
    @ApiForbiddenResponse({ description: 'Không phải LAB_STAFF phụ trách nhiệm vụ.' })
    async cancel(@Param('id') id: string, @CurrentUser('userId') userId: string) {
        return this.ecgRecordingService.cancel(id, userId);
    }
}
