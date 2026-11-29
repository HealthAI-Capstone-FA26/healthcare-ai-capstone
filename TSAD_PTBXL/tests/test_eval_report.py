import numpy as np
import pytest

pytest.importorskip("tsadmetrics")
from utils.eval_report import at_threshold, scaler_mismatch, threshold_free   # noqa: E402


def _data():
    y = np.zeros(200, int)
    y[50:60] = 1
    y[120:130] = 1
    return y


def test_perfect_prediction_gives_perfect_scores():
    y = _data()
    m = at_threshold(y, y.copy(), with_range=True)
    for k in ("p", "r", "f1", "pa_p", "pa_r", "pa_f1"):
        assert m[k] == pytest.approx(1.0)


def test_no_flags_gives_zero_f1_not_error():
    y = _data()
    m = at_threshold(y, np.zeros_like(y))
    assert m["p"] == 0.0 and m["r"] == 0.0 and m["f1"] == 0.0


def test_pa_f1_is_never_below_raw_f1():
    y = _data()
    pred = np.zeros_like(y)
    pred[52] = 1                       # chạm 1 điểm trong đoạn 1
    m = at_threshold(y, pred)
    assert m["pa_r"] > m["r"] and m["pa_f1"] >= m["f1"]


def test_single_class_labels_give_nan_not_error():
    y = np.zeros(50, int)
    m = threshold_free(y, np.random.rand(50))
    assert all(np.isnan(v) for v in m.values())
    a = at_threshold(y, np.zeros(50, int))
    assert np.isnan(a["aff_f1"])


def test_scaler_mismatch_detects_and_explains():
    c, s = np.array([0.0, 1.0]), np.array([1.0, 2.0])
    cfg = dict(val_ratio=0.2, holdout_val=True, sets=["A", "B"])
    info = dict(val_ratio=0.3, holdout_val=True, sets=["A", "B"])
    assert scaler_mismatch(c, s, c, s, info, cfg) is None                    # khớp scaler -> không lỗi
    msg = scaler_mismatch(c, s, c * 1.1, s, info, cfg)                       # lệch scaler
    assert msg and "val_ratio" in msg and "0.3" in msg
    assert "sets" not in scaler_mismatch(c, s, c * 1.1, s, info, cfg).split("Nguyên nhân:")[1].split(".")[0]
