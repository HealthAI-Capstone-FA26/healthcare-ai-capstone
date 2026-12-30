import { Controller, HttpCode, Param, ParseUUIDPipe, Post, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
    ApiBadRequestResponse, ApiBearerAuth, ApiBody, ApiConsumes, ApiCreatedResponse, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiServiceUnavailableResponse,
    ApiTags, ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../../common/guards/permissions.guard';
import { RequirePermissions } from '../../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Action, Resource, Scope } from '../../../common/constants/permissions.dictionary';
import { LabOcrService } from './lab-ocr.service';
import { LabXrayScanService } from './lab-xray-scan.service';
import { labOcrUploadConfig, xrayUploadConfig } from './lab-ocr.config';
import { ImageClassificationDto } from './dtos/image-classification.dto';

@ApiTags('Lab OCR (phiếu xét nghiệm máu)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller()
export class LabOcrController {
    constructor(
        private readonly labOcrService: LabOcrService,
        private readonly labXrayScanService: LabXrayScanService,
    ) {}

    @Post('lab-tasks/:id/ocr-scan')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.CREATE}:${Scope.GROUP}`)
    @UseInterceptors(FileInterceptor('file', labOcrUploadConfig))
    @ApiConsumes('multipart/form-data')
    @ApiOperation({
        summary: 'Quét ảnh phiếu xét nghiệm máu -> gợi ý giá trị các chỉ số',
        description:
            'Ảnh -> kiểm tra chất lượng -> OCR (vie+eng) -> khoanh vùng bảng kết quả -> BACKEND VALIDATE (đúng là phiếu xét nghiệm, đúng bệnh nhân, ' +
            'không phải phiếu cũ/ảnh trùng, quy đổi đơn vị, khoảng sinh lý, mất dấu thập phân, nhất quán chéo chỉ số) -> trả `fields` để FE điền form. ' +
            'Mỗi field có `status` (ok | needs_review | rejected), `bbox` trên ảnh gốc và `alert` (cảnh báo realtime theo ngưỡng). ' +
            "Field 'rejected' KHÔNG có giá trị — KTV nhập tay. Kết quả CHƯA được lưu: FE gọi POST /lab-tasks/:id/results (kèm ocrScanId), " +
            'rồi POST /lab-results/:id/complete và POST /lab-results/:id/sign. Chỉ LAB_STAFF; nhiệm vụ phải in_progress và blood_test.',
    })
    @ApiParam({ name: 'id', description: 'ID nhiệm vụ (taskId)', format: 'uuid' })
    @ApiBody({ schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary', description: 'Ảnh JPEG/PNG/WebP ≤ 10MB' } } } })
    @ApiCreatedResponse({ description: 'Quét đạt — danh sách field đã validate.' })
    @ApiBadRequestResponse({ description: 'Ảnh hỏng/quá nhỏ/quá mờ, hoặc nhiệm vụ không phải xét nghiệm máu.' })
    @ApiUnprocessableEntityResponse({ description: 'Ảnh không phải phiếu xét nghiệm / sai bệnh nhân / phiếu cũ / ảnh trùng — body có `code` + `issues`.' })
    @ApiForbiddenResponse({ description: 'Không phải LAB_STAFF hoặc chưa thanh toán.' })
    @ApiServiceUnavailableResponse({ description: 'OCR bận hoặc quá thời gian.' })
    async scan(@Param('id', new ParseUUIDPipe()) taskId: string, @UploadedFile() file: Express.Multer.File, @CurrentUser('userId') userId: string) {
        return this.labOcrService.scan(taskId, file, userId);
    }

    @Post('lab-images/classify')
    @HttpCode(200)
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.CREATE}:${Scope.GROUP}`)
    @UseInterceptors(FileInterceptor('file', xrayUploadConfig))
    @ApiConsumes('multipart/form-data')
    @ApiOperation({ summary: 'Phân loại ảnh: CHEST_XRAY | ECHOCARDIOGRAM | INVALID (không lưu ảnh)' })
    @ApiBody({ schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary', description: 'Ảnh JPEG/PNG/WebP ≤ 20MB' } } } })
    @ApiOkResponse({ type: ImageClassificationDto })
    @ApiServiceUnavailableResponse({ description: 'CLASSIFIER_UNAVAILABLE: mô hình tắt/lỗi hoặc không che được PII.' })
    async classify(@UploadedFile() file: Express.Multer.File, @CurrentUser('userId') userId: string) {
        return this.labXrayScanService.classify(file, userId);
    }

    @Post('lab-tasks/:id/xray-scan')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.CREATE}:${Scope.GROUP}`)
    @UseInterceptors(FileInterceptor('file', xrayUploadConfig))
    @ApiConsumes('multipart/form-data')
    @ApiOperation({
        summary: 'Upload ảnh X-quang ngực thẳng -> VLM phân loại -> lưu S3/MinIO + trả khung nhập tham số',
        description:
            'Ảnh bị mô hình từ chối (độ tin cậy từ 50%) -> 422, không lưu. Mô hình tắt/lỗi/không chắc -> vẫn lưu kèm cảnh báo trong `issues`. ' +
            'Không kiểm tra danh tính hay ngày chụp từ ảnh. BƯỚC 2: POST /lab-tasks/:id/results với `ocrScanId`. Chỉ JPEG/PNG/WebP.',
    })
    @ApiParam({ name: 'id', description: 'ID nhiệm vụ (taskId) của dịch vụ X-quang', format: 'uuid' })
    @ApiBody({ schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary', description: 'Ảnh JPEG/PNG/WebP ≤ 20MB' } } } })
    @ApiCreatedResponse({ description: 'Ảnh đạt: scanId, image.url, validation, form.fields.' })
    @ApiBadRequestResponse({ description: 'Ảnh hỏng/quá nhỏ hoặc nhiệm vụ không phải X-quang.' })
    @ApiUnprocessableEntityResponse({ description: 'Không phải phim X-quang ngực thẳng / sai bệnh nhân / phim cũ / ảnh trùng — body có `code` + `issues`.' })
    @ApiForbiddenResponse({ description: 'Không phải LAB_STAFF hoặc chưa thanh toán.' })
    @ApiServiceUnavailableResponse({ description: 'OCR bận hoặc quá thời gian.' })
    async xrayScan(@Param('id', new ParseUUIDPipe()) taskId: string, @UploadedFile() file: Express.Multer.File, @CurrentUser('userId') userId: string) {
        return this.labXrayScanService.scan(taskId, file, userId);
    }
}
