import math, sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import cv2, numpy as np
from step1_preprocess import rot90_matrix, skew_angle, deskew, preprocess
from step2_redact import redact_and_crop, find_table, NoTableError

# ───────── STEP 1: toán học xoay / chỉnh nghiêng ─────────
def test_rot90_matrix_maps_pixel_like_np_rot90():
    h, w = 40, 60
    for k in range(4):
        img = np.zeros((h, w), np.uint8); img[5, 10] = 255          # (x=10, y=5)
        rot = np.rot90(img, k)
        ys, xs = np.nonzero(rot)
        p = rot90_matrix(k, w, h) @ np.array([10, 5, 1.0])
        assert (round(p[0]), round(p[1])) == (xs[0], ys[0]), f"k={k}"

def test_deskew_straightens_text_lines():
    for a in (-4.0, -1.0, 0.5, 3.0, 9.0):
        # đường chữ nằm ngang quay đi a độ (cùng quy ước ảnh: y hướng xuống) quanh tâm ảnh
        h, w = 1000, 1400
        m = cv2.getRotationMatrix2D((w / 2, h / 2), -a, 1.0)     # quay theo chiều kim đồng hồ a độ -> cạnh trên có atan2 = +a
        pts = np.array([[100, 300, 1], [900, 300, 1]], float)
        tilted = (m @ pts.T).T
        poly = [list(tilted[0]), list(tilted[1]), list(tilted[1] + [0, 30]), list(tilted[0] + [0, 30])]
        est = skew_angle([poly])
        assert abs(est - a) < 0.1, (a, est)
        _, m3 = deskew(np.zeros((h, w, 3), np.uint8), est)
        out = (m3 @ np.c_[tilted, np.ones(2)].T).T
        resid = math.degrees(math.atan2(out[1][1] - out[0][1], out[1][0] - out[0][0]))
        assert abs(resid) < 0.2 or abs(est) < 0.4, (a, est, resid)

def _marker_image(w=1200, h=1600):
    img = np.full((h, w, 3), 255, np.uint8)
    cv2.rectangle(img, (200, 300), (260, 360), (0, 0, 0), -1)        # mốc đen, tâm (230, 330)
    cv2.putText(img, "TEST", (500, 800), cv2.FONT_HERSHEY_SIMPLEX, 3, (0, 0, 0), 6)
    return img

def _centroid_dark(img):
    g = img if img.ndim == 2 else cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    # chỉ lấy khối đen đặc (mốc), bỏ chữ: tìm contour lớn nhất
    _, b = cv2.threshold(g, 60, 255, cv2.THRESH_BINARY_INV)
    n, lab, stats, cent = cv2.connectedComponentsWithStats(b)
    i = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
    return cent[i]

def test_preprocess_to_original_roundtrip_with_sideways_and_tilt():
    upright = _marker_image()
    for k in (0, 1, 2, 3):
        for tilt in (0.0, 2.5, -3.0):
            h, w = upright.shape[:2]
            m = cv2.getRotationMatrix2D((w / 2, h / 2), -tilt, 1.0)
            tilted = cv2.warpAffine(upright, m, (w, h), borderValue=(255, 255, 255))
            sideways = np.ascontiguousarray(np.rot90(tilted, -k))     # ảnh chụp bị lật ngang
            data = cv2.imencode(".png", sideways)[1].tobytes()
            # orient_fn lý tưởng: đưa về thẳng đứng
            orient_fn = lambda im, k=k: np.ascontiguousarray(np.rot90(im, k))
            # detect_fn giả: 1 đường chữ có độ nghiêng thật của ảnh `tilted`
            p = np.array([[100, 300, 1], [900, 300, 1]], float)
            t = (m @ p.T).T
            detect_fn = lambda im, t=t: [[list(t[0]), list(t[1]), list(t[1] + [0, 30]), list(t[0] + [0, 30])]]
            processed, to_original = preprocess(data, orient_fn, detect_fn)
            c_proc = _centroid_dark(processed)
            back = to_original @ np.array([c_proc[0], c_proc[1], 1.0])
            c_true = _centroid_dark(sideways)                         # toạ độ trong ảnh ĐƯỢC GIẢI MÃ (to_original trả về đó)
            err = math.hypot(back[0] - c_true[0], back[1] - c_true[1])
            assert err < 6, f"k={k} tilt={tilt} err={err:.1f}px"

