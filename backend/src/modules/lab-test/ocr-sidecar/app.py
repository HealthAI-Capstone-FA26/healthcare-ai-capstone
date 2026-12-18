"""Dịch vụ OCR nội bộ (nối bước 1 và 2). CHỈ mở trong mạng nội bộ: header_lines chứa PII.

Chạy: uvicorn app:app --host 127.0.0.1 --port 8100
"""
import base64
import hmac
import logging
import os
import threading
import time
import uuid
from collections import OrderedDict

import cv2
import numpy as np
from fastapi import Depends, FastAPI, File, Header, HTTPException, UploadFile
from pydantic import BaseModel
from paddleocr import DocImgOrientationClassification, PaddleOCR

from step1_preprocess import preprocess
from step2_redact import NoTableError, find_table
from step2_redact_image import PiiRemainsError, TooMuchMaskedError, redact_medical_image

# Engine suy luận: "onnxruntime" (mặc định, nhanh hơn trên CPU) hoặc "paddle" (đường lui nếu cần so sánh/rollback).
ENGINE = os.environ.get("LAB_OCR_ENGINE", "onnxruntime")
# Chiều cao tối đa của ảnh đưa vào DETECTION. Recognition vẫn cắt chữ từ ảnh đầy đủ. 0 = không thu nhỏ.
DET_MAX_HEIGHT = int(os.environ.get("LAB_OCR_DET_MAX_HEIGHT", "0"))
# Detection chỉ để ĐO GÓC NGHIÊNG: góc không đổi theo tỉ lệ nên chạy trên ảnh nhỏ. 0 = không thu nhỏ.
DESKEW_MAX_HEIGHT = int(os.environ.get("LAB_OCR_DESKEW_MAX_HEIGHT", "1000"))
# Detection dùng bản small cho nhanh; đặt "PP-OCRv6_medium_det" để quay lại bản cũ. Recognition giữ medium (tiếng Việt).
DET_MODEL = os.environ.get("LAB_OCR_DET_MODEL", "PP-OCRv6_small_det")
REC_MODEL = "PP-OCRv6_medium_rec"  # đúng model mà lang="vi" vẫn chọn
REC_BATCH_SIZE = int(os.environ.get("LAB_OCR_REC_BATCH_SIZE", "6"))

orientation = DocImgOrientationClassification(model_name="PP-LCNet_x1_0_doc_ori", engine=ENGINE,
                                              enable_mkldnn=False)
# Khai báo tên model thì PaddleOCR bỏ qua `lang`, nên phải nêu cả detection lẫn recognition.
ocr = PaddleOCR(text_detection_model_name=DET_MODEL, text_recognition_model_name=REC_MODEL,
                use_doc_orientation_classify=False,
                use_doc_unwarping=False, use_textline_orientation=False,
                text_recognition_batch_size=REC_BATCH_SIZE, engine=ENGINE,
                enable_mkldnn=False)
lock = threading.Lock()  # predictor không an toàn khi gọi song song
app = FastAPI()
logger = logging.getLogger("uvicorn.error")
logger.info("OCR models: det=%s, rec=%s, engine=%s", DET_MODEL, REC_MODEL, ENGINE)


def require_internal_token(x_internal_token: str | None = Header(default=None)):
    """Nếu đặt LAB_OCR_SIDECAR_TOKEN thì mọi request phải gửi đúng header X-Internal-Token (phản hồi chứa PII).
    Không đặt -> giữ hành vi cũ (chỉ dựa vào việc bind 127.0.0.1) — nên đặt khi sidecar chạy container/mạng chung."""
    expected = os.environ.get("LAB_OCR_SIDECAR_TOKEN")
    if expected and not hmac.compare_digest(x_internal_token or "", expected):
        raise HTTPException(401, "UNAUTHORIZED")


def orient(img):
    res = orientation.predict(img)[0]
    angle = int(res["label_names"][0])
    code = {90: cv2.ROTATE_90_COUNTERCLOCKWISE, 180: cv2.ROTATE_180, 270: cv2.ROTATE_90_CLOCKWISE}.get(angle)
    return img if code is None else cv2.rotate(img, code)


def detect_polys(img, max_height=None):
    """Detection trên bản thu nhỏ (cao tối đa DET_MAX_HEIGHT); trả polygon theo toạ độ của `img`."""
    h, w = img.shape[:2]
    max_height = DET_MAX_HEIGHT if max_height is None else max_height
    scale = min(1.0, max_height / h) if max_height > 0 else 1.0
    small = img if scale == 1.0 else cv2.resize(img, (max(1, round(w * scale)), max_height),
                                                interpolation=cv2.INTER_AREA)
    polys = next(iter(ocr.paddlex_pipeline.text_det_model(small)))["dt_polys"]
    if scale == 1.0:
        return polys
    return [np.asarray(p, dtype=np.float32) * [w / small.shape[1], h / small.shape[0]] for p in polys]


def detect_skew_polys(img):
    return detect_polys(img, DESKEW_MAX_HEIGHT)


def bbox_of(poly):
    xs, ys = [int(p[0]) for p in poly], [int(p[1]) for p in poly]
    return [min(xs), min(ys), max(xs), max(ys)]


