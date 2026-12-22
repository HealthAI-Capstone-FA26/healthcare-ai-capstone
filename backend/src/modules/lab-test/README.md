# Pipeline OCR phiếu xét nghiệm máu v2

| Bước | File | Việc làm |
|---|---|---|
| 1 | ocr-sidecar/step1_preprocess.py | Xoay, chỉnh nghiêng, xám, cân bằng sáng |
| 1 | lab-ocr/pipeline/step1-prepare.client.ts | NestJS gọi sidecar |
| 1 | lab-ocr/pipeline/step1-header.validator.ts | Đọc header: họ tên, năm sinh, giới |
| 2 | ocr-sidecar/app.py | RapidOCR + ONNX Runtime nhận dạng chữ và cắt vùng bảng |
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

Compose tự đặt `LAB_OCR_SIDECAR_URL=http://ocr-sidecar:8100` cho backend và đợi sidecar healthy trước khi khởi động backend. Cổng sidecar chỉ publish trên `127.0.0.1:8100` của host. Model RapidOCR/ONNX được tải sẵn lúc build image.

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
- Nhóm các hộp chữ RapidOCR theo hàng, ghép theo vị trí cột rồi dùng parser/danh mục alias hiện có để tạo dòng kết quả.
- Không tìm thấy bảng thì trả 422 NO_TABLE.
- Hậu kiểm vẫn đối chiếu giá trị với OCR cục bộ, quy đổi đơn vị và áp dụng khoảng tham chiếu/ngưỡng lâm sàng.

## Phân loại ảnh X-quang / siêu âm tim bằng VLM (sau khi che PII)

Luồng: ảnh gốc -> sidecar `POST /redact-image` (che PII) -> **chỉ ảnh đã che** được gửi tới VLM -> `{image_type, view, confidence}`.
`image_type` ∈ `CHEST_XRAY` | `ECHOCARDIOGRAM` | `INVALID`; phim nghiêng (`view=LATERAL`) và siêu âm tim bị từ chối ở luồng X-quang ngực thẳng.

Các lớp che PII (`ocr-sidecar/step2_redact_image.py`):
0. Giải mã rồi mã hoá lại chỉ từ pixel -> mất EXIF/metadata nhúng; thu nhỏ về <= 2048px khi xử lý.
1. Tô đen dải mép (trên 12%, dưới 10%, hai bên 5%) — chữ cháy trên phim/máy siêu âm thường nằm ở đây.
2. Tô đen QR/barcode.
3. Dò chữ ở 0°/90°/270° (bắt cả chữ dọc) và tô đen **mọi** khung chữ (không cố lọc "chữ nào là PII").
4. Xác minh: đọc lại ảnh đã che; còn chữ -> che thêm (tối đa 2 vòng); vẫn còn -> sidecar trả `422 PII_REDACTION_FAILED`.
5. Chuyển xám, thu về <= 1024px, mã hoá JPEG mới.

**Fail-closed:** che thất bại vì bất kỳ lý do nào (sidecar sập, timeout, còn chữ) -> KHÔNG gọi VLM; lần quét vẫn chạy bằng heuristic + OCR hiện có
và gắn cảnh báo `MODEL_CHECK_UNAVAILABLE` để KTV đối chiếu bằng mắt. VLM lỗi/sai khuôn cũng xử lý như vậy. Log chỉ chứa số đếm, không chứa nội dung ảnh hay chữ.

Biến môi trường (backend): mặc định TẮT, hành xử như trước.

| Biến | Ý nghĩa |
| --- | --- |
| `LAB_VLM_ENABLED` | `true` để bật (cần thêm 2 biến bên dưới) |
| `LAB_VLM_BASE_URL` | API kiểu OpenAI chat-completions, vd. `https://api.openai.com/v1`, `https://generativelanguage.googleapis.com/v1beta/openai`, `http://vllm:8000/v1` |
| `LAB_VLM_MODEL` | tên model |
| `LAB_VLM_API_KEY` | khoá API (bỏ trống nếu tự host không cần) |
| `LAB_VLM_TIMEOUT_MS` | mặc định 30000 |
| `LAB_VLM_REASONING_EFFORT` | tuỳ chọn (`minimal`/`low`/...); chỉ gửi khi đặt. Dùng cho model suy luận như Gemini 3.x |

