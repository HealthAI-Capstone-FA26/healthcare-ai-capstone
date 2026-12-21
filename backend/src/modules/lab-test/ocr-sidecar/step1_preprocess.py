"""BƯỚC 1 — Tiền xử lý: xoay đúng chiều -> chỉnh nghiêng -> xám + cân bằng sáng.

Giữ ma trận `to_original` để đổi toạ độ bbox về ẢNH GỐC (FE vẫn vẽ khung như cũ).
Không nhị phân hoá ảnh: dễ làm mất dấu thập phân '.' ','.
"""
import math
import os
import cv2
import numpy as np

TARGET_WIDTH = int(os.environ.get("LAB_OCR_TARGET_WIDTH", "1400"))
MAX_WORK_SIDE = int(os.environ.get("LAB_OCR_MAX_WORK_SIDE", "1800"))  # hạ ảnh quá lớn để tiết kiệm RAM trên CPU
MAX_UPSCALE = float(os.environ.get("LAB_OCR_MAX_UPSCALE", "1.5"))     # không phóng to ảnh nhỏ quá 1.5x (tránh tràn RAM)


def decode(data: bytes) -> np.ndarray:
    # IMREAD_COLOR tự áp dụng EXIF orientation
    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("IMAGE_INVALID")
    return img


def quarter_turns(original: np.ndarray, corrected: np.ndarray) -> int:
    """Tìm số lần np.rot90 (ngược chiều kim đồng hồ) mà PaddleOCR đã áp dụng.
    So ảnh thật thay vì tin vào quy ước dấu của trường `angle`."""
    best, best_diff = 0, float("inf")
    for k in range(4):
        cand = np.rot90(original, k)
        if cand.shape != corrected.shape:
            continue
        diff = float(np.mean(cv2.absdiff(np.ascontiguousarray(cand), corrected)))
        if diff < best_diff:
            best, best_diff = k, diff
    return best


def rot90_matrix(k: int, w: int, h: int) -> np.ndarray:
    """Ma trận 3x3: toạ độ ảnh gốc (w x h) -> ảnh sau np.rot90(k)."""
    return np.array({
        0: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
        1: [[0, 1, 0], [-1, 0, w - 1], [0, 0, 1]],
        2: [[-1, 0, w - 1], [0, -1, h - 1], [0, 0, 1]],
        3: [[0, -1, h - 1], [1, 0, 0], [0, 0, 1]],
    }[k % 4], dtype=float)


def skew_angle(polys) -> float:
    """Góc nghiêng (độ) = trung vị góc cạnh trên của các khung chữ dài."""
    angles = []
    for p in polys:
        (x0, y0), (x1, y1) = p[0], p[1]
        if abs(x1 - x0) >= 40:
            a = math.degrees(math.atan2(y1 - y0, x1 - x0))
            if abs(a) <= 20:
                angles.append(a)
    return float(np.median(angles)) if angles else 0.0


def deskew(img: np.ndarray, angle: float):
    h, w = img.shape[:2]
    if abs(angle) < 0.4:
        return img, np.eye(3)
    m = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
    cos, sin = abs(m[0, 0]), abs(m[0, 1])
    nw, nh = int(h * sin + w * cos), int(h * cos + w * sin)
    m[0, 2] += nw / 2 - w / 2
    m[1, 2] += nh / 2 - h / 2
    out = cv2.warpAffine(img, m, (nw, nh), flags=cv2.INTER_CUBIC, borderValue=(255, 255, 255))
    return out, np.vstack([m, [0, 0, 1]])


def enhance(img: np.ndarray):
    """Xám -> khử bóng (chia cho nền) -> CLAHE nhẹ -> phóng về TARGET_WIDTH."""
    grey = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    background = cv2.GaussianBlur(grey, (0, 0), sigmaX=max(15, grey.shape[1] / 40))
    flat = cv2.divide(grey, background, scale=240)
    out = cv2.createCLAHE(clipLimit=1.5, tileGridSize=(8, 8)).apply(flat)
    scale = min(TARGET_WIDTH / out.shape[1], MAX_UPSCALE)
    if abs(scale - 1.0) > 1e-3:
        out = cv2.resize(out, None, fx=scale, fy=scale,
                         interpolation=cv2.INTER_CUBIC if scale > 1 else cv2.INTER_AREA)
    return out, np.diag([scale, scale, 1.0])


def preprocess(data: bytes, orient_fn, detect_fn):
    """orient_fn(bgr) -> ảnh đã xoay 0/90/180/270; detect_fn(bgr) -> list polygon chữ."""
    full = decode(data)
    fh, fw = full.shape[:2]
    r = min(1.0, MAX_WORK_SIDE / max(fh, fw))
    original = full if r == 1.0 else cv2.resize(full, None, fx=r, fy=r, interpolation=cv2.INTER_AREA)
    m_down = np.diag([original.shape[1] / fw, original.shape[0] / fh, 1.0])  # ảnh gốc -> ảnh làm việc
    h, w = original.shape[:2]
    k = quarter_turns(original, orient_fn(original))
    upright = np.ascontiguousarray(np.rot90(original, k))
    straight, m_skew = deskew(upright, skew_angle(detect_fn(upright)))
    processed, m_scale = enhance(straight)
    to_processed = m_scale @ m_skew @ rot90_matrix(k, w, h) @ m_down
    return processed, np.linalg.inv(to_processed)
