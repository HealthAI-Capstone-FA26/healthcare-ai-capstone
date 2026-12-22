"""
Kiểm thử đo thời gian huấn luyện/suy luận. Phần lớn KHÔNG cần torch (đồng hồ giả, detector giả) nên chạy được ở bất kỳ đâu;
test cuối (Detector thật) tự bỏ qua nếu không có torch.
"""
import json
import math
import os

import numpy as np
import pytest

from utils import timing
from utils.timing import (Stopwatch, TrainTimer, inference_record, read_train_timing, summarize_inference,
                          time_scoring, training_summary)


class FakeClock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t

    def advance(self, dt):
        self.t += dt


# ---------------------------------------------------------------- TrainTimer
def test_train_timer_splits_train_val_and_finds_time_to_best():
    clk = FakeClock()
    tt = TrainTimer(clock=clk)
    tt.start()
    plan = [(10.0, 2.0, True), (11.0, 2.0, True), (9.0, 3.0, False)]     # (train, val+ckpt, is_best)
    for tr, va, best in plan:
        tt.epoch_start()
        clk.advance(tr)
        tt.train_done()
        clk.advance(va)
        tt.epoch_end(is_best=best)
    tt.stop()
    s = tt.summary(best_epoch=2, device="cpu")
    assert s["total_s"] == pytest.approx(37.0)
    assert s["train_loop_s"] == pytest.approx(30.0) and s["val_s"] == pytest.approx(7.0)
    assert s["n_epochs"] == 3 and s["sec_per_epoch"] == pytest.approx(37.0 / 3)
    assert s["time_to_best_s"] == pytest.approx(10 + 2 + 11 + 2)         # hết epoch 2 (epoch tốt nhất cuối cùng)
    assert s["best_epoch"] == 2 and s["device"] == "cpu"
    assert [round(e["epoch_s"]) for e in tt.epochs] == [12, 13, 12]


def test_train_timer_excludes_time_before_start():
    clk = FakeClock()
    tt = TrainTimer(clock=clk)
    clk.advance(100.0)                    # vd. ghi config.json / hash dữ liệu: không được tính vào train time
    tt.start()
    tt.epoch_start(); clk.advance(5.0); tt.train_done(); tt.epoch_end(); tt.stop()
    assert tt.summary()["total_s"] == pytest.approx(5.0)


def test_train_timer_zero_epochs_does_not_crash():
    tt = TrainTimer(clock=FakeClock())
    tt.start(); tt.stop()
    s = tt.summary()
    assert s["n_epochs"] == 0 and s["sec_per_epoch"] is None


def test_stopwatch():
    clk = FakeClock()
    with Stopwatch(clock=clk) as sw:
        clk.advance(1.5)
    assert sw.seconds == pytest.approx(1.5)


# ---------------------------------------------------------------- suy luận
def test_inference_record_and_pooled_summary():
    a = inference_record("A", 2.0, 1000, 20, model_seconds=1.5)
    b = inference_record("B", 6.0, 3000, 60, model_seconds=4.5)
    assert a["ms_per_point"] == pytest.approx(2.0) and a["ms_per_window"] == pytest.approx(100.0)
    assert a["points_per_sec"] == pytest.approx(500.0)
    tot = summarize_inference([a, b])
    # pooled: tổng giây / tổng bước, KHÔNG phải trung bình các tỉ lệ
    assert tot["seconds"] == pytest.approx(8.0) and tot["n_points"] == 4000 and tot["n_windows"] == 80
    assert tot["ms_per_point"] == pytest.approx(2.0) and tot["model_seconds"] == pytest.approx(6.0)
    assert tot["n_signals"] == 2


def test_summary_model_seconds_none_when_any_missing():
    tot = summarize_inference([inference_record("A", 1.0, 10, 1, 0.5), inference_record("B", 1.0, 10, 1, None)])
    assert tot["model_seconds"] is None


