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


def test_pa_f1_library_equals_f1_of_adjusted_prediction():
    """pa_p/pa_r (tự tính) và pa_f1 (thư viện) phải cùng một định nghĩa PA -> pa_f1 == 2PR/(P+R) của pa_p, pa_r."""
    rng = np.random.RandomState(0)
    y = np.zeros(1500, int); y[100:160] = 1; y[700:730] = 1; y[1200:1300] = 1
    s = rng.rand(1500) + 0.7 * y
    for q in (60, 85, 95, 99):
        m = at_threshold(y, (s > np.percentile(s, q)).astype(int))
        denom = m["pa_p"] + m["pa_r"]
        assert m["pa_f1"] == pytest.approx(2 * m["pa_p"] * m["pa_r"] / denom if denom else 0.0, abs=1e-9)


def test_threshold_free_matches_sklearn_and_is_nan_for_single_class():
    from sklearn.metrics import average_precision_score, roc_auc_score
    rng = np.random.RandomState(1)
    y = (rng.rand(800) < 0.15).astype(int)
    s = rng.rand(800) + y
    m = threshold_free(y, s)
    assert m["auc_roc"] == pytest.approx(roc_auc_score(y, s), abs=1e-6)
    assert m["auc_pr"] == pytest.approx(average_precision_score(y, s), abs=0.02)
    assert all(np.isnan(v) for v in threshold_free(np.zeros(50, int), rng.rand(50)).values())


def test_best_pa_sweep_per_set_matches_bruteforce_and_all_row():
    from sklearn.metrics import precision_score, recall_score
    from utils.eval_report import best_pa_sweep
    from utils.metric_support import _point_adjust
    rng = np.random.RandomState(0)
    train = rng.rand(500)
    sets = []
    for n in (300, 200):
        y = np.zeros(n, int); y[50:70] = 1; y[150:160] = 1 if n > 160 else 0
        e = rng.rand(n) + 0.8 * y
        sets.append((y, e))

    def brute(y, e, ref):
        best = (-1, None)
        for ratio in np.arange(0.1, 50.1, 0.5):
            adj = _point_adjust(y, (e > np.percentile(ref, 100 - ratio)).astype(int))
            p, r = precision_score(y, adj, zero_division=0), recall_score(y, adj, zero_division=0)
            f = 2 * p * r / (p + r) if p + r else 0.0
            if f > best[0]:
                best = (f, (p, r, ratio))
        return best

    for y, e in sets:                                           # từng tập: ngưỡng trên train + tập đó
        out = best_pa_sweep(y, e, ref=np.concatenate([train, e]))
        f, (p, r, ratio) = brute(y, e, np.concatenate([train, e]))
        assert out["f1_pa_best"] == f and out["p_pa_best"] == p and out["r_pa_best"] == r and out["best_ratio_pa"] == ratio
        assert 0 <= out["p_pa_best"] <= 1 and 0.1 <= out["best_ratio_pa"] <= 50
    yy, ee = np.concatenate([s[0] for s in sets]), np.concatenate([s[1] for s in sets])      # dòng ALL
    out = best_pa_sweep(yy, ee, ref=np.concatenate([train, ee]))
    assert out["f1_pa_best"] == brute(yy, ee, np.concatenate([train, ee]))[0]
    assert all(np.isnan(v) for v in best_pa_sweep(np.zeros(50, int), rng.rand(50)).values())   # 1 lớp -> NaN