Biến môi trường (sidecar, tuỳ chọn): `LAB_IMG_EDGE_TOP` / `LAB_IMG_EDGE_BOTTOM` / `LAB_IMG_EDGE_SIDE` (tỉ lệ dải mép), `LAB_IMG_REDACT_DET_MAX_HEIGHT` (mặc định 1600), `LAB_IMG_REDACT_OUT_SIDE` (mặc định 1024).

Lưu ý: (1) `confidence` do VLM tự báo, không phải xác suất đã hiệu chuẩn; (2) che mép + khung chữ có thể làm đen một phần phim — kiểm tra `stats.maskedFraction`
trong log sidecar, quá cao thì giảm tỉ lệ mép; (3) ảnh vẫn là dữ liệu y tế dù đã che: chọn nhà cung cấp có cam kết không lưu/không huấn luyện trên dữ liệu API
và kiểm tra yêu cầu pháp lý (Nghị định 13/2023/NĐ-CP) trước khi bật ở môi trường thật; (4) chưa kiểm thử với model Paddle thật và VLM thật — cần chạy bộ ảnh mẫu trước khi tin kết quả.

## Thay đổi hành vi
- `regions.header/table` trả về null.
- `ocrRawText` chỉ lưu vùng bảng.
- Ảnh gốc (còn PII) vẫn lưu S3/MinIO như cũ; `bbox` vẫn theo ảnh gốc.
- Trường họ tên, tuổi/năm sinh hoặc giới tính bị trống/không đọc được không tự làm từ chối phiếu; các trường có dữ liệu vẫn được đối chiếu. Nếu không đối chiếu được trường nào, `patientCheck.status` là `unverified`.

## Chưa kiểm thử
Độ chính xác ghép hàng/cột trên phiếu thật và RapidOCR thật (chất lượng tiếng Việt, hướng 90°/270°), build NestJS đầy đủ.
X-ray vẫn chạy Tesseract.

## Kiểm thử đã chạy (bản này)
- `ocr-sidecar`: `pytest` — toán học xoay/chỉnh nghiêng + ma trận `to_original` (ảnh lật ngang + nghiêng), kiểm tra tiện ích che PII, xác thực token (RapidOCR được giả lập, KHÔNG chạy model thật).
- `lab-ocr/pipeline/*.spec.ts` — đọc header, parse dòng OCR thành kết quả và hậu kiểm giá trị.
- Vẫn chưa kiểm thử: RapidOCR thật (chất lượng tiếng Việt, hướng 90°/270°), phiếu thật.

## Cấu hình OCR sidecar và timeout
| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `LAB_OCR_DET_MAX_HEIGHT` | `960` | Chiều cao tối đa ảnh đưa vào detection; recognition luôn cắt từ ảnh đầy đủ. |
| `LAB_OCR_DESKEW_MAX_HEIGHT` | `800` | Chiều cao ảnh cho lượt detection đo góc nghiêng. |
| `LAB_OCR_DET_LIMIT_SIDE_LEN` | `960` | Giới hạn cạnh dài trong bộ dò chữ để hạn chế tăng RAM. |
| `LAB_OCR_REC_BATCH_SIZE` | `2` | Số vùng chữ nhận dạng mỗi batch; tăng có thể tốn thêm RAM. |
| `LAB_OCR_HEADER_FRACTION` | `0.35` | Tỉ lệ phần đầu ảnh được dùng làm vùng header. |
| `LAB_OCR_SESSION_TTL` | `120` | Thời gian giữ ảnh/khung chữ giữa hai pha OCR (giây). |
| `LAB_OCR_MAX_SESSIONS` | `2` | Số phiên OCR tối đa được giữ trong bộ nhớ sidecar. |
| `LAB_OCR_SIDECAR_TIMEOUT_MS` | `180000` | Biến môi trường của backend; timeout cho mỗi request gọi sidecar. |

`/header` chạy detection một lần cho cả ảnh nhưng chỉ nhận dạng phần đầu phiếu; `/table` dùng lại khung chữ đó.
Lần build đầu cần mạng để tải model bản ONNX.
