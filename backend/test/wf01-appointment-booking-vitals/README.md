# Test WF-01: Appointment Registration, Reception, Queue & Vital Signs

Chạy: `npm run test:wf01`

| Thư mục | Nội dung |
|---|---|
| unit/01-appointment-booking | đặt lịch online (đăng nhập & guest OTP), `doctorId` optional, check-in tại quầy, xử lý thanh toán kẹt (`stuck-payment`), cron quá hạn / no-show / dọn hồ sơ nháp |
| unit/02-queue-and-extra-slot | bốc số walk-in theo khung giờ, gọi số / huỷ / bỏ số / tiếp nhận (`done`, `doctorId` optional), hạn mức `extraSlotCapacity` & công tắc `extraSlotBlock` |
| unit/03-doctor-schedule | tạo / huỷ ca làm việc bác sĩ, sinh slot tự động hàng tuần (`weekly-schedule-gen`) |
| unit/04-reception-intake | tạo & hoàn tất tiếp đón `Encounter`, quản lý hồ sơ `Patient` (`draft` / `main` / liên kết), điều phối hàng đợi bác sĩ Round-Robin & preassigned |
| unit/05-vitals-and-alerts | nhập sinh hiệu & tự tính BMI, tra cứu ngưỡng tham chiếu theo tuổi, phát hiện sinh hiệu bất thường & đẩy cảnh báo realtime |

E2E vẫn ở `test/e2e/wf01-appointment-booking-vitals.e2e-spec.ts` (chạy: `npm run test:e2e:wf01`).
