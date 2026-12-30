import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../../common/guards/permissions.guard';
import { RequirePermissions } from '../../../common/decorators/permissions.decorator';
import { Action, Resource, Scope } from '../../../common/constants/permissions.dictionary';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { RequestUser } from '../../identity-access/auth/strategies/jwt.strategy';
import { InvoiceService } from './invoice.service';
import { GenerateInvoiceDto } from './dtos/generate-invoice.dto';
import { ListInvoicesQueryDto } from './dtos/list-invoices-query.dto';
import { CancelInvoiceDto } from './dtos/cancel-invoice.dto';

@ApiTags('Payment - Invoice')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('invoices')
export class InvoiceController {
  constructor(private readonly invoiceService: InvoiceService) { }

  @Post('generate')
  @RequirePermissions(`${Resource.INVOICE}:${Action.CREATE}:${Scope.ALL}`)
  @ApiOperation({
    summary: 'Sinh hoá đơn phí khám hoặc phí xét nghiệm — RECEPTIONIST',
    description:
      'Gửi appointmentId để sinh hoá đơn phí khám trước khi tạo encounter. Gửi encounterId để sinh ' +
      'hoá đơn các xét nghiệm của encounter; LabTask chỉ được tiếp nhận sau khi invoice xét nghiệm được paid.',
  })
  generate(@Body() dto: GenerateInvoiceDto) {
    return this.invoiceService.generate(dto);
  }

  @Get()
  @RequirePermissions(`${Resource.INVOICE}:${Action.READ}:${Scope.OWN}`)
  @ApiOperation({
    summary: 'Danh sách hoá đơn, lọc theo appointmentId/patientId/encounterId/status (PATIENT chỉ xem hoá đơn của chính mình)',
  })
  findMany(@Query() query: ListInvoicesQueryDto, @CurrentUser() currentUser: RequestUser) {
    return this.invoiceService.findMany(query, currentUser);
  }

  @Get(':id')
  @RequirePermissions(`${Resource.INVOICE}:${Action.READ}:${Scope.OWN}`)
  @ApiOperation({ summary: 'Chi tiết hoá đơn + items + payments — đã login (PATIENT chỉ xem hoá đơn của chính mình)' })
  findOne(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() currentUser: RequestUser) {
    return this.invoiceService.findById(id, currentUser);
  }

  @Get(':id/pdf')
  @RequirePermissions(`${Resource.INVOICE}:${Action.READ}:${Scope.OWN}`)
  @ApiOperation({ summary: 'URL PDF hoá đơn (generate on-demand nếu chưa có) — đã login (PATIENT chỉ xem hoá đơn của chính mình)' })
  getPdf(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() currentUser: RequestUser) {
    return this.invoiceService.getOrGeneratePdfUrl(id, currentUser);
  }

  @Post(':id/cancel')
  @RequirePermissions(`${Resource.INVOICE}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({ summary: "Huỷ hoá đơn (chỉ khi status='pending', chưa có payment success) — RECEPTIONIST/ADMIN" })
  cancel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelInvoiceDto) {
    return this.invoiceService.cancel(id, dto);
  }

  @Post(':id/confirm-paid')
  @RequirePermissions(`${Resource.INVOICE}:${Action.UPDATE}:${Scope.ALL}`)
  @ApiOperation({
    summary: 'Xác nhận thủ công hoá đơn đã thanh toán (khi PayOS lỗi nhưng khách đã chuyển tiền) — RECEPTIONIST/ADMIN',
  })
  confirmPaid(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('userId') userId?: string,
  ) {
    return this.invoiceService.confirmManualPaid(id, userId);
  }
}