def detect_boxes(img):
    """Detection một lần cho cả ảnh -> danh sách khung chữ (chưa nhận dạng), theo thứ tự đọc."""
    polys = detect_polys(img)
    if len(polys) == 0:
        return []
    polys = ocr.paddlex_pipeline._sort_boxes(np.asarray(polys, dtype=np.float32))
    return [{"poly": p, "bbox": bbox_of(p)} for p in polys]


def recognize(img, boxes):
    """Nhận dạng các khung đã phát hiện, cắt từ ảnh đầy đủ độ phân giải."""
    if not boxes:
        return []
    pipeline = ocr.paddlex_pipeline
    crops = list(pipeline._crop_by_polys(img, [b["poly"] for b in boxes]))
    valid = [i for i, c in enumerate(crops) if c.size > 0]
    # xếp theo tỉ lệ rộng/cao để mỗi batch ít phải đệm (padding) nhất
    valid.sort(key=lambda i: crops[i].shape[1] / crops[i].shape[0])
    results = dict(zip(valid, pipeline.text_rec_model([crops[i] for i in valid])))
    return [{"text": results[i]["rec_text"], "confidence": float(results[i]["rec_score"]) * 100,
             "bbox": boxes[i]["bbox"]} for i in range(len(boxes)) if i in results]


@app.post("/prepare", dependencies=[Depends(require_internal_token)])
def prepare(file: UploadFile = File(...)):
    data = file.file.read()
    started = time.perf_counter()
    logger.info("OCR prepare received: %d bytes (chờ lock nếu đang có lượt khác)", len(data))
    try:
        with lock:
            preprocess_started = time.perf_counter()
            grey, to_original = preprocess(data, orient, detect_skew_polys)
            preprocess_seconds = time.perf_counter() - preprocess_started
            bgr = cv2.cvtColor(grey, cv2.COLOR_GRAY2BGR)
            ocr_started = time.perf_counter()
            lines = recognize(bgr, detect_boxes(bgr))
            ocr_seconds = time.perf_counter() - ocr_started
        top, bottom = find_table(lines, bgr.shape[0])
        logger.info(
            "OCR prepare completed: preprocess=%.2fs, recognition=%.2fs, total=%.2fs, image=%sx%s",
            preprocess_seconds,
            ocr_seconds,
            time.perf_counter() - started,
            bgr.shape[1],
            bgr.shape[0],
        )
    except NoTableError:
        raise HTTPException(422, "NO_TABLE")
    except ValueError:
        raise HTTPException(400, "IMAGE_INVALID")

    def center(l):
        return (l["bbox"][1] + l["bbox"][3]) / 2

    return {
        "headerLines": [l for l in lines if center(l) < top],
        "tableLines": [l for l in lines if top <= center(l) <= bottom],
        "toOriginal": to_original.tolist(),
    }


# ───────────── Chạy 2 pha: /header (đọc phần đầu) -> backend validate -> /table (đọc phần còn lại) ─────────────
HEADER_FRACTION = float(os.environ.get("LAB_OCR_HEADER_FRACTION", "0.35"))  # phần trên của ảnh coi là header
SESSION_TTL = 300  # giây
MAX_SESSIONS = 4
_sessions: "OrderedDict[str, dict]" = OrderedDict()
_sessions_lock = threading.Lock()


def _put_session(data: dict) -> str:
    sid = uuid.uuid4().hex
    now = time.time()
    with _sessions_lock:
        for k in [k for k, v in _sessions.items() if v["expires"] < now]:
            _sessions.pop(k, None)
        while len(_sessions) >= MAX_SESSIONS:
            _sessions.popitem(last=False)
        _sessions[sid] = {**data, "expires": now + SESSION_TTL}
    return sid


def _take_session(sid: str):
    with _sessions_lock:
        s = _sessions.pop(sid, None)
    return s if s and s["expires"] >= time.time() else None


def header_split(lines, crop_height: int):
    """Chọn dòng cắt giữa header và phần thân sao cho KHÔNG dòng chữ nào bị cắt đôi.
    Trả (các dòng header nằm trọn vẹn, y bắt đầu của phần thân)."""
    split = crop_height - 3
    while True:  # dòng chạm mép dưới của vùng cắt có thể đã bị cắt dở -> bỏ, và kéo mốc lên tới dòng đó
        dropped = [l for l in lines if l["bbox"][3] > split]
        new = min((l["bbox"][1] for l in dropped), default=split)
        if new >= split:
            break
        split = new
    split = max(0, int(split))
    return [l for l in lines if l["bbox"][3] <= split], split


class TableRequest(BaseModel):
    sessionId: str


