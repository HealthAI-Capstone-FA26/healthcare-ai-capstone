"""Dịch vụ OCR nội bộ (nối bước 1 và 2). CHỈ mở trong mạng nội bộ: header_lines chứa PII.

Chạy bằng RapidOCR + ONNX Runtime (không cài PaddlePaddle) để tối ưu RAM (~150-250MB, phù hợp Render 512MB).
Chạy: uvicorn app:app --host 127.0.0.1 --port 8100 --workers 1
"""
import base64
import gc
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
from rapidocr import EngineType, LangRec, ModelType, OCRVersion, RapidOCR

from step1_preprocess import preprocess
from step2_redact import NoTableError, find_table
from step2_redact_image import PiiRemainsError, TooMuchMaskedError, redact_medical_image

# Chiều cao tối đa của ảnh đưa vào DETECTION. Recognition vẫn cắt chữ từ ảnh đầy đủ.
DET_MAX_HEIGHT = int(os.environ.get("LAB_OCR_DET_MAX_HEIGHT", "960"))
# Detection chỉ để ĐO GÓC NGHIÊNG: góc không đổi theo tỉ lệ nên chạy trên ảnh nhỏ.
DESKEW_MAX_HEIGHT = int(os.environ.get("LAB_OCR_DESKEW_MAX_HEIGHT", "800"))
# Giới hạn cạnh dài tối đa trong bộ dò chữ DBNet của RapidOCR để tránh spike RAM.
DET_LIMIT_SIDE_LEN = int(os.environ.get("LAB_OCR_DET_LIMIT_SIDE_LEN", "960"))
REC_BATCH_SIZE = int(os.environ.get("LAB_OCR_REC_BATCH_SIZE", "2"))
THREADS = int(os.environ.get("LAB_OCR_THREADS", "1"))

OCR_PARAMS = {
    "Global.use_det": True,
    "Global.use_cls": False,
    "Global.use_rec": True,
    "Det.engine_type": EngineType.ONNXRUNTIME,
    "Det.ocr_version": OCRVersion.PPOCRV5,
    "Det.model_type": ModelType.MOBILE,
    "Det.limit_side_len": DET_LIMIT_SIDE_LEN,
    "Det.limit_type": "max",
    "Rec.engine_type": EngineType.ONNXRUNTIME,
    "Rec.lang_type": LangRec.LATIN,
    "Rec.ocr_version": OCRVersion.PPOCRV5,
    "Rec.model_type": ModelType.MOBILE,
    "Rec.rec_batch_num": REC_BATCH_SIZE,
    "EngineConfig.onnxruntime.intra_op_num_threads": THREADS,
    "EngineConfig.onnxruntime.inter_op_num_threads": 1,
}

ocr = RapidOCR(params=OCR_PARAMS)
lock = threading.Lock()  # predictor không an toàn khi gọi song song
app = FastAPI()
logger = logging.getLogger("uvicorn.error")
logger.info(
    "OCR engine: RapidOCR ONNXRuntime (PP-OCRv5 mobile, lang=latin, det_max_h=%d, limit_side=%d, rec_batch=%d)",
    DET_MAX_HEIGHT,
    DET_LIMIT_SIDE_LEN,
    REC_BATCH_SIZE,
)


def require_internal_token(x_internal_token: str | None = Header(default=None)):
    """Nếu đặt LAB_OCR_SIDECAR_TOKEN thì mọi request phải gửi đúng header X-Internal-Token (phản hồi chứa PII).
    Không đặt -> giữ hành vi cũ (chỉ dựa vào việc bind 127.0.0.1) — nên đặt khi sidecar chạy container/mạng chung."""
    expected = os.environ.get("LAB_OCR_SIDECAR_TOKEN")
    if expected and not hmac.compare_digest(x_internal_token or "", expected):
        raise HTTPException(401, "UNAUTHORIZED")


@app.api_route("/health", methods=["GET", "HEAD"])
def health():
    return {"status": "ok", "engine": "rapidocr-onnxruntime"}


def orient(img):
    """EXIF orientation đã được áp dụng sẵn trong cv2.imdecode(..., IMREAD_COLOR);
    không load thêm model DocImgOrientationClassification thứ 3 để tiết kiệm RAM cho Render 512MB."""
    return img


def _ensure_bgr(img: np.ndarray) -> np.ndarray:
    if img.ndim == 2:
        return cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    return img


