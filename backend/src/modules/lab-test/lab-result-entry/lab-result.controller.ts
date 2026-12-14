import { Body, Controller, Delete, Get, Param, Patch, Post, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
    ApiBadRequestResponse,
    ApiBearerAuth,
    ApiBody,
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
import { LabResultService } from './lab-result.service';
import { SubmitLabResultDto } from './dtos/submit-lab-result.dto';
import { UpdateLabResultDto } from './dtos/update-lab-result.dto';
import { ReviewLabResultDto } from './dtos/review-lab-result.dto';
import { CompleteLabResultDto } from './dtos/complete-lab-result.dto';
import { SignLabResultDto } from './dtos/sign-lab-result.dto';
import {
    AddLabAttachmentDto,
    LAB_ATTACHMENT_FILE_TYPES,
    LAB_ATTACHMENT_ROLES,
} from './dtos/add-lab-attachment.dto';
import { diagnosticUploadConfig } from './diagnostic-upload.config';
import { PermissionsGuard } from '../../../common/guards/permissions.guard';
import { RequirePermissions } from '../../../common/decorators/permissions.decorator';
import { Action, Resource, Scope } from '../../../common/constants/permissions.dictionary';

/**
 * SE04 — Nhập & tra cứu kết quả cận lâm sàng (DiagnosticResult). Kỹ thuật viên nhập; bác sĩ có thể sửa/duyệt.
 * Kết quả tự thuộc EMR qua quan hệ DiagnosticResult -> DiagnosticTask -> DiagnosticOrderItem -> Encounter.
 *
 * AUTH: guard cấp class. Actor (enteredBy/reviewedBy/uploadedBy) LUÔN lấy từ JWT, vai trò assert trong service.
 */
@ApiTags('Lab Results (Diagnostic Results)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller()
export class LabResultController {
    constructor(private readonly labResultService: LabResultService) {}

    @Post('lab-tasks/:id/results')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.CREATE}:${Scope.GROUP}`)
    @ApiOperation({
        summary: 'Nhập kết quả cận lâm sàng cho 1 nhiệm vụ',
        description:
            "Nhiệm vụ phải 'in_progress' (đã thanh toán + đã tiếp nhận). Dữ liệu bắt buộc theo resultKind của dịch vụ: " +
            'parametric -> values; image_report -> findings/overallConclusion; waveform (ECG) -> findings hoặc đã có ' +
            "bản ghi ECG hoàn tất. Lưu xong task 'completed', Order/Encounter được tính lại, detection chạy nền. " +
            "NGOẠI LỆ image_report (siêu âm tim, X-quang ngực): chỉ lưu kết quả, task vẫn 'in_progress' — tải hình ảnh lên " +
            'rồi gọi POST /lab-results/:id/complete để hoàn tất. Người gọi phải là LAB_STAFF.',
    })
    @ApiParam({ name: 'id', description: 'ID nhiệm vụ (taskId)', format: 'uuid' })
    @ApiCreatedResponse({ description: 'Kết quả đã lưu.' })
    @ApiBadRequestResponse({ description: "Nhiệm vụ chưa 'in_progress', đã có kết quả, hoặc thiếu dữ liệu theo resultKind." })
    @ApiForbiddenResponse({ description: 'Chưa thanh toán hoặc người gọi không phải LAB_STAFF.' })
    async submit(
        @Param('id') taskId: string,
        @Body() dto: SubmitLabResultDto,
        @CurrentUser('userId') enteredByUserId: string,
    ) {
        return this.labResultService.submitResult(taskId, dto, enteredByUserId);
    }

    @Get('lab-tasks/:id/result')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.READ}:${Scope.GROUP}`)
    @ApiOperation({ summary: 'Kết quả của 1 nhiệm vụ' })
    @ApiParam({ name: 'id', description: 'ID nhiệm vụ (taskId)', format: 'uuid' })
    @ApiOkResponse({ description: 'Kết quả cận lâm sàng.' })
    @ApiNotFoundResponse({ description: 'Nhiệm vụ chưa có kết quả.' })
    async byLabTask(@Param('id') taskId: string) {
        return this.labResultService.getByLabTaskId(taskId);
    }

    @Get('lab-results/:id')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.READ}:${Scope.GROUP}`)
    @ApiOperation({
        summary: 'Chi tiết 1 kết quả',
        description: 'Kèm giá trị từng tham số (+ cảnh báo), tệp đính kèm, người nhập/duyệt và dịch vụ/phòng của nhiệm vụ.',
    })
    @ApiParam({ name: 'id', description: 'ID kết quả (resultId)', format: 'uuid' })
    @ApiOkResponse({ description: 'Chi tiết kết quả.' })
    @ApiNotFoundResponse({ description: 'Không tìm thấy kết quả.' })
    async detail(@Param('id') resultId: string) {
        return this.labResultService.getById(resultId);
    }

    @Patch('lab-results/:id')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.UPDATE}:${Scope.GROUP}`)
    @ApiOperation({
        summary: 'Sửa / bổ sung kết quả',
        description:
            "Chỉ field được gửi mới đổi. Kết quả 'final' mà sửa chỉ số/mô tả/kết luận tự chuyển 'corrected'. " +
            'Người gọi phải là LAB_STAFF hoặc DOCTOR. Detection chạy lại ở nền.',
    })
    @ApiParam({ name: 'id', description: 'ID kết quả (resultId)', format: 'uuid' })
    @ApiOkResponse({ description: 'Kết quả sau khi cập nhật.' })
    @ApiNotFoundResponse({ description: 'Không tìm thấy kết quả.' })
    @ApiForbiddenResponse({ description: 'Người gọi không phải LAB_STAFF hoặc DOCTOR.' })
    async update(
        @Param('id') resultId: string,
        @Body() dto: UpdateLabResultDto,
        @CurrentUser('userId') actingUserId: string,
    ) {
        return this.labResultService.updateResult(resultId, dto, actingUserId);
    }

    @Post('lab-results/:id/review')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.UPDATE}:${Scope.GROUP}`)
    @ApiOperation({
        summary: 'Bác sĩ đọc/duyệt kết quả (ECG, siêu âm, X-quang...)',
        description: 'Ghi reviewedByUserId/reviewedAt; tuỳ chọn cập nhật kết luận và chốt final. Chỉ DOCTOR.',
    })
    @ApiParam({ name: 'id', description: 'ID kết quả (resultId)', format: 'uuid' })
    @ApiOkResponse({ description: 'Kết quả sau khi duyệt.' })
    @ApiForbiddenResponse({ description: 'Người gọi không phải DOCTOR.' })
    async review(
        @Param('id') resultId: string,
        @Body() dto: ReviewLabResultDto,
        @CurrentUser('userId') reviewerUserId: string,
    ) {
        return this.labResultService.reviewResult(resultId, dto, reviewerUserId);
    }

    @Post('lab-results/:id/complete')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.UPDATE}:${Scope.GROUP}`)
    @ApiOperation({
        summary: 'Complete kết quả (KTV bấm lưu) — chờ ký số',
        description:
            'Áp dụng mọi loại kết quả. Máu: phải ĐỦ mọi chỉ số của panel. Hình ảnh (siêu âm, X-quang): có hình hoặc noImageReason. ' +
            "Chưa chốt task — phải POST /lab-results/:id/sign. Sửa nội dung sau Complete sẽ huỷ Complete. Chỉ LAB_STAFF.",
    })
    @ApiParam({ name: 'id', description: 'ID kết quả (resultId)', format: 'uuid' })
    @ApiOkResponse({ description: 'Kết quả với completedAt.' })
    @ApiBadRequestResponse({ description: 'Thiếu chỉ số/hình/mô tả, hoặc kết quả bị huỷ.' })
    @ApiForbiddenResponse({ description: 'Người gọi không phải LAB_STAFF.' })
    async complete(
        @Param('id') resultId: string,
        @Body() dto: CompleteLabResultDto,
        @CurrentUser('userId') userId: string,
    ) {
        return this.labResultService.completeResult(resultId, dto, userId);
    }

    @Post('lab-results/:id/sign')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.UPDATE}:${Scope.GROUP}`)
    @ApiOperation({
        summary: 'Ký số kết quả bằng mật khẩu (chốt)',
        description:
            "KTV đã Complete nhập lại mật khẩu (so khớp bcrypt hash như ký đơn thuốc). Thành công: resultStatus 'final', signedAt, signatureHash, " +
            "task 'completed'; khi MỌI kết quả của lượt khám đã ký, Encounter chuyển 'awaiting_review'. Đã ký thì khoá. Sai mật khẩu 5 lần/10 phút bị tạm khoá.",
    })
    @ApiParam({ name: 'id', description: 'ID kết quả (resultId)', format: 'uuid' })
    @ApiOkResponse({ description: 'Kết quả đã ký.' })
    @ApiBadRequestResponse({ description: 'Chưa Complete.' })
    @ApiForbiddenResponse({ description: 'Không phải KTV đã Complete.' })
    async sign(@Param('id') resultId: string, @Body() dto: SignLabResultDto, @CurrentUser('userId') userId: string) {
        return this.labResultService.signResult(resultId, dto, userId);
    }

    @Get('lab-results/:id/signature')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.READ}:${Scope.GROUP}`)
    @ApiOperation({ summary: 'Kiểm tra toàn vẹn chữ ký (băm lại nội dung so với lúc ký)' })
    @ApiParam({ name: 'id', description: 'ID kết quả (resultId)', format: 'uuid' })
    @ApiOkResponse({ description: '{ signed, valid, signedAt, signedByUserId }' })
    async signature(@Param('id') resultId: string, @CurrentUser('userId') userId: string) {
        return this.labResultService.verifySignature(resultId, userId);
    }

    @Post('lab-results/:id/attachments')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.CREATE}:${Scope.GROUP}`)
    @UseInterceptors(FileInterceptor('file', diagnosticUploadConfig))
    @ApiConsumes('multipart/form-data')
    @ApiOperation({
        summary: 'Thêm tệp đính kèm kết quả',
        description: 'Ảnh X-quang, DICOM, ảnh/cine-loop siêu âm, PDF báo cáo, bản in ECG. Tối đa 50MB. Người gọi phải là LAB_STAFF.',
    })
    @ApiParam({ name: 'id', description: 'ID kết quả (resultId)', format: 'uuid' })
    @ApiBody({
        schema: {
            type: 'object',
            required: ['fileType'],
            properties: {
                file: { type: 'string', format: 'binary', description: 'Tệp tải lên trực tiếp' },
                fileType: { type: 'string', enum: [...LAB_ATTACHMENT_FILE_TYPES] },
                attachmentRole: { type: 'string', enum: [...LAB_ATTACHMENT_ROLES] },
                fileUrl: { type: 'string', description: 'Chỉ dùng khi KHÔNG gửi `file`' },
                mimeType: { type: 'string' },
                description: { type: 'string' },
                metadata: { type: 'string', description: 'Chuỗi JSON, vd {"view":"PA"}' },
                capturedAt: { type: 'string', format: 'date-time' },
            },
        },
    })
    @ApiCreatedResponse({ description: 'Tệp đính kèm đã lưu.' })
    @ApiBadRequestResponse({ description: 'Thiếu cả `file` lẫn `fileUrl`, hoặc metadata không phải JSON.' })
    @ApiNotFoundResponse({ description: 'Không tìm thấy kết quả.' })
    @ApiForbiddenResponse({ description: 'Người gọi không phải LAB_STAFF.' })
    async addAttachment(
        @Param('id') resultId: string,
        @Body() dto: AddLabAttachmentDto,
        @CurrentUser('userId') uploadedByUserId: string,
        @UploadedFile() file?: Express.Multer.File,
    ) {
        return this.labResultService.addAttachment(resultId, dto, uploadedByUserId, file);
    }

    @Get('lab-results/:id/attachments')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.READ}:${Scope.GROUP}`)
    @ApiOperation({
        summary: 'Danh sách tệp đính kèm của 1 kết quả (kèm presigned URL)',
        description:
            'Mỗi tệp có `accessUrl` — presigned URL hết hạn sau `accessUrlExpiresInSeconds` giây (ảnh y khoa không còn công khai). ' +
            'Chỉ LAB_STAFF hoặc DOCTOR; mỗi lần truy cập được ghi log.',
    })
    @ApiParam({ name: 'id', description: 'ID kết quả (resultId)', format: 'uuid' })
    @ApiOkResponse({ description: 'Danh sách tệp đính kèm.' })
    @ApiForbiddenResponse({ description: 'Người gọi không phải LAB_STAFF hoặc DOCTOR.' })
    async listAttachments(@Param('id') resultId: string, @CurrentUser('userId') actingUserId: string) {
        return this.labResultService.listAttachments(resultId, actingUserId);
    }

    @Get('lab-attachments/:attachmentId/access-url')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.READ}:${Scope.GROUP}`)
    @ApiOperation({
        summary: 'Lấy presigned URL để xem/tải 1 tệp đính kèm',
        description: 'URL hết hạn sau vài phút — gọi lại khi cần. Chỉ LAB_STAFF hoặc DOCTOR; mỗi lần truy cập được ghi log.',
    })
    @ApiParam({ name: 'attachmentId', format: 'uuid' })
    @ApiOkResponse({ description: 'Tệp kèm accessUrl.' })
    @ApiNotFoundResponse({ description: 'Không tìm thấy tệp đính kèm.' })
    @ApiForbiddenResponse({ description: 'Người gọi không phải LAB_STAFF hoặc DOCTOR.' })
    async attachmentAccessUrl(@Param('attachmentId') attachmentId: string, @CurrentUser('userId') actingUserId: string) {
        return this.labResultService.getAttachmentAccessUrl(attachmentId, actingUserId);
    }

    @Delete('lab-attachments/:attachmentId')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.DELETE}:${Scope.GROUP}`)
    @ApiOperation({
        summary: 'Xoá 1 tệp đính kèm của kết quả xét nghiệm',
        description: 'Chỉ LAB_STAFF. Cho phép xoá tệp tải nhầm để thay thế bằng tệp mới.',
    })
    @ApiParam({ name: 'attachmentId', format: 'uuid' })
    @ApiOkResponse({ description: 'Đã xoá tệp đính kèm.' })
    @ApiNotFoundResponse({ description: 'Không tìm thấy tệp đính kèm.' })
    @ApiForbiddenResponse({ description: 'Người gọi không phải LAB_STAFF.' })
    async deleteAttachment(@Param('attachmentId') attachmentId: string, @CurrentUser('userId') actingUserId: string) {
        return this.labResultService.deleteAttachment(attachmentId, actingUserId);
    }
}
