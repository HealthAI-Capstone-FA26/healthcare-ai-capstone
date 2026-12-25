# Test WF-04: Post-Test Consultation, E-Prescription & Follow-Up

Chạy: `npm run test:wf04`

| Thư mục | Nội dung |
|---|---|
| unit/01-diagnosis-conclusion | kết luận chẩn đoán chính thức (ICD-10), cập nhật & lịch sử revision, quản lý `isPrimary` |
| unit/02-prescription | kê đơn điện tử (`draft`), sửa/CRUD từng dòng thuốc, huỷ đơn, ký đơn xác thực mật khẩu (`bcrypt`) |
| unit/03-treatment-follow-up | lưu tư vấn điều trị & tự động đặt lịch tái khám (`follow_up`), giữ/nhả chỗ slot |
| unit/04-state-transition | chuyển trạng thái WF-04 (`awaiting_review → finished`, `awaiting_review → awaiting_diagnostics`, `draft → cancelled`) và kịch bản DS-07 / DS-08 |

E2E vẫn ở `test/e2e/wf04-post-test-consultation.e2e-spec.ts` (chạy: `npm run test:e2e:wf04`).