# ───────── STEP 2: che PII ─────────
W, H = 2000, 2000
def L(text, x0, y0, x1, y1): return {"text": text, "confidence": 95.0, "bbox": [x0, y0, x1, y1]}

def _canvas(lines):
    img = np.full((H, W, 3), 240, np.uint8)
    for l in lines:
        x0, y0, x1, y1 = l["bbox"]; img[y0:y1, x0:x1] = 100          # "chữ" = xám đậm để đo bị che hay không
    return img

def _masked(crop, top, line):
    """True nếu vùng của dòng trong ảnh crop đã bị tô đen hoàn toàn."""
    x0, y0, x1, y1 = line["bbox"]; y0c, y1c = y0 - top, y1 - top
    if y1c <= 0 or y0c >= crop.shape[0]: return None              # nằm ngoài vùng gửi đi
    region = crop[max(0, y0c):y1c, x0:x1]
    return bool(region.size) and float(region.mean()) < 5

def _sheet(table_y=700, with_labels=True, footer=None, end_marker=True):
    lines = []
    if with_labels:
        lines += [L("Ho va ten: NGUYEN VAN A", 100, 100, 900, 140), L("Ngay sinh: 01/01/1980", 100, 160, 900, 200)]
    else:
        lines += [L("PHIEU KET QUA", 100, 100, 900, 140)]
    lines += [L("Ten xet nghiem", 100, table_y, 500, table_y + 40), L("Ket qua", 600, table_y, 800, table_y + 40),
              L("Don vi", 900, table_y, 1100, table_y + 40), L("Tham chieu", 1200, table_y, 1500, table_y + 40)]
    rows = []
    for i in range(5):
        y = table_y + 80 + i * 60
        r = [L("Glucose", 100, y, 400, y + 40), L("5.2", 600, y, 700, y + 40), L("mmol/L", 900, y, 1100, y + 40)]
        lines += r; rows += r
    end_y = table_y + 80 + 5 * 60 + 40
    if end_marker: lines.append(L("Ghi chu: ket qua chi co gia tri tren mau gui", 100, end_y, 1500, end_y + 40))
    if footer: lines.append(L(footer, 100, end_y + 100, 1200, end_y + 140))
    return lines, rows

def test_normal_sheet_header_not_sent_rows_kept():
    lines, rows = _sheet()
    crop, (top, bottom), fs = redact_and_crop(_canvas(lines), lines, "Nguyen Van A")
    assert not fs
    assert all(_masked(crop, top, r) is False for r in rows)          # dòng kết quả còn nguyên
    assert top > 500                                                  # header (y<=200) không nằm trong ảnh gửi đi

def test_failsafe_must_not_blank_result_rows():
    # phiếu gọn: bảng bắt đầu ở 15% chiều cao, không nhận ra nhãn định danh -> fail-safe
    lines, rows = _sheet(table_y=300, with_labels=False, end_marker=True)
    crop, (top, bottom), fs = redact_and_crop(_canvas(lines), lines, None)
    assert fs
    blanked = [r["bbox"][1] for r in rows if _masked(crop, top, r)]
    assert blanked == [], f"fail-safe 25% đã tô đen các dòng kết quả y={blanked}"

def test_identity_label_below_table_is_masked_even_without_end_marker():
    lines, rows = _sheet(footer="Nguoi lay mau: TRAN THI B", end_marker=False)
    crop, (top, bottom), fs = redact_and_crop(_canvas(lines), lines, "Nguyen Van A")
    footer = lines[-1]
    assert _masked(crop, top, footer) is not False, "dòng 'Người lấy mẫu: <tên>' nằm trong ảnh gửi đi mà CHƯA bị che"

def test_patient_name_and_phone_masked_inside_table_region():
    lines, rows = _sheet(footer="Ghi so: NGUYEN VAN A 0912 345 678", end_marker=False)
    crop, (top, bottom), fs = redact_and_crop(_canvas(lines), lines, "Nguyen Van A")
    assert _masked(crop, top, lines[-1]) is True                      # tên + SĐT khớp mẫu -> luôn che

def test_no_table_fails_closed():
    lines = [L("Ho va ten: NGUYEN VAN A", 100, 100, 900, 140)]
    try:
        redact_and_crop(_canvas(lines), lines, "Nguyen Van A"); assert False
    except NoTableError:
        pass
