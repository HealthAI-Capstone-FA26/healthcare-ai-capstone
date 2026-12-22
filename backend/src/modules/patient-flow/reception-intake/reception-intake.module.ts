import { Module } from '@nestjs/common';

import { EncounterService } from './encounter/encounter.service';
import { EncounterPdfService } from './encounter/encounter-pdf.service';
import { EncounterDoctorRoutingService } from './encounter/encounter-doctor-routing.service';
import { UserModule } from '../../identity-access/user/user.module';

import { ChiefComplaintController } from './chief-complaint/chief-complaint.controller';
import { ChiefComplaintService } from './chief-complaint/chief-complaint.service';

import { IdentityVerificationController } from './identity-verification/identity-verification.controller';
import { IdentityVerificationService } from './identity-verification/identity-verification.service';

import { ConsentController } from './consent/consent.controller';
import { ConsentService } from './consent/consent.service';
import { ConsentPolicyController } from './consent/consent-policy.controller';
import { ConsentPolicyService } from './consent/consent-policy.service';

import { PatientAllergyController } from './patient-history/patient-allergy.controller';
import { PatientAllergyService } from './patient-history/patient-allergy.service';
import { PatientMedicalHistoryController } from './patient-history/patient-medical-history.controller';
import { PatientMedicalHistoryService } from './patient-history/patient-medical-history.service';

import { TriageQueueController } from './triage-queue/triage-queue.controller';
import { TriageQueueService } from './triage-queue/triage-queue.service';
import { DoctorQueueController } from './doctor-queue/doctor-queue.controller';
import { DoctorQueueService } from './doctor-queue/doctor-queue.service';
import { EncounterController } from './encounter/encounter.controller';
import { ExpireConsentsCron } from '../../../common/cron/expire-consents.cron';

/**
 * Gom domain nghiệp vụ Tiếp đón & Đăng ký khám (Module 3): Encounter, ChiefComplaint,
 * PatientIdentityVerification, Consent/ConsentPolicy, PatientAllergy, PatientMedicalHistory,
 * TriageQueueEntry. `EncounterService.completeRegistration` (module3.md mục 5 PHASE 1-2) đã
 * implement: tạo Encounter sau khi examination fee đã paid, kiểm tra đủ điều kiện tiếp đón,
 * chuyển Encounter arrived -> registered và xếp vào
 * hàng đợi triage qua TriageQueueService.enqueue, nối sang module vitals ở giai đoạn sau.
 *
 * EncounterService được export để các flow tiếp đón gọi tạo Encounter sau thanh toán.
 */
@Module({
  imports: [UserModule], // ActorRoleService cho EncounterDoctorRoutingService
  controllers: [
    EncounterController,
    ChiefComplaintController,
    IdentityVerificationController,
    ConsentController,
    ConsentPolicyController,
    PatientAllergyController,
    PatientMedicalHistoryController,
    TriageQueueController,
    DoctorQueueController,
  ],
  providers: [
    EncounterService,
    EncounterPdfService,
    EncounterDoctorRoutingService,
    ChiefComplaintService,
    IdentityVerificationService,
    ConsentService,
    ConsentPolicyService,
    PatientAllergyService,
    PatientMedicalHistoryService,
    TriageQueueService,
    DoctorQueueService,
    ExpireConsentsCron,
  ],
  exports: [
    EncounterService,
    TriageQueueService,
    ConsentService,
    ChiefComplaintService,
    IdentityVerificationService,
  ], // TriageQueueService: vitals; ConsentService: lab-test; ChiefComplaint/IdentityVerification: check-in online (phase 5)
})
export class ReceptionIntakeModule { }