class FakeDetector:
    """score_timed trả điểm cố định + thời gian lấy từ danh sách; đếm số lần warmup / đo."""

    def __init__(self, seconds_per_call):
        self.secs, self.calls, self.warmups = list(seconds_per_call), 0, 0

    def warmup(self, x, **kw):
        self.warmups += 1

    def score_timed(self, x, **kw):
        sec = self.secs[self.calls % len(self.secs)]
        self.calls += 1
        return np.full(len(x), float(self.calls)), {"seconds": sec, "model_seconds": sec / 2,
                                                    "n_points": len(x), "n_windows": len(x) // 10}


def test_time_scoring_warmup_once_scores_from_first_pass_median_time():
    det = FakeDetector([1.0, 5.0, 3.0])            # 3 lượt cho tập đầu: 1, 5, 3 -> trung vị 3
    sigs = [("A", np.zeros((100, 2)))]
    scores, recs = time_scoring(det, sigs, repeats=3, warmup=True)
    assert det.warmups == 1 and det.calls == 3
    assert scores[0][0] == 1.0                      # điểm từ lượt ĐẦU TIÊN
    assert recs[0]["seconds"] == pytest.approx(3.0) and recs[0]["model_seconds"] == pytest.approx(1.5)
    assert recs[0]["n_points"] == 100 and recs[0]["n_windows"] == 10


def test_time_scoring_no_warmup_and_default_single_pass():
    det = FakeDetector([2.0])
    scores, recs = time_scoring(det, [("A", np.zeros((50, 1))), ("B", np.zeros((30, 1)))], warmup=False)
    assert det.warmups == 0 and det.calls == 2 and [r["set"] for r in recs] == ["A", "B"]
    assert len(scores) == 2 and len(scores[1]) == 30


# ---------------------------------------------------------------- đọc / tổng hợp
def _write_history(d, **doc):
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "train_history.json"), "w", encoding="utf-8") as f:
        json.dump(doc, f)


def test_read_train_timing_new_and_legacy_format(tmp_path):
    _write_history(tmp_path / "new", timing={"total_s": 12.0, "n_epochs": 4, "sec_per_epoch": 3.0}, train_seconds=12.0)
    assert read_train_timing(str(tmp_path / "new"))["total_s"] == 12.0
    _write_history(tmp_path / "old", epochs=[{}, {}, {}], best_epoch=2, train_seconds=30.0)     # chưa có khối timing
    t = read_train_timing(str(tmp_path / "old"))
    assert t["total_s"] == 30.0 and t["n_epochs"] == 3 and t["sec_per_epoch"] == pytest.approx(10.0)
    assert read_train_timing(str(tmp_path / "missing")) is None


def test_training_summary_adds_pretrain_and_never_guesses(tmp_path):
    _write_history(tmp_path / "ptbxl", timing={"total_s": 100.0})
    _write_history(tmp_path / "deploy", timing={"total_s": 20.0})
    ck = str(tmp_path / "ptbxl" / "PTBXL_wsize100_checkpoint.pth")
    assert training_summary(str(tmp_path / "deploy"), ck)["total_train_s"] == pytest.approx(120.0)
    assert training_summary(str(tmp_path / "deploy"))["total_train_s"] == pytest.approx(20.0)         # không pretrain
    gone = str(tmp_path / "nowhere" / "x.pth")
    s = training_summary(str(tmp_path / "deploy"), gone)       # cần pretrain nhưng thiếu -> None, không lấy mỗi finetune
    assert s["total_train_s"] is None and s["own"]["total_s"] == 20.0


def _results(sets, base_s):
    per = [{"set": n, "steps": 1000, "inf_seconds": base_s, "inf_n_windows": 20} for n in sets]
    per.append({"set": "ALL", "steps": 1000 * len(sets), "inf_seconds": base_s * len(sets), "inf_n_windows": 20 * len(sets)})
    return {"per_set": per, "sets": list(sets)}


def _dump(path, doc):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(doc, f)


