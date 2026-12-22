"""Che PII cho ảnh X-quang / siêu âm tim TRƯỚC khi gửi sang VLM bên ngoài (fail-closed).

Phân loại loại ảnh không cần đọc chữ trên ảnh -> che TOÀN BỘ chữ, không cố lọc "chữ nào là PII".

Lớp 0: giải mã rồi mã hoá lại chỉ từ pixel -> mất sạch EXIF/ICC/metadata nhúng; thu nhỏ để giảm chi phí dò chữ.
Lớp 1: tô đen dải mép (trên/dưới/hai bên) — nơi tên, ngày sinh, mã BN, logo bệnh viện thường được cháy lên phim/màn hình máy siêu âm.
Lớp 2: tô đen QR/barcode.
Lớp 3: dò chữ trên ảnh ở 3 hướng (0°, 90°, 270°) và tô đen mọi khung chữ tìm được (kể cả chữ dọc).
Lớp 4 (xác minh): đọc lại ảnh ĐÃ che; còn chữ đọc được -> che thêm rồi đọc lại; sau khi che thêm mà vẫn còn -> PiiRemainsError
        (caller KHÔNG được gửi ảnh đi).
Lớp 5: chuyển xám + thu nhỏ + mã hoá JPEG mới (không mang metadata).
Không log nội dung chữ; stats chỉ chứa số đếm.
"""
import os
import cv2
import numpy as np

from step2_redact import code_boxes

MAX_WORK_SIDE = int(os.environ.get("LAB_IMG_REDACT_MAX_WORK_SIDE", "1600"))  # ảnh lớn hơn bị thu nhỏ ngay từ đầu để tiết kiệm RAM
MAX_PIXELS = 60_000_000   # chặn ảnh "bom giải nén"
MIN_SIDE = 64
MAX_VERIFY_ROUNDS = 2     # số lần che thêm sau khi xác minh còn thấy chữ
MIN_TEXT_CHARS = 3        # dòng có >= ngần này ký tự chữ/số (và đủ tin cậy) được coi là "còn chữ"
MIN_TEXT_CONF = 45.0      # thang 0–100, cùng thang với recognize() của app.py
MAX_TEXT_BOX_AREA = 0.10  # khung 'chữ' chiếm > 10% diện tích ảnh là dương tính giả của bộ dò; bỏ qua, lớp xác minh sẽ che đúng dòng chữ thật bên trong
MAX_MASKED_FRACTION = 0.60  # che quá nhiều thì ảnh vô dụng cho phân loại -> từ chối, không gửi ảnh gần như đen cho VLM


class PiiRemainsError(Exception):
    """Sau khi che nhiều vòng vẫn còn chữ đọc được -> không được gửi ảnh ra ngoài."""


class TooMuchMaskedError(Exception):
    """Ảnh sau khi che gần như đen -> không còn giá trị phân loại; caller coi như 'không kiểm tra được'."""

    def __init__(self, fraction: float):
        super().__init__()
        self.fraction = fraction


def decode(data: bytes):
    arr = np.frombuffer(data, np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR) if arr.size else None
    if img is None:
        raise ValueError("IMAGE_INVALID")
    h, w = img.shape[:2]
    if min(h, w) < MIN_SIDE or h * w > MAX_PIXELS:
        raise ValueError("IMAGE_INVALID")
    side = max(h, w)
    if side > MAX_WORK_SIDE:
        scale = MAX_WORK_SIDE / side
        img = cv2.resize(img, (max(1, round(w * scale)), max(1, round(h * scale))), interpolation=cv2.INTER_AREA)
    return img


def edge_bands(h, w, top, bottom, side):
    """Dải mép che cố định (toạ độ x0,y0,x1,y1). Tỉ lệ 0 = bỏ dải đó."""
    out = []
    if top > 0:
        out.append((0, 0, w, round(h * top)))
    if bottom > 0:
        out.append((0, h - round(h * bottom), w, h))
    if side > 0:
        out.append((0, 0, round(w * side), h))
        out.append((w - round(w * side), 0, w, h))
    return out


