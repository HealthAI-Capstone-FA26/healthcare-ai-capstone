import base64, os, sys, types
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import cv2, numpy as np, pytest
from step2_redact_image import PiiRemainsError, TooMuchMaskedError, decode, redact_medical_image, edge_bands

def _png(img): return cv2.imencode(".png", img)[1].tobytes()

def _scan(h=1000, w=800, v=120):
    img = np.full((h, w, 3), v, np.uint8)
    return img

def _no_text(_): return []
def _no_lines(_): return []

def _decoded(jpeg): return cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_GRAYSCALE)

def test_edge_bands_are_blacked_out_even_when_no_text_detected():
    img = _scan(); img[:100] = 255; img[-80:] = 255; img[:, :30] = 255   # "chữ" trắng ở mép mà detector không thấy
    jpeg, stats = redact_medical_image(_png(img), _no_text, _no_lines, top=0.12, bottom=0.10, side=0.05, out_side=2048)
    out = _decoded(jpeg)
    assert out[:50].max() < 20 and out[-50:].max() < 20 and out[:, :20].max() < 20
    assert stats["edgeBands"] == 4

def test_detected_text_boxes_are_masked_in_all_rotations():
    img = _scan(); img[400:430, 300:500] = 255
    calls = []
    def detect(im):
        calls.append(im.shape)
        bright = np.argwhere(im.max(axis=2) > 200)     # "detector" giả: khung quanh vùng sáng
        if bright.size == 0: return []
        (y0, x0), (y1, x1) = bright.min(axis=0), bright.max(axis=0)
        return [[int(x0), int(y0), int(x1), int(y1)]]
    jpeg, stats = redact_medical_image(_png(img), detect, _no_lines, top=0, bottom=0, side=0, out_side=2048)
    out = _decoded(jpeg)
    assert out[400:430, 300:500].max() < 20
    assert len(calls) == 3 and calls[1] == (800, 1000, 3)   # lần 2 chạy trên ảnh xoay 90°
    assert stats["textBoxesMasked"] >= 1

def test_vertical_text_found_only_when_rotated_is_masked():
    img = _scan(); img[200:600, 700:720] = 255            # chữ dọc ở mép phải
    def detect(im):
        # chỉ "thấy" chữ khi nó nằm ngang (ảnh đã xoay): vùng sáng rộng > cao
        b = np.argwhere(im.max(axis=2) > 200)
        if b.size == 0: return []
        (y0, x0), (y1, x1) = b.min(axis=0), b.max(axis=0)
        return [[int(x0), int(y0), int(x1), int(y1)]] if (x1 - x0) > (y1 - y0) else []
    jpeg, _ = redact_medical_image(_png(img), detect, _no_lines, top=0, bottom=0, side=0, out_side=2048)
    assert _decoded(jpeg)[200:600, 700:720].max() < 20

def test_residual_text_triggers_extra_mask_round_then_passes():
    img = _scan()
    state = {"n": 0}
    def read(im):
        state["n"] += 1
        return [{"text": "NGUYEN VAN A", "confidence": 90.0, "bbox": [100, 500, 300, 540]}] if state["n"] == 1 else []
    jpeg, stats = redact_medical_image(_png(img), _no_text, read, top=0, bottom=0, side=0, out_side=2048)
    assert stats["verifyRounds"] == 1
    assert _decoded(jpeg)[505:535, 110:290].max() < 20

def test_persistent_text_raises_and_nothing_is_returned():
    img = _scan()
    always = lambda im: [{"text": "PID 123456", "confidence": 95.0, "bbox": [10, 10, 100, 30]}]
    with pytest.raises(PiiRemainsError):
        redact_medical_image(_png(img), _no_text, always, top=0, bottom=0, side=0)

def test_low_confidence_or_short_noise_is_not_counted_as_text():
    img = _scan()
    noise = lambda im: [{"text": "ii", "confidence": 99.0, "bbox": [0, 0, 5, 5]},
                        {"text": "abcdef", "confidence": 20.0, "bbox": [0, 0, 5, 5]}]
    _, stats = redact_medical_image(_png(img), _no_text, noise, top=0, bottom=0, side=0)
    assert stats["verifyRounds"] == 0

def test_output_is_clean_grayscale_jpeg_without_metadata_and_downscaled():
    img = _scan(3000, 2400)
    ok, buf = cv2.imencode(".jpg", img)
    exif = b"\xff\xe1\x00\x1aExif\x00\x00PATIENT=NGUYEN VAN A"   # APP1 giả chứa tên
    data = buf.tobytes()[:2] + exif + buf.tobytes()[2:]
    jpeg, stats = redact_medical_image(data, _no_text, _no_lines, out_side=1024)
    assert b"NGUYEN" not in jpeg and b"Exif" not in jpeg
    out = _decoded(jpeg)
    assert max(out.shape) == 1024 and stats["outWidth"] == out.shape[1]

