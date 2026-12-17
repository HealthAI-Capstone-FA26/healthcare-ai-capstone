import sys, types, os
from types import SimpleNamespace
import numpy as np
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
# Giả lập paddleocr (không cài model): chỉ cần để import app.py được
fake = types.ModuleType("paddleocr")
class _Fake:
    def __init__(self, *a, **k): self.kwargs = k
    def predict(self, *a, **k): raise RuntimeError("không dùng trong test này")
fake.DocImgOrientationClassification = _Fake; fake.PaddleOCR = _Fake
sys.modules["paddleocr"] = fake
from fastapi.testclient import TestClient
import app as sidecar

def test_ocr_disables_mkldnn_for_cpu_inference():
    assert sidecar.ocr.kwargs["enable_mkldnn"] is False

def test_skew_detection_uses_detector_without_recognition(monkeypatch):
    polygons = [[[0, 0], [100, 0], [100, 20], [0, 20]]]
    detector = lambda image: iter([{"dt_polys": polygons}])
    fake_ocr = SimpleNamespace(
        paddlex_pipeline=SimpleNamespace(text_det_model=detector),
        predict=lambda image: (_ for _ in ()).throw(AssertionError("recognition must not run")),
    )
    monkeypatch.setattr(sidecar, "ocr", fake_ocr)
    assert sidecar.detect_polys(np.zeros((100, 200, 3), np.uint8)) == polygons

def _post(headers=None):
    c = TestClient(sidecar.app)
    return c.post("/prepare", files={"file": ("x", b"not an image")}, headers=headers or {})

def test_without_token_configured_behaves_as_before(monkeypatch):
    monkeypatch.delenv("LAB_OCR_SIDECAR_TOKEN", raising=False)
    assert _post().status_code == 400          # đi tới bước giải mã ảnh -> IMAGE_INVALID

def test_token_required_when_configured(monkeypatch):
    monkeypatch.setenv("LAB_OCR_SIDECAR_TOKEN", "s3cret")
    assert _post().status_code == 401
    assert _post({"X-Internal-Token": "wrong"}).status_code == 401
    assert _post({"X-Internal-Token": "s3cret"}).status_code == 400   # qua xác thực, ảnh hỏng -> 400


def _line(y0, y1, x0=0, x1=100):
    return {"text": "t", "confidence": 90.0, "bbox": [x0, y0, x1, y1]}


def test_header_split_drops_line_cut_by_crop_and_pulls_split_up():
    lines = [_line(10, 30), _line(100, 120), _line(190, 200), _line(192, 203, 120, 220)]  # 2 dòng cuối chạm mép 200
    kept, split = sidecar.header_split(lines, 200)
    assert split == 190 and kept == lines[:2]


def test_header_split_keeps_everything_when_nothing_touches_edge():
    lines = [_line(10, 30), _line(100, 120)]
    kept, split = sidecar.header_split(lines, 400)
    assert kept == lines and split == 397


def test_table_session_expired_returns_404():
    from fastapi.testclient import TestClient
    r = TestClient(sidecar.app).post("/table", json={"sessionId": "nope"})
    assert r.status_code == 404


def test_table_requires_token_when_configured(monkeypatch):
    from fastapi.testclient import TestClient
    monkeypatch.setenv("LAB_OCR_SIDECAR_TOKEN", "s3cret")
    assert TestClient(sidecar.app).post("/table", json={"sessionId": "x"}).status_code == 401
    assert TestClient(sidecar.app).post("/header", files={"file": ("x", b"x")}).status_code == 401


def _fake_pipeline(calls, polys):
    def det(img):
        calls.append(("det", img.shape[:2]))
        return iter([{"dt_polys": polys}])

    def rec(crops):
        calls.append(("rec", len(crops)))
        return [{"rec_text": str(c.shape[1]), "rec_score": 0.9} for c in crops]

    crop = lambda img, ps: [img[int(p[0][1]):int(p[2][1]), int(p[0][0]):int(p[2][0])] for p in ps]
    return SimpleNamespace(paddlex_pipeline=SimpleNamespace(
        text_det_model=det, text_rec_model=rec, _crop_by_polys=crop, _sort_boxes=list))


def _box(x0, y0, x1, y1):
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]


def test_header_then_table_detects_once_and_recognizes_each_line_once(monkeypatch):
    # ảnh cao 3000 -> detection chạy trên bản cao 1500, toạ độ phải được đổi ngược x2
    calls = []
    monkeypatch.setattr(sidecar, "DET_MAX_HEIGHT", 1500)
    small = [_box(10, 50, 110, 70), _box(10, 700, 210, 720)]
    monkeypatch.delenv("LAB_OCR_SIDECAR_TOKEN", raising=False)
    monkeypatch.setattr(sidecar, "ocr", _fake_pipeline(calls, small))
    monkeypatch.setattr(sidecar, "preprocess", lambda *a: (np.zeros((3000, 2000), np.uint8), np.eye(3)))
    monkeypatch.setattr(sidecar, "find_table", lambda lines, h: (1000, h))
    client = TestClient(sidecar.app)

    head = client.post("/header", files={"file": ("x", b"x")}).json()
    assert [l["bbox"] for l in head["headerLines"]] == [[20, 100, 220, 140]]
    assert head["headerLines"][0]["text"] == "200"  # cắt từ ảnh đầy đủ, không phải bản thu nhỏ
    assert calls == [("det", (1500, 1000)), ("rec", 1)]

    body = client.post("/table", json={"sessionId": head["sessionId"]}).json()
    assert [l["bbox"] for l in body["tableLines"]] == [[20, 1400, 420, 1440]]
    assert calls[2:] == [("rec", 1)]


def test_uses_small_detector_and_medium_recognizer():
    assert sidecar.ocr.kwargs["text_detection_model_name"] == "PP-OCRv6_small_det"
    assert sidecar.ocr.kwargs["text_recognition_model_name"] == "PP-OCRv6_medium_rec"
