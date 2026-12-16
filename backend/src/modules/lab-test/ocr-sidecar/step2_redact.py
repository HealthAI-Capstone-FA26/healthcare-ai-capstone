"""BƯỚC 2 — Che PII cục bộ, trước khi bất kỳ pixel nào rời máy chủ.

Lớp 1: CHỈ cắt vùng bảng kết quả để gửi đi (header và chữ ký không bao giờ được gửi).
Lớp 2: tô đen nhãn định danh, mẫu SĐT/CCCD/BHYT/email, tên bệnh nhân, QR/barcode.
Lớp 3 (fail-safe): không thấy nhãn định danh nào -> tô đen 25% phía trên, NHƯNG chỉ phần nằm phía trên vùng bảng (phần đó vốn
không được gửi đi; trước đây ô đen lấn xuống làm mất các dòng kết quả đầu bảng với phiếu có header ngắn).
Không tìm được bảng -> KHÔNG gửi gì (fail-closed), KTV nhập tay.
Không log nội dung OCR.
"""
import re
import unicodedata
import cv2
import numpy as np

PAD = 20
LABELS = [
    "ho va ten", "ho ten", "ten benh nhan", "ten bn", "patient name", "patient",
    "ngay sinh", "nam sinh", "dob", "tuoi", "gioi tinh", "gioi", "dia chi", "sdt",
    "dien thoai", "phone", "ma bn", "ma benh nhan", "pid", "so ho so", "ma y te",
    "bhyt", "the bao hiem", "cccd", "cmnd", "khoa/phong", "khoa", "phong", "benh vien",
    "bac si chi dinh", "bs chi dinh", "nguoi thuc hien", "truong khoa", "email",
]
PATTERNS = [
    re.compile(r"(?<!\d)(?:\+?84|0)[35789](?:[ .\-]?\d){8}(?!\d)"),  # SĐT di động
    re.compile(r"(?<!\d)\d{12}(?!\d)"),                              # CCCD
    re.compile(r"(?<![a-z])[a-z]{2} ?\d(?: ?\d){12}(?!\d)"),         # BHYT 15 ký tự
    re.compile(r"[\w.+-]+@[\w-]+\.[\w.]+"),                          # email
]
TABLE_END = ["ghi chu", "truong khoa", "bac si", "nguoi thuc hien", "ky ten", "duyet ket qua",
             "ktv", "validated by", "approved by", "nguoi duyet", "nguoi lay mau", "nguoi nhan mau",
             "ky thuat vien", "ngay in", "in luc", "printed", "ket thuc"]
# Nhãn định danh MẠNH: không bao giờ là một phần của dòng kết quả -> che cả khi dòng nằm TRONG vùng bảng gửi đi
# (vd. chân phiếu không có mốc kết thúc bảng, hoặc vùng bảng dò quá rộng). Nhãn mơ hồ (tuổi, giới, khoa, phòng...) chỉ che ngoài bảng.
STRONG_LABELS = [
    "ho va ten", "ho ten", "ten benh nhan", "ten bn", "patient name", "ngay sinh", "nam sinh", "dob",
    "dia chi", "sdt", "dien thoai", "phone", "ma bn", "ma benh nhan", "pid", "so ho so", "ma y te",
    "bhyt", "the bao hiem", "cccd", "cmnd", "email", "nguoi lay mau", "nguoi nhan mau",
    "bac si chi dinh", "bs chi dinh", "nguoi thuc hien",
]
TEST_WORDS = ["glucose", "cholesterol", "triglycerid", "creatinin", "natri", "kali", "hemoglobin",
              "hgb", "wbc", "plt", "troponin", "probnp", "ldl", "hdl"]


class NoTableError(Exception):
    pass


def norm(s: str) -> str:
    s = unicodedata.normalize("NFD", s)
    s = "".join(c for c in s if not unicodedata.combining(c))
    return re.sub(r"\s+", " ", s.replace("đ", "d").replace("Đ", "D").lower()).strip()


