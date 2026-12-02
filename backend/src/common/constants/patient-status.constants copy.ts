// Patient.status: 'draft' (hồ sơ tạo tự động khi khách vãng lai đặt lịch qua OTP, chưa được xác
// nhận danh tính) | 'main' (hồ sơ chính thức — tạo qua luồng đã xác thực, hoặc draft đã được lễ
// tân xác nhận khi bệnh nhân đến khám). Patient status='draft' quá hạn mà chưa chuyển 'main' sẽ
// bị CleanupDraftPatientsCron xoá mỗi ngày NẾU không còn lịch hẹn sống (xem cleanup-draft-patients.cron.ts).
export enum PatientStatus {
  DRAFT = 'draft',
  MAIN = 'main',
}

// Số ngày tối thiểu 1 patient draft tồn tại trước khi CleanupDraftPatientsCron xét xoá (lưới an toàn).
// Draft CHỈ bị xoá khi không còn appointment sống nào (appointmentDate >= hôm qua, đã có encounter,
// hoặc lịch tái khám); lịch quá hạn còn pending/confirmed được cron đánh no_show trước đó.
export const DRAFT_PATIENT_RETENTION_DAYS = 1;