def detect_polys(img, max_height=None):
    """Detection trên bản thu nhỏ (cao tối đa DET_MAX_HEIGHT); trả polygon theo toạ độ của `img`."""
    h, w = img.shape[:2]
    max_height = DET_MAX_HEIGHT if max_height is None else max_height
    scale = min(1.0, max_height / h) if max_height > 0 else 1.0
    small = (
        img
        if scale == 1.0
        else cv2.resize(img, (max(1, round(w * scale)), max_height), interpolation=cv2.INTER_AREA)
    )
    res = ocr(_ensure_bgr(small), use_det=True, use_cls=False, use_rec=False)
    boxes = getattr(res, "boxes", None)
    if boxes is None or len(boxes) == 0:
        return []
    if scale == 1.0:
        return [np.asarray(p, dtype=np.float32) for p in boxes]
    sx = w / small.shape[1]
    sy = h / small.shape[0]
    return [np.asarray(p, dtype=np.float32) * np.array([sx, sy], dtype=np.float32) for p in boxes]


def detect_skew_polys(img):
    return detect_polys(img, DESKEW_MAX_HEIGHT)


def bbox_of(poly):
    xs, ys = [int(p[0]) for p in poly], [int(p[1]) for p in poly]
    return [min(xs), min(ys), max(xs), max(ys)]


def sort_boxes(polys):
    """Sắp xếp khung chữ từ trên xuống dưới, trái sang phải (giống _sort_boxes của PaddleOCR)."""
    items = sorted(polys, key=lambda p: (float(p[0][1]), float(p[0][0])))
    for i in range(len(items) - 1):
        for j in range(i, -1, -1):
            if abs(float(items[j + 1][0][1]) - float(items[j][0][1])) < 10 and float(
                items[j + 1][0][0]
            ) < float(items[j][0][0]):
                items[j], items[j + 1] = items[j + 1], items[j]
            else:
                break
    return items


def crop_poly(img: np.ndarray, poly) -> np.ndarray:
    """Cắt và nắn thẳng vùng chữ theo 4 đỉnh polygon (chuẩn perspective crop của PaddleOCR)."""
    pts = np.asarray(poly, dtype=np.float32).reshape(4, 2)
    w = int(max(np.linalg.norm(pts[0] - pts[1]), np.linalg.norm(pts[2] - pts[3])))
    h = int(max(np.linalg.norm(pts[0] - pts[3]), np.linalg.norm(pts[1] - pts[2])))
    if w <= 0 or h <= 0:
        return np.empty((0, 0, 3), dtype=np.uint8)
    dst = np.array([[0, 0], [w, 0], [w, h], [0, h]], dtype=np.float32)
    m = cv2.getPerspectiveTransform(pts, dst)
    crop = cv2.warpPerspective(img, m, (w, h), borderMode=cv2.BORDER_REPLICATE, flags=cv2.INTER_CUBIC)
    if crop.shape[0] * 1.0 / max(1, crop.shape[1]) >= 1.5:
        crop = np.rot90(crop)
    return _ensure_bgr(crop)


def detect_boxes(img):
    """Detection một lần cho cả ảnh -> danh sách khung chữ (chưa nhận dạng), theo thứ tự đọc."""
    polys = detect_polys(img)
    if len(polys) == 0:
        return []
    polys = sort_boxes(polys)
    return [{"poly": p, "bbox": bbox_of(p)} for p in polys]


def recognize(img, boxes):
    """Nhận dạng từng khung đã phát hiện, cắt trực tiếp từ ảnh đầy đủ độ phân giải (tránh giữ tất cả crops cùng lúc trong RAM)."""
    if not boxes:
        return []
    out = []
    for b in boxes:
        crop = crop_poly(img, b["poly"])
        if crop.size == 0:
            continue
        res = ocr(crop, use_det=False, use_cls=False, use_rec=True)
        txts = getattr(res, "txts", None)
        scores = getattr(res, "scores", None)
        if txts and len(txts) > 0:
            score = float(scores[0]) if scores and len(scores) > 0 else 0.0
            out.append({"text": str(txts[0]), "confidence": score * 100.0, "bbox": b["bbox"]})
    return out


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
            ocr_started = time.perf_counter()
            lines = recognize(grey, detect_boxes(grey))
            ocr_seconds = time.perf_counter() - ocr_started
        h, w = grey.shape[:2]
        top, bottom = find_table(lines, h)
        logger.info(
            "OCR prepare completed: preprocess=%.2fs, recognition=%.2fs, total=%.2fs, image=%sx%s",
            preprocess_seconds,
            ocr_seconds,
            time.perf_counter() - started,
            w,
            h,
        )
    except NoTableError:
        raise HTTPException(422, "NO_TABLE")
    except ValueError:
        raise HTTPException(400, "IMAGE_INVALID")
    finally:
        gc.collect()

    def center(l):
        return (l["bbox"][1] + l["bbox"][3]) / 2

    return {
        "headerLines": [l for l in lines if center(l) < top],
        "tableLines": [l for l in lines if top <= center(l) <= bottom],
        "toOriginal": to_original.tolist(),
    }


