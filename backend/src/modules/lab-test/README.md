# Pipeline OCR phiếu xét nghiệm máu v2

| Bước | File | Việc làm |
|---|---|---|
| 1 | ocr-sidecar/step1_preprocess.py | Xoay, chỉnh nghiêng, xám, cân bằng sáng |
| 1 | lab-ocr/pipeline/step1-prepare.client.ts | NestJS gọi sidecar |
| 1 | lab-ocr/pipeline/step1-header.validator.ts | Đọc header: họ tên, năm sinh, giới |
| 2 | ocr-sidecar/app.py | PaddleOCR nhận dạng chữ và cắt vùng bảng |
| 3 | lab-ocr/pipeline/step3-local.extractor.ts | Ghép các ô theo hàng, parse chỉ số cục bộ |
| 4 | lab-ocr/pipeline/step4-clinical.check.ts | Đối chiếu OCR, đơn vị, khoảng sinh lý |
| Nối | ocr-sidecar/app.py, lab-ocr/lab-ocr.service.ts | Điều phối, alert flag, lưu S3/MinIO |

## Cài đặt
### Chạy cả backend và OCR sidecar bằng Docker Compose
Chạy từ thư mục gốc repository:

```powershell
docker compose up --build -d
docker compose ps
docker compose logs -f ocr-sidecar backend
```

Compose tự đặt `LAB_OCR_SIDECAR_URL=http://ocr-sidecar:8100` cho backend và đợi sidecar healthy trước khi khởi động backend. Cổng sidecar chỉ publish trên `127.0.0.1:8100` của host. Lần chạy đầu có thể lâu vì Paddle tải model; model được giữ trong volume `ocr_model_cache`.

Token sidecar là tuỳ chọn. Nếu bật, đặt `LAB_OCR_SIDECAR_TOKEN` trong biến môi trường của shell hoặc file `.env` ở thư mục gốc repository để Compose truyền cùng giá trị cho cả hai container. Giá trị token trong `backend/.env` không được dùng ở chế độ Compose.

### Chạy backend trực tiếp trên Windows
Khởi chạy sidecar riêng:

```powershell
Set-Location backend\src\modules\lab-test\ocr-sidecar
pip install -r requirements.txt
uvicorn app:app --host 127.0.0.1 --port 8100
```

Giữ `LAB_OCR_SIDECAR_URL=http://127.0.0.1:8100` trong môi trường backend local. `LAB_OCR_SIDECAR_TOKEN` là tuỳ chọn; nếu dùng thì phải cấu hình cùng giá trị cho backend và sidecar.

## Trích xuất cục bộ
- Không gửi ảnh hoặc dữ liệu OCR sang API bên ngoài.
- Nhóm các hộp chữ PaddleOCR theo hàng, ghép theo vị trí cột rồi dùng parser/danh mục alias hiện có để tạo dòng kết quả.
- Không tìm thấy bảng thì trả 422 NO_TABLE.
- Hậu kiểm vẫn đối chiếu giá trị với OCR cục bộ, quy đổi đơn vị và áp dụng khoảng tham chiếu/ngưỡng lâm sàng.

## Thay đổi hành vi
- `regions.header/table` trả về null.
- `ocrRawText` chỉ lưu vùng bảng.
- Ảnh gốc (còn PII) vẫn lưu S3/MinIO như cũ; `bbox` vẫn theo ảnh gốc.
- Trường họ tên, tuổi/năm sinh hoặc giới tính bị trống/không đọc được không tự làm từ chối phiếu; các trường có dữ liệu vẫn được đối chiếu. Nếu không đối chiếu được trường nào, `patientCheck.status` là `unverified`.

## Chưa kiểm thử
Độ chính xác ghép hàng/cột trên phiếu thật và PaddleOCR thật (chất lượng tiếng Việt, hướng 90°/270°), build NestJS đầy đủ.
X-ray vẫn chạy Tesseract.

## Kiểm thử đã chạy (bản này)
- `ocr-sidecar`: `pytest` — toán học xoay/chỉnh nghiêng + ma trận `to_original` (ảnh lật ngang + nghiêng), kiểm tra tiện ích che PII, xác thực token (PaddleOCR được giả lập, KHÔNG chạy model thật).
- `lab-ocr/pipeline/*.spec.ts` — đọc header, parse dòng OCR thành kết quả và hậu kiểm giá trị.
- Vẫn chưa kiểm thử: PaddleOCR thật (chất lượng tiếng Việt, hướng 90°/270°), build NestJS đầy đủ, phiếu thật.

## Tốc độ OCR sidecar (biến môi trường)
| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `LAB_OCR_ENGINE` | `onnxruntime` | Đặt `paddle` để quay về engine cũ. |
| `LAB_OCR_DET_MAX_HEIGHT` | `0` | Chiều cao tối đa của ảnh đưa vào detection; `0` = không thu nhỏ (mặc định; thu về 1500 bị nghi làm kết quả kém đi, so sánh trên phiếu thật trước khi bật). Recognition luôn cắt từ ảnh đầy đủ. |
| `LAB_OCR_DESKEW_MAX_HEIGHT` | `1000` | Chiều cao ảnh cho lượt detection đo góc nghiêng; `0` = không thu nhỏ. |
| `LAB_OCR_DET_MODEL` | `PP-OCRv6_small_det` | Đặt `PP-OCRv6_medium_det` để quay lại detection cũ. Recognition cố định `PP-OCRv6_medium_rec`. |
| `LAB_OCR_REC_BATCH_SIZE` | `6` | Thử `32` trên máy nhiều nhân/GPU và đo lại; trên 1 nhân CPU, batch lớn chậm hơn. |

`/header` chạy detection một lần cho cả ảnh nhưng chỉ nhận dạng phần đầu phiếu; `/table` dùng lại khung chữ đó.
Lần khởi động đầu cần mạng để tải model bản ONNX.
