import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../../../common/guards/permissions.guard';
import { RequirePermissions } from '../../../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../../../common/decorators/current-user.decorator';
import { Action, Resource, Scope } from '../../../../common/constants/permissions.dictionary';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import { PatientAllergyService } from './patient-allergy.service';
import { CreatePatientAllergyDto } from './dto/create-patient-allergy.dto';

@ApiTags('Patient Allergy')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller()
export class PatientAllergyController {
  constructor(private readonly patientAllergyService: PatientAllergyService) { }

  @Post('patients/:patientId/allergies')
  @RequirePermissions(`${Resource.ALLERGY}:${Action.CREATE}:${Scope.OWN}`)
  @ApiOperation({ summary: 'Khai báo 1 dị ứng mới cho bệnh nhân (hồ sơ dài hạn, không gắn cứng 1 lượt khám)' })
  create(
    @Param('patientId') patientId: string,
    @Body() dto: CreatePatientAllergyDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.patientAllergyService.create(patientId, dto, user);
  }

  @Patch('patients/:patientId/allergies/:allergyId')
  @RequirePermissions(`${Resource.ALLERGY}:${Action.UPDATE}:${Scope.OWN}`)
  @ApiOperation({ summary: 'Cập nhật nội dung bản ghi dị ứng của bệnh nhân' })
  update(
    @Param('patientId') patientId: string,
    @Param('allergyId') allergyId: string,
    @Body() dto: CreatePatientAllergyDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.patientAllergyService.update(patientId, allergyId, dto, user);
  }

  @Get('patients/:patientId/allergies')
  @RequirePermissions(`${Resource.ALLERGY}:${Action.READ}:${Scope.OWN}`)
  @ApiOperation({ summary: 'Danh sách dị ứng đã ghi nhận của 1 bệnh nhân' })
  findByPatientId(@Param('patientId') patientId: string, @CurrentUser() user: RequestUser) {
    return this.patientAllergyService.findByPatientId(patientId, user);
  }
}
