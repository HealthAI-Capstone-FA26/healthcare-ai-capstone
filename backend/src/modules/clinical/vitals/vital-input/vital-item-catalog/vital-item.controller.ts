import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { VitalItemService } from './vital-item.service';
import { JwtAuthGuard } from '../../../../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../../../../common/guards/permissions.guard';
import { RequirePermissions } from '../../../../../common/decorators/permissions.decorator';
import { Action, Resource, Scope } from '../../../../../common/constants/permissions.dictionary';

@ApiTags('Vital Items')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('vital-items')
export class VitalItemController {
    constructor(private readonly vitalItemService: VitalItemService) { }

    /**
     * GET /vital-items
     * Danh mục chỉ số sinh hiệu/thể trạng đang active — dùng để render form nhập liệu động
     * (tên hiển thị, đơn vị) thay vì hardcode danh sách chỉ số ở phía frontend.
     */
    @Get()
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.READ}:${Scope.GROUP}`)
    @ApiOperation({
        summary: 'Danh mục chỉ số sinh hiệu / thể trạng',
        description:
            'Trả về danh sách các chỉ số đang active (tên hiển thị, đơn vị, mã LOINC) để giao diện điều dưỡng dựng form nhập liệu động thay vì hardcode.',
    })
    @ApiOkResponse({ description: 'Danh sách chỉ số sinh hiệu / thể trạng đang active.' })
    async list() {
        return this.vitalItemService.listActive();
    }

    /**
     * GET /vital-items/thresholds
     * Danh sách toàn bộ ngưỡng tham chiếu sinh hiệu đang active (theo độ tuổi, giới tính)
     * để frontend lọc và hiển thị bảng tra cứu trực tiếp.
     */
    @Get('thresholds')
    @RequirePermissions(`${Resource.OBSERVATION}:${Action.READ}:${Scope.GROUP}`)
    @ApiOperation({
        summary: 'Danh sách ngưỡng tham chiếu sinh hiệu',
        description:
            'Trả về toàn bộ các dải ngưỡng chuẩn đang active (kèm độ tuổi, giới tính, nguồn tham chiếu) để giao diện điều dưỡng lọc và tra cứu trực tiếp.',
    })
    @ApiOkResponse({ description: 'Danh sách ngưỡng tham chiếu sinh hiệu đang active.' })
    async listThresholds() {
        return this.vitalItemService.listActiveThresholds();
    }
}
