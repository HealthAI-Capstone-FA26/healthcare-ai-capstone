# Test WF-03: Paraclinical test examination

Chạy: `npm run test:wf03`

| Thư mục | Nội dung |
|---|---|
| unit/01-task-intake | tiếp nhận, thanh toán, ngoại lệ, phòng, tiến độ |
| unit/02-result-entry | lưu nháp, Complete, ký, duyệt, tệp đính kèm |
| unit/03-blood-lab-ocr | quét phiếu máu ra parameter + value |
| unit/04-imaging-verification | xác thực X-quang, phân loại X-quang/echo |
| unit/05-critical-alerts | ngưỡng, cảnh báo, socket |
| unit/06-08 | ghi ECG, AI ECG, ECG stream |
| unit/09-completion-notification | thông báo hoàn tất, Zalo |
| objectives | OBJ-02, OBJ-03 |
| opt-in | cần OCR thật / dịch vụ AI / corpus ngoài (`npm run test:wf03:real`) |

Sinh ảnh phiếu xét nghiệm: `npm run gen:lab-sheet` (ngưỡng lấy từ seed 07 + 20).
| support | mock, fixture dùng chung |

E2E vẫn ở `test/e2e/wf03-lab-testing.e2e-spec.ts`.
`it.failing` đánh dấu lỗi đã biết trong src; khi sửa src thì đổi thành `it`.