# ───────────── Chạy 2 pha: /header (đọc phần đầu) -> backend validate -> /table (đọc phần còn lại) ─────────────
HEADER_FRACTION = float(os.environ.get("LAB_OCR_HEADER_FRACTION", "0.35"))  # phần trên của ảnh coi là header
SESSION_TTL = int(os.environ.get("LAB_OCR_SESSION_TTL", "120"))  # giây
MAX_SESSIONS = int(os.environ.get("LAB_OCR_MAX_SESSIONS", "2"))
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
            t1 = time.perf_counter()
            h = grey.shape[0]
            crop_h = max(1, int(h * HEADER_FRACTION))
            boxes = detect_boxes(grey)
            t2 = time.perf_counter()
            top_boxes, split = header_split([b for b in boxes if b["bbox"][1] < crop_h], crop_h)
            kept = recognize(grey, top_boxes)
            logger.info(
                "OCR header stages: preprocess=%.2fs, detection=%.2fs, recognition=%.2fs",
                t1 - t0,
                t2 - t1,
                time.perf_counter() - t2,
            )
    except ValueError:
        raise HTTPException(400, "IMAGE_INVALID")
    rest = [b for b in boxes if b["bbox"][3] > split]
    # Lưu ảnh xám 1 kênh thay vì BGR 3 kênh để giảm 3x RAM session
    sid = _put_session({"grey": grey, "boxes": rest, "header_lines": kept, "to_original": to_original})
    logger.info("OCR header completed: %.2fs, %d dòng, split_y=%d/%d", time.perf_counter() - started, len(kept), split, h)
    return {"sessionId": sid, "headerLines": kept, "toOriginal": to_original.tolist()}


@app.post("/table", dependencies=[Depends(require_internal_token)])
def table(req: TableRequest):
    """Pha 2 (chỉ chạy khi header hợp lệ): nhận dạng phần còn lại, dùng lại ảnh và khung chữ của pha 1."""
    sess = _take_session(req.sessionId)
    if sess is None:
        raise HTTPException(404, "SESSION_EXPIRED")
    started = time.perf_counter()
    grey = sess["grey"]
    try:
        with lock:
            body = recognize(grey, sess["boxes"])
        lines = sess["header_lines"] + body
        try:
            top, bottom = find_table(lines, grey.shape[0])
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
    finally:
        del grey, sess
        gc.collect()


# ───────────── Che PII cho ảnh X-quang / siêu âm tim trước khi gửi VLM ngoài ─────────────
# Dò khung chữ ở độ phân giải thấp hơn (chữ cháy trên phim thường to); mặc định 960 để giữ RAM thấp.
REDACT_DET_MAX_HEIGHT = int(os.environ.get("LAB_IMG_REDACT_DET_MAX_HEIGHT", "960"))
EDGE_TOP = float(os.environ.get("LAB_IMG_EDGE_TOP", "0.12"))
EDGE_BOTTOM = float(os.environ.get("LAB_IMG_EDGE_BOTTOM", "0.10"))
EDGE_SIDE = float(os.environ.get("LAB_IMG_EDGE_SIDE", "0.05"))
REDACT_OUT_SIDE = int(os.environ.get("LAB_IMG_REDACT_OUT_SIDE", "1024"))


def _detect_bboxes(img):
    return [bbox_of(p) for p in detect_polys(img, REDACT_DET_MAX_HEIGHT)]


def _read_lines(img):
    return recognize(img, detect_boxes(img))


@app.post("/redact-image", dependencies=[Depends(require_internal_token)])
def redact_image(file: UploadFile = File(...)):
    """Trả ảnh JPEG xám đã che PII (base64). 422 PII_REDACTION_FAILED = còn chữ đọc được -> backend KHÔNG được gửi ảnh ra ngoài."""
    data = file.file.read()
    started = time.perf_counter()
    logger.info("Image redact received: %d bytes", len(data))
    try:
        with lock:
            jpeg, stats = redact_medical_image(
                data,
                _detect_bboxes,
                _read_lines,
                top=EDGE_TOP,
                bottom=EDGE_BOTTOM,
                side=EDGE_SIDE,
                out_side=REDACT_OUT_SIDE,
            )
    except ValueError:
        raise HTTPException(400, "IMAGE_INVALID")
    except PiiRemainsError:
        logger.warning("Image redact: còn chữ đọc được sau khi che -> từ chối (%.2fs)", time.perf_counter() - started)
        raise HTTPException(422, "PII_REDACTION_FAILED")
    except TooMuchMaskedError as e:
        logger.warning(
            "Image redact: che quá nhiều (%.1f%% ảnh, ngưỡng 60%%) -> từ chối (%.2fs)",
            e.fraction * 100,
            time.perf_counter() - started,
        )
        raise HTTPException(422, "IMAGE_TOO_REDACTED")
    finally:
        gc.collect()
    logger.info("Image redact completed: %.2fs, stats=%s", time.perf_counter() - started, stats)
    return {"imageBase64": base64.b64encode(jpeg).decode("ascii"), "mime": "image/jpeg", "stats": stats}
