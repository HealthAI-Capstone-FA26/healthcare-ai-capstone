import sys, types, os
from types import SimpleNamespace
import numpy as np
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
# Giả lập rapidocr (không tải model): chỉ cần để import app.py được
fake = types.ModuleType("rapidocr")
class _FakeRapidOCR:
    def __init__(self, *a, **k): self.kwargs = k
    def __call__(self, *a, **k): raise RuntimeError("không dùng trong test này")
fake.RapidOCR = _FakeRapidOCR
fake.EngineType = SimpleNamespace(ONNXRUNTIME="onnxruntime")
fake.LangRec = SimpleNamespace(LATIN="latin")
fake.ModelType = SimpleNamespace(MOBILE="mobile")
fake.OCRVersion = SimpleNamespace(PPOCRV5="PP-OCRv5")
sys.modules["rapidocr"] = fake
from fastapi.testclient import TestClient
import app as sidecar


def test_rapidocr_uses_onnxruntime_mobile_latin_and_limits_det_height():
    params = sidecar.ocr.kwargs["params"]
    assert params["Det.engine_type"] == "onnxruntime"
    assert params["Det.model_type"] == "mobile"
    assert params["Rec.engine_type"] == "onnxruntime"
    assert params["Rec.lang_type"] == "latin"
    assert params["Rec.model_type"] == "mobile"
    assert sidecar.DET_MAX_HEIGHT == 960
    assert params["EngineConfig.onnxruntime.intra_op_num_threads"] == 1


def test_skew_detection_uses_detector_without_recognition(monkeypatch):
    polygons = [np.array([[0, 0], [100, 0], [100, 20], [0, 20]], dtype=np.float32)]
    calls = []

    def fake_ocr(image, use_det=True, use_cls=False, use_rec=True):
        calls.append((use_det, use_cls, use_rec))
        assert use_det is True and use_rec is False
        return SimpleNamespace(boxes=polygons)

    monkeypatch.setattr(sidecar, "ocr", fake_ocr)
    out = sidecar.detect_polys(np.zeros((100, 200, 3), np.uint8))
    assert len(out) == 1
    assert np.allclose(out[0], polygons[0])
    assert calls == [(True, False, False)]


def _post(headers=None):
    c = TestClient(sidecar.app)
    return c.post("/prepare", files={"file": ("x", b"not an image")}, headers=headers or {})


def test_health_endpoint():
    r = TestClient(sidecar.app).get("/health")
    assert r.status_code == 200
    assert r.json()["engine"] == "rapidocr-onnxruntime"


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
    r = TestClient(sidecar.app).post("/table", json={"sessionId": "nope"})
    assert r.status_code == 404


def test_table_requires_token_when_configured(monkeypatch):
    monkeypatch.setenv("LAB_OCR_SIDECAR_TOKEN", "s3cret")
    assert TestClient(sidecar.app).post("/table", json={"sessionId": "x"}).status_code == 401
    assert TestClient(sidecar.app).post("/header", files={"file": ("x", b"x")}).status_code == 401


def _box(x0, y0, x1, y1):
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]


def test_header_then_table_detects_once_and_recognizes_each_line_once(monkeypatch):
    # ảnh cao 3000 -> detection chạy trên bản cao 1500, toạ độ phải được đổi ngược x2
    calls = []
    monkeypatch.setattr(sidecar, "DET_MAX_HEIGHT", 1500)
    small = [_box(10, 50, 110, 70), _box(10, 700, 210, 720)]

    def fake_ocr(img, use_det=True, use_cls=False, use_rec=True):
        if use_det and not use_rec:
            calls.append(("det", img.shape[:2]))
            return SimpleNamespace(boxes=small)
        if use_rec and not use_det:
            calls.append(("rec", img.shape[1]))
            return SimpleNamespace(txts=[str(img.shape[1])], scores=[0.9])
        raise AssertionError("unexpected mode")

    monkeypatch.delenv("LAB_OCR_SIDECAR_TOKEN", raising=False)
    monkeypatch.setattr(sidecar, "ocr", fake_ocr)
    monkeypatch.setattr(sidecar, "preprocess", lambda *a: (np.zeros((3000, 2000), np.uint8), np.eye(3)))
    monkeypatch.setattr(sidecar, "find_table", lambda lines, h: (1000, h))
    client = TestClient(sidecar.app)

    head = client.post("/header", files={"file": ("x", b"x")}).json()
    assert [l["bbox"] for l in head["headerLines"]] == [[20, 100, 220, 140]]
    assert head["headerLines"][0]["text"] == "200"  # cắt từ ảnh đầy đủ, không phải bản thu nhỏ
    assert calls == [("det", (1500, 1000)), ("rec", 200)]

    body = client.post("/table", json={"sessionId": head["sessionId"]}).json()
    assert [l["bbox"] for l in body["tableLines"]] == [[20, 1400, 420, 1440]]
    assert calls[2:] == [("rec", 400)]