def test_garbage_and_tiny_images_are_rejected():
    for bad in (b"", b"not an image", _png(np.zeros((10, 10, 3), np.uint8))):
        with pytest.raises(ValueError):
            redact_medical_image(bad, _no_text, _no_lines)

def test_giant_false_positive_box_is_skipped_not_blacked_out():
    img = _scan()
    giant = lambda im: [[0, 0, im.shape[1], im.shape[0]]]   # bộ dò 'thấy chữ' khắp cả ảnh
    jpeg, stats = redact_medical_image(_png(img), giant, _no_lines, top=0, bottom=0, side=0, out_side=2048)
    assert stats["oversizeBoxesSkipped"] == 3 and stats["maskedFraction"] == 0
    assert _decoded(jpeg)[500, 400] > 100            # nội dung ảnh còn nguyên

def test_text_inside_skipped_giant_box_is_still_caught_by_verification():
    img = _scan()
    giant = lambda im: [[0, 0, im.shape[1], im.shape[0]]]
    state = {"n": 0}
    def read(im):
        state["n"] += 1
        return [{"text": "NGUYEN VAN A", "confidence": 90.0, "bbox": [100, 500, 300, 540]}] if state["n"] == 1 else []
    jpeg, stats = redact_medical_image(_png(img), giant, read, top=0, bottom=0, side=0, out_side=2048)
    assert stats["verifyRounds"] == 1 and _decoded(jpeg)[505:535, 110:290].max() < 20

def test_image_that_is_mostly_masked_is_rejected():
    with pytest.raises(TooMuchMaskedError) as err:
        redact_medical_image(_png(_scan()), _no_text, _no_lines, top=0.5, bottom=0.5, side=0)
    assert err.value.fraction > 0.60

def test_native_black_xray_background_does_not_count_as_masked_content():
    img = _scan(800, 1000)
    img[:, :500] = 0  # Nền đen vốn có của phim không phải vùng bị che.
    calls = {"count": 0}
    def detect(_):
        calls["count"] += 1
        return [[550, 250, 950, 650]] if calls["count"] == 1 else []

    _, stats = redact_medical_image(_png(img), detect, _no_lines)
    assert stats["maskedFraction"] < 0.60

# ───── endpoint (giả lập rapidocr như test_app_auth) ─────
from types import SimpleNamespace
fake = types.ModuleType("rapidocr")
class _Fake:
    def __init__(self, *a, **k): self.kwargs = k
fake.RapidOCR = _Fake
fake.EngineType = SimpleNamespace(ONNXRUNTIME="onnxruntime")
fake.LangRec = SimpleNamespace(LATIN="latin")
fake.ModelType = SimpleNamespace(MOBILE="mobile")
fake.OCRVersion = SimpleNamespace(PPOCRV5="PP-OCRv5")
sys.modules.setdefault("rapidocr", fake)
from fastapi.testclient import TestClient
import app as sidecar

def test_endpoint_returns_redacted_base64_and_requires_token(monkeypatch):
    monkeypatch.setenv("LAB_OCR_SIDECAR_TOKEN", "t")
    monkeypatch.setattr(sidecar, "_detect_bboxes", _no_text)
    monkeypatch.setattr(sidecar, "_read_lines", _no_lines)
    c = TestClient(sidecar.app)
    f = {"file": ("x.png", _png(_scan()))}
    assert c.post("/redact-image", files=f).status_code == 401
    r = c.post("/redact-image", files={"file": ("x.png", _png(_scan()))}, headers={"X-Internal-Token": "t"})
    assert r.status_code == 200 and r.json()["mime"] == "image/jpeg"
    assert _decoded(base64.b64decode(r.json()["imageBase64"])) is not None

def test_endpoint_422_when_pii_remains_and_400_on_garbage(monkeypatch):
    monkeypatch.delenv("LAB_OCR_SIDECAR_TOKEN", raising=False)
    monkeypatch.setattr(sidecar, "_detect_bboxes", _no_text)
    monkeypatch.setattr(sidecar, "_read_lines", lambda im: [{"text": "BN 998877", "confidence": 90.0, "bbox": [1, 1, 50, 20]}])
    c = TestClient(sidecar.app)
    r = c.post("/redact-image", files={"file": ("x.png", _png(_scan()))})
    assert r.status_code == 422 and r.json()["detail"] == "PII_REDACTION_FAILED"
    assert c.post("/redact-image", files={"file": ("x", b"junk")}).status_code == 400