@app.post("/header", dependencies=[Depends(require_internal_token)])
def header(file: UploadFile = File(...)):
    """Pha 1: tiền xử lý + phát hiện khung chữ cả ảnh, CHỈ nhận dạng phần đầu phiếu (họ tên, năm sinh, giới) để backend đối chiếu bệnh nhân trước."""
    data = file.file.read()
    started = time.perf_counter()
    logger.info("OCR header received: %d bytes", len(data))
    try:
        with lock:
            t0 = time.perf_counter()
            grey, to_original = preprocess(data, orient, detect_skew_polys)
            bgr = cv2.cvtColor(grey, cv2.COLOR_GRAY2BGR)
            t1 = time.perf_counter()
            h = bgr.shape[0]
            crop_h = max(1, int(h * HEADER_FRACTION))
            boxes = detect_boxes(bgr)
            t2 = time.perf_counter()
            top_boxes, split = header_split([b for b in boxes if b["bbox"][1] < crop_h], crop_h)
            kept = recognize(bgr, top_boxes)
            logger.info("OCR header stages: preprocess=%.2fs, detection=%.2fs, recognition=%.2fs",
                        t1 - t0, t2 - t1, time.perf_counter() - t2)
    except ValueError:
        raise HTTPException(400, "IMAGE_INVALID")
    rest = [b for b in boxes if b["bbox"][3] > split]
    sid = _put_session({"bgr": bgr, "boxes": rest, "header_lines": kept, "to_original": to_original})
    logger.info("OCR header completed: %.2fs, %d dòng, split_y=%d/%d", time.perf_counter() - started, len(kept), split, h)
    return {"sessionId": sid, "headerLines": kept, "toOriginal": to_original.tolist()}


@app.post("/table", dependencies=[Depends(require_internal_token)])
def table(req: TableRequest):
    """Pha 2 (chỉ chạy khi header hợp lệ): nhận dạng phần còn lại, dùng lại ảnh và khung chữ của pha 1."""
    sess = _take_session(req.sessionId)
    if sess is None:
        raise HTTPException(404, "SESSION_EXPIRED")
    started = time.perf_counter()
    bgr = sess["bgr"]
    with lock:
        body = recognize(bgr, sess["boxes"])
    lines = sess["header_lines"] + body
    try:
        top, bottom = find_table(lines, bgr.shape[0])
    except NoTableError:
        raise HTTPException(422, "NO_TABLE")
    logger.info("OCR table completed: %.2fs, %d dòng", time.perf_counter() - started, len(body))

    def center(l):
        return (l["bbox"][1] + l["bbox"][3]) / 2

    return {
        "headerLines": [l for l in lines if center(l) < top],
        "tableLines": [l for l in lines if top <= center(l) <= bottom],
        "toOriginal": sess["to_original"].tolist(),
    }


# ───────────── Che PII cho ảnh X-quang / siêu âm tim trước khi gửi VLM ngoài ─────────────
# Dò khung chữ ở độ phân giải thấp hơn (chữ cháy trên phim thường to); đặt 0 = không thu nhỏ.
REDACT_DET_MAX_HEIGHT = int(os.environ.get("LAB_IMG_REDACT_DET_MAX_HEIGHT", "1600"))
EDGE_TOP = float(os.environ.get("LAB_IMG_EDGE_TOP", "0.12"))
EDGE_BOTTOM = float(os.environ.get("LAB_IMG_EDGE_BOTTOM", "0.10"))
EDGE_SIDE = float(os.environ.get("LAB_IMG_EDGE_SIDE", "0.05"))
REDACT_OUT_SIDE = int(os.environ.get("LAB_IMG_REDACT_OUT_SIDE", "1024"))


def _detect_bboxes(img):
    return [bbox_of(p) for p in detect_polys(img, REDACT_DET_MAX_HEIGHT)]


def _read_lines(img):
    # xác minh: dò + nhận dạng ở độ phân giải đầy đủ (ảnh làm việc đã <= 2048px)
    return recognize(img, detect_boxes(img))


@app.post("/redact-image", dependencies=[Depends(require_internal_token)])
def redact_image(file: UploadFile = File(...)):
    """Trả ảnh JPEG xám đã che PII (base64). 422 PII_REDACTION_FAILED = còn chữ đọc được -> backend KHÔNG được gửi ảnh ra ngoài."""
    data = file.file.read()
    started = time.perf_counter()
    logger.info("Image redact received: %d bytes", len(data))
    try:
        with lock:
            jpeg, stats = redact_medical_image(data, _detect_bboxes, _read_lines, top=EDGE_TOP, bottom=EDGE_BOTTOM,
                                               side=EDGE_SIDE, out_side=REDACT_OUT_SIDE)
    except ValueError:
        raise HTTPException(400, "IMAGE_INVALID")
    except PiiRemainsError:
        logger.warning("Image redact: còn chữ đọc được sau khi che -> từ chối (%.2fs)", time.perf_counter() - started)
        raise HTTPException(422, "PII_REDACTION_FAILED")
    except TooMuchMaskedError:
        logger.warning("Image redact: che quá nhiều (> 60%% ảnh) -> từ chối (%.2fs)", time.perf_counter() - started)
        raise HTTPException(422, "IMAGE_TOO_REDACTED")
    logger.info("Image redact completed: %.2fs, stats=%s", time.perf_counter() - started, stats)
    return {"imageBase64": base64.b64encode(jpeg).decode("ascii"), "mime": "image/jpeg", "stats": stats}
