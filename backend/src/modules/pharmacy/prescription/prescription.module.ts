import { Module } from '@nestjs/common';
import { PrismaService } from '../../../../prisma/prisma.service';
import { DoctorModule } from '../../identity-access/doctor/doctor.module';
import { UserModule } from '../../identity-access/user/user.module';
import { PrescriptionController } from './prescription.controller';
import { PrescriptionService } from './prescription.service';

@Module({
  imports: [DoctorModule, UserModule],
  controllers: [PrescriptionController],
  providers: [
    PrismaService,
    PrescriptionService,
  ],
  exports: [PrescriptionService],
})
export class PrescriptionModule {}