def test_collect_timing_per_set_deploy_and_ptbxl(tmp_path):
    from summarize_results import SETS, collect_timing
    root = str(tmp_path)
    for seed, k in ((1, 1.0), (2, 2.0)):
        # per_set: 6 model riêng, mỗi model train 10k giây, 5 epoch
        for s in SETS:
            d = os.path.join(root, "per_set", "full", f"seed{seed}", f"ECG_{s}")
            _write_history(d, timing={"total_s": 10.0 * k, "n_epochs": 5})
            _dump(os.path.join(d, "ECG_wsize100_test_results.json"), _results([s], 2.0 * k))
        # deploy: 1 model finetune + pretrain PTB-XL
        d = os.path.join(root, "deploy", "full", f"seed{seed}")
        _write_history(d, timing={"total_s": 30.0 * k, "n_epochs": 6})
        _dump(os.path.join(d, "ECG_wsize100_test_results.json"), _results(SETS, 1.0 * k))
        _write_history(os.path.join(root, "ptbxl", "full", f"seed{seed}"), timing={"total_s": 100.0 * k, "n_epochs": 7})

    out = collect_timing(root, ["per_set", "deploy", "ptbxl"])
    ps = out[("per_set", "full")][1]
    assert ps["train_s"] == pytest.approx(60.0) and ps["epochs"] == 30 and ps["sec_per_epoch"] == pytest.approx(2.0)
    assert ps["total_train_s"] == pytest.approx(60.0) and math.isnan(ps["pretrain_s"])
    assert ps["infer_s"] == pytest.approx(12.0)                      # 6 tập x 2s
    assert ps["infer_ms_step"] == pytest.approx(12.0 / 6000 * 1000) and ps["infer_ms_window"] == pytest.approx(12.0 / 120 * 1000)
    dp = out[("deploy", "full")][2]
    assert dp["train_s"] == pytest.approx(60.0) and dp["pretrain_s"] == pytest.approx(200.0)
    assert dp["total_train_s"] == pytest.approx(260.0)               # finetune + pretrain, đúng seed 2
    assert out[("ptbxl", "full")][1]["train_s"] == pytest.approx(100.0)


def test_collect_timing_incomplete_or_legacy_is_nan_not_zero(tmp_path):
    from summarize_results import SETS, collect_timing
    root = str(tmp_path)
    d = os.path.join(root, "deploy", "full", "seed1")
    _dump(os.path.join(d, "ECG_wsize100_test_results.json"),            # kết quả cũ: không có inf_*, không có train_history
          {"per_set": [{"set": s, "steps": 1000} for s in SETS], "sets": list(SETS)})
    row = collect_timing(root, ["deploy"])[("deploy", "full")][1]
    assert all(math.isnan(row[k]) for k in ("train_s", "pretrain_s", "total_train_s", "infer_s", "infer_ms_step"))
    # thiếu pretrain nhưng có finetune -> total vẫn nan (không báo thiếu như thể đủ)
    _write_history(d, timing={"total_s": 5.0, "n_epochs": 2})
    row = collect_timing(root, ["deploy"])[("deploy", "full")][1]
    assert row["train_s"] == pytest.approx(5.0) and math.isnan(row["total_train_s"])


# ---------------------------------------------------------------- Detector thật (cần torch)
def test_detector_score_timed_matches_score_and_counts_windows():
    torch = pytest.importorskip("torch")
    from model.TCN_VAE_Diff import Model
    from utils.deploy import Detector
    win, c = 20, 3
    cfg = dict(input_dim=c, in_channels=[4, 8], out_channels=[8, 4], kernel_size=[3], z_dim=8, dropout=0.1,
               causal=True, diff_steps=10, beta_kl=0.01, detach_gen=False, seq_len=win)
    torch.manual_seed(0)
    det = Detector(Model(**cfg), np.zeros(c), np.ones(c), win, "cpu")
    x = np.random.RandomState(1).randn(95, c)

    assert det.warmup(x) is True and det.warmup(x[:win - 1]) is False
    expected = det.score(x)
    got, info = det.score_timed(x)
    np.testing.assert_array_equal(got, expected)                    # đo thời gian không đổi điểm số
    assert info["n_points"] == 95 and info["stride"] == win
    assert info["n_windows"] == 5                                    # 0,20,40,60 + window dời cuối (75)
    assert 0 < info["model_seconds"] <= info["seconds"]
    _, info5 = det.score_timed(x, stride=5)
    assert info5["n_windows"] == len(range(0, 95 - win + 1, 5)) + (0 if (95 - win) % 5 == 0 else 1)

    scores, recs = time_scoring(det, [("A", x), ("B", x[:60])], repeats=2)
    assert [r["set"] for r in recs] == ["A", "B"] and all(r["seconds"] > 0 for r in recs)
    np.testing.assert_array_equal(scores[0], expected)