def padded(bbox, pad):
    x0, y0, x1, y1 = bbox
    return (x0 - pad, y0 - pad, x1 + pad, y1 + pad)


def mask(img, rects):
    h, w = img.shape[:2]
    out = img.copy()
    for x0, y0, x1, y1 in rects:
        x0, y0, x1, y1 = max(0, int(x0)), max(0, int(y0)), min(w, int(x1)), min(h, int(y1))
        if x1 > x0 and y1 > y0:
            cv2.rectangle(out, (x0, y0), (x1 - 1, y1 - 1), (0, 0, 0), -1)
    return out


def has_text(line) -> bool:
    chars = sum(c.isalnum() for c in line["text"])
    return chars >= MIN_TEXT_CHARS and line["confidence"] >= MIN_TEXT_CONF


def masked_fraction(img, original) -> float:
    """Tỉ lệ pixel nội dung bị chuyển thành đen, không tính vùng đen vốn có trong ảnh X-quang."""
    was_visible = np.any(original != 0, axis=2)
    is_masked = img.max(axis=2) == 0
    return float(np.count_nonzero(was_visible & is_masked)) / (img.shape[0] * img.shape[1])


def redact_medical_image(data: bytes, detect_bboxes, read_lines, *, top=0.12, bottom=0.10, side=0.05,
                         out_side=1024, quality=85):
    """detect_bboxes(img)->[[x0,y0,x1,y1],...] (chỉ dò khung chữ, nhanh);
    read_lines(img)->[{"text","confidence","bbox"},...] (dò + nhận dạng, dùng để xác minh).
    Trả (jpeg_bytes, stats). Ném ValueError('IMAGE_INVALID') / PiiRemainsError."""
    img = decode(data)
    h, w = img.shape[:2]
    original = img.copy()
    pad = max(8, round(0.008 * max(h, w)))
    stats = {"edgeBands": 0, "codesMasked": 0, "textBoxesMasked": 0, "oversizeBoxesSkipped": 0, "verifyRounds": 0}

    bands = edge_bands(h, w, top, bottom, side)
    stats["edgeBands"] = len(bands)
    codes = [tuple(map(float, b)) for b in code_boxes(img)]
    stats["codesMasked"] = len(codes)
    img = mask(img, bands + codes)

    for k in (0, 1, 3):  # 0°, 90° ngược chiều kim đồng hồ, 270° -> bắt cả chữ dọc
        rot = np.ascontiguousarray(np.rot90(img, k))
        boxes = detect_bboxes(rot)
        small = [b for b in boxes if (b[2] - b[0]) * (b[3] - b[1]) <= MAX_TEXT_BOX_AREA * h * w]
        stats["oversizeBoxesSkipped"] += len(boxes) - len(small)
        boxes = small
        stats["textBoxesMasked"] += len(boxes)
        rot = mask(rot, [padded(b, pad) for b in boxes])
        img = np.ascontiguousarray(np.rot90(rot, -k))

    for attempt in range(MAX_VERIFY_ROUNDS + 1):
        residual = [l for l in read_lines(img) if has_text(l)]
        if not residual:
            break
        if attempt == MAX_VERIFY_ROUNDS:
            raise PiiRemainsError()
        stats["verifyRounds"] += 1
        stats["textBoxesMasked"] += len(residual)
        img = mask(img, [padded(l["bbox"], pad * 2) for l in residual])

    stats["maskedFraction"] = round(masked_fraction(img, original), 3)
    if stats["maskedFraction"] > MAX_MASKED_FRACTION:
        raise TooMuchMaskedError(stats["maskedFraction"])
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    side_now = max(gray.shape)
    if side_now > out_side:
        s = out_side / side_now
        gray = cv2.resize(gray, (max(1, round(gray.shape[1] * s)), max(1, round(gray.shape[0] * s))),
                          interpolation=cv2.INTER_AREA)
    ok, buf = cv2.imencode(".jpg", gray, [cv2.IMWRITE_JPEG_QUALITY, quality])
    if not ok:
        raise ValueError("IMAGE_INVALID")
    stats["outWidth"], stats["outHeight"] = int(gray.shape[1]), int(gray.shape[0])
    return buf.tobytes(), stats
