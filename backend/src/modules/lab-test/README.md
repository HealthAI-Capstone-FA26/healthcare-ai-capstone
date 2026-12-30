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

## Phân loại ảnh X-quang / siêu âm tim bằng VLM (không qua sidecar)

Luồng: ảnh gốc -> `lab-ocr/vlm/image-sanitize.ts` (xoay theo EXIF, cắt mép, chuyển xám, <= 1024px, JPEG mới không metadata) -> VLM -> `{image_type, view, confidence}`.
`image_type` ∈ `CHEST_XRAY` | `ECHOCARDIOGRAM` | `INVALID`; phim nghiêng và siêu âm tim bị từ chối ở luồng X-quang ngực thẳng.

**Giả định:** ảnh không in thông tin định danh. Bước này KHÔNG dò/che chữ giữa ảnh; thêm máy chụp hoặc nguồn ảnh mới thì phải kiểm tra lại.

VLM tắt/lỗi -> vẫn nhận ảnh, cảnh báo `MODEL_CHECK_UNAVAILABLE`. Siêu âm tim được phân loại khi đính kèm ảnh, cùng quy tắc với X-quang: loại khác `ECHOCARDIOGRAM` với độ tin cậy từ 50% -> 422; cảnh báo trả trong `warnings`. Mô hình không nhận là phim ngực thẳng với độ tin cậy dưới 50% -> cảnh báo `MODEL_CHECK_UNCERTAIN`.

Tỉ lệ cắt mép (biến môi trường backend, 0–0.4): `LAB_IMG_EDGE_TOP` (0.12), `LAB_IMG_EDGE_BOTTOM` (0.10), `LAB_IMG_EDGE_SIDE` (0.05).

Biến môi trường (backend): mặc định TẮT, hành xử như trước.

| Biến | Ý nghĩa |
| --- | --- |
| `LAB_VLM_ENABLED` | `true` để bật (cần thêm 2 biến bên dưới) |
| `LAB_VLM_BASE_URL` | API kiểu OpenAI chat-completions, vd. `https://api.openai.com/v1`, `https://generativelanguage.googleapis.com/v1beta/openai`, `http://vllm:8000/v1` |
| `LAB_VLM_MODEL` | tên model |
| `LAB_VLM_API_KEY` | khoá API (bỏ trống nếu tự host không cần) |
| `LAB_VLM_TIMEOUT_MS` | mặc định 30000 |
| `LAB_VLM_REASONING_EFFORT` | tuỳ chọn (`minimal`/`low`/...); chỉ gửi khi đặt. Dùng cho model suy luận như Gemini 3.x |

Lưu ý: `confidence` do VLM tự báo, chưa hiệu chuẩn. Ảnh vẫn là dữ liệu y tế: chọn nhà cung cấp không lưu/không huấn luyện trên dữ liệu API và kiểm tra Nghị định 13/2023/NĐ-CP cùng quy định hiện hành trước khi bật ở môi trường thật.

## Thay đổi hành vi
- `regions.header/table` trả về null.
- `ocrRawText` chỉ lưu vùng bảng.
- Ảnh gốc (còn PII) vẫn lưu S3/MinIO như cũ; `bbox` vẫn theo ảnh gốc.
- Trường họ tên, tuổi/năm sinh hoặc giới tính bị trống/không đọc được không tự làm từ chối phiếu; các trường có dữ liệu vẫn được đối chiếu. Nếu không đối chiếu được trường nào, `patientCheck.status` là `unverified`.

## Chưa kiểm thử
Độ chính xác ghép hàng/cột trên phiếu thật và RapidOCR thật (chất lượng tiếng Việt, hướng 90°/270°), build NestJS đầy đủ.
X-quang không còn dùng heuristic hay Tesseract; VLM là lớp kiểm tra nội dung duy nhất.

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