def has_word(text: str, word: str) -> bool:
    return re.search(rf"(?<![a-z0-9]){re.escape(word)}(?![a-z0-9])", text) is not None


def same_row(a, b) -> bool:
    cy = (b["bbox"][1] + b["bbox"][3]) / 2
    return a["bbox"][1] <= cy <= a["bbox"][3]


def find_table(lines, height):
    """Trả (y_bắt_đầu, y_kết_thúc) của bảng kết quả."""
    ordered = sorted(lines, key=lambda l: l["bbox"][1])
    start = None
    for l in ordered:  # ưu tiên dòng tiêu đề cột
        row = " ".join(norm(x["text"]) for x in ordered if same_row(l, x))
        if re.search(r"ket qua|result", row) and re.search(r"don vi|unit|tham chieu|reference|binh thuong", row):
            start = l["bbox"][1]
            break
    if start is None:  # phiếu lạ: dòng đầu tiên có tên xét nghiệm + số trên cùng hàng
        for l in ordered:
            if any(has_word(norm(l["text"]), w) for w in TEST_WORDS) and \
                    any(re.search(r"\d", x["text"]) for x in ordered if x is not l and same_row(l, x)):
                start = l["bbox"][1]
                break
    if start is None:
        raise NoTableError()
    end = height
    for l in ordered:
        if l["bbox"][1] > start + PAD and any(norm(l["text"]).startswith(m) for m in TABLE_END):
            end = l["bbox"][1]
            break
    return max(0, int(start) - PAD), int(end)


def pii_boxes(lines, width, table, patient_name=None):
    """Danh sách khung cần tô đen + cờ 'có thấy nhãn định danh'."""
    boxes, found_label = [], False
    name = norm(patient_name or "")
    top, bottom = table
    for l in lines:
        t = norm(l["text"])
        x0, y0, x1, y1 = l["bbox"]
        in_table = top <= (y0 + y1) / 2 <= bottom
        if not in_table and any(has_word(t, w) for w in LABELS):
            found_label = True
            # che tới HẾT dòng: giá trị có thể nằm cách nhãn rất xa (rộng hơn 15–20px)
            boxes.append((x0 - 4, y0 - 4, width, y1 + PAD))
        elif in_table and any(has_word(t, w) for w in STRONG_LABELS):
            boxes.append((x0 - 4, y0 - 4, width, y1 + PAD))
        if any(p.search(t) for p in PATTERNS) or (name and name in t):
            boxes.append((x0 - 4, y0 - 4, x1 + PAD, y1 + PAD))
    return boxes, found_label


def code_boxes(img):
    """QR và barcode (barcode cần opencv >= 4.8)."""
    out = []
    detectors = [cv2.QRCodeDetector()]
    if hasattr(cv2, "barcode"):
        detectors.append(cv2.barcode.BarcodeDetector())
    for d in detectors:
        ok, pts = d.detect(img)
        if ok and pts is not None:
            for quad in np.asarray(pts).reshape(-1, 4, 2):
                (x0, y0), (x1, y1) = quad.min(axis=0), quad.max(axis=0)
                out.append((x0 - PAD, y0 - PAD, x1 + PAD, y1 + PAD))
    return out


def redact_and_crop(img, lines, patient_name=None):
    """Trả (ảnh bảng đã che, table=(y0,y1), fail_safe)."""
    h, w = img.shape[:2]
    table = find_table(lines, h)
    boxes, found_label = pii_boxes(lines, w, table, patient_name)
    boxes += code_boxes(img)
    fail_safe = not found_label
    if fail_safe:
        boxes.append((0, 0, w, min(h * 0.25, table[0])))  # không lấn xuống vùng bảng sẽ gửi đi
    masked = img.copy()
    for x0, y0, x1, y1 in boxes:
        cv2.rectangle(masked, (max(0, int(x0)), max(0, int(y0))), (int(x1), int(y1)), (0, 0, 0), -1)
    return masked[table[0]:table[1], :].copy(), table, fail_safe
