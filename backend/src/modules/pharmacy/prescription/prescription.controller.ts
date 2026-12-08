import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../../common/guards/permissions.guard';
import { RequirePermissions } from '../../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Action, Resource, Scope } from '../../../common/constants/permissions.dictionary';
import { RequestUser } from '../../identity-access/auth/strategies/jwt.strategy';
import { PrescriptionService } from './prescription.service';
import { assertOwnerOrStaff, canReadBeyondOwn } from '../../../common/utils/ownership.util';
import { CreatePrescriptionDto } from './dtos/create-prescription.dto';
import { UpdatePrescriptionItemsDto } from './dtos/update-prescription-items.dto';
import { PrescriptionItemDto } from './dtos/prescription-item.dto';
import { UpdatePrescriptionItemDto } from './dtos/update-prescription-item.dto';
import { FindPrescriptionsQueryDto } from './dtos/find-prescriptions-query.dto';
import { SignPrescriptionDto } from './dtos/sign-prescription.dto';

@ApiTags('Prescription')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('prescriptions')
export class PrescriptionController {
    constructor(private readonly prescriptionService: PrescriptionService) {}

    @Post()
    @RequirePermissions(`${Resource.PRESCRIPTION}:${Action.CREATE}:${Scope.OWN}`)
    @ApiOperation({ summary: 'Tạo đơn thuốc mới (status=draft) gắn với 1 Encounter + Diagnosis' })
    create(@Body() dto: CreatePrescriptionDto, @CurrentUser() user: RequestUser) {
        return this.prescriptionService.create(dto, user);
    }

    @Patch(':id/items')
    @RequirePermissions(`${Resource.PRESCRIPTION}:${Action.UPDATE}:${Scope.OWN}`)
    @ApiOperation({ summary: 'Thay toàn bộ danh sách dòng thuốc của đơn — chỉ khi đơn còn ở trạng thái draft' })
    updateItems(
        @Param('id') id: string,
        @Body() dto: UpdatePrescriptionItemsDto,
        @CurrentUser() user: RequestUser,
    ) {
        return this.prescriptionService.updateItems(id, dto, user);
    }

    @Post(':id/items')
    @RequirePermissions(`${Resource.PRESCRIPTION}:${Action.UPDATE}:${Scope.OWN}`)
    @ApiOperation({ summary: 'Thêm 1 dòng thuốc vào đơn thuốc nháp (draft)' })
    addItem(
        @Param('id') id: string,
        @Body() dto: PrescriptionItemDto,
        @CurrentUser() user: RequestUser,
    ) {
        return this.prescriptionService.addItem(id, dto, user);
    }

    @Patch(':id/items/:itemId')
    @RequirePermissions(`${Resource.PRESCRIPTION}:${Action.UPDATE}:${Scope.OWN}`)
    @ApiOperation({ summary: 'Cập nhật 1 dòng thuốc trong đơn thuốc nháp (draft)' })
    updateItem(
        @Param('id') id: string,
        @Param('itemId') itemId: string,
        @Body() dto: UpdatePrescriptionItemDto,
        @CurrentUser() user: RequestUser,
    ) {
        return this.prescriptionService.updateItem(id, itemId, dto, user);
    }

    @Delete(':id/items/:itemId')
    @RequirePermissions(`${Resource.PRESCRIPTION}:${Action.UPDATE}:${Scope.OWN}`)
    @ApiOperation({ summary: 'Xoá 1 dòng thuốc khỏi đơn thuốc nháp (draft)' })
    removeItem(
        @Param('id') id: string,
        @Param('itemId') itemId: string,
        @CurrentUser() user: RequestUser,
    ) {
        return this.prescriptionService.removeItem(id, itemId, user);
    }

    @Post(':id/sign')
    @RequirePermissions(`${Resource.PRESCRIPTION}:${Action.UPDATE}:${Scope.OWN}`)
    @ApiOperation({ summary: 'Bác sĩ ký xác nhận đơn thuốc (xác thực mật khẩu bác sĩ, chuyển trạng thái draft -> signed)' })
    sign(
        @Param('id') id: string,
        @Body() dto: SignPrescriptionDto,
        @CurrentUser() user: RequestUser,
    ) {
        return this.prescriptionService.sign(id, dto, user);
    }

    @Post(':id/cancel')
    @RequirePermissions(`${Resource.PRESCRIPTION}:${Action.UPDATE}:${Scope.OWN}`)
    @ApiOperation({ summary: 'Huỷ đơn thuốc' })
    cancel(@Param('id') id: string, @CurrentUser() user: RequestUser) {
        return this.prescriptionService.cancel(id, user);
    }

    @Patch(':id/printed')
    @RequirePermissions(`${Resource.PRESCRIPTION}:${Action.UPDATE}:${Scope.OWN}`)
    @ApiOperation({ summary: 'Đánh dấu đơn thuốc đã in (cập nhật printedAt)' })
    markAsPrinted(@Param('id') id: string) {
        return this.prescriptionService.markAsPrinted(id);
    }

    @Get(':id')
    @RequirePermissions(`${Resource.PRESCRIPTION}:${Action.READ}:${Scope.OWN}`)
    @ApiOperation({ summary: 'Chi tiết đơn thuốc kèm items (tên thuốc)' })
    async findOne(@Param('id') id: string, @CurrentUser() user: RequestUser) {
        const prescription = await this.prescriptionService.findById(id);
        assertOwnerOrStaff(user, Resource.PRESCRIPTION, prescription.encounter?.patient?.userId);
        return prescription;
    }

    @Get()
    @RequirePermissions(`${Resource.PRESCRIPTION}:${Action.READ}:${Scope.OWN}`)
    @ApiOperation({ summary: 'Liệt kê đơn thuốc theo bộ lọc (encounterId, doctorId, status)' })
    findMany(@Query() query: FindPrescriptionsQueryDto, @CurrentUser() user: RequestUser) {
        const ownerUserId = canReadBeyondOwn(user, Resource.PRESCRIPTION) ? undefined : user.userId;
        return this.prescriptionService.findMany(query, ownerUserId);
    }
}
