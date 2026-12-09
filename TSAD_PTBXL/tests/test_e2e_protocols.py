"""
Chạy thật 3 giao thức (PTB-XL pretrain -> deploy finetune/test; per-set train/test) trên dữ liệu tổng hợp rất nhỏ, và kiểm tra
những điều quan trọng về tính đúng đắn khoa học:
  * ngưỡng deploy == percentile 97.5 của điểm validation giữ lại (tính lại độc lập), không dính nhãn test;
  * mỗi variant/seed/giai đoạn một thư mục riêng, deploy dùng đúng checkpoint pretrain của CHÍNH variant;
  * kết quả JSON đánh dấu rõ chỉ số oracle.
"""
import json
import os
import subprocess
import sys

import numpy as np
import pytest
import torch

from data_factory.data_loader import ECGSegLoader
from utils.deploy import load_bundle

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ARCH = ["--in_channels", "4", "8", "--out_channels", "8", "4", "--z_dim", "4", "--diff_steps", "10",
        "--win_size", "50", "--batch_size", "64", "--num_epochs", "1", "--device", "cpu",
        "--val_ratio", "0.3", "--train_step", "10", "--patience", "2"]


def _ecg(rng, n, c):
    t = np.arange(n) / 50
    return np.stack([np.sin(2 * np.pi * t + k) for k in range(c)], 1) + 0.05 * rng.randn(n, c)


@pytest.fixture(scope="module")
def env(tmp_path_factory):
    import pandas as pd
    root = tmp_path_factory.mktemp("e2e")
    rng = np.random.RandomState(0)
    for s in "ABCDEF":
        d = root / "dataset" / f"ECG_{s}"
        os.makedirs(d)
        np.save(d / "ECG_train.npy", _ecg(rng, 1200, 2))
        x, y = _ecg(rng, 600, 2), np.zeros(600, int)
        x[200:230] += 2 * rng.randn(30, 2); y[200:230] = 1
        np.save(d / "ECG_test.npy", x); np.save(d / "ECG_test_label.npy", y)
    p = root / "ptbxl"
    os.makedirs(p)
    ids = np.arange(1, 121)
    pd.DataFrame({"scp_codes": ["{'NORM': 100.0}" if i % 3 else "{'IMI': 100.0}" for i in ids],
                  "strat_fold": (ids % 10) + 1, "filename_lr": [f"r/{i}" for i in ids]},
                 index=pd.Index(ids, name="ecg_id")).to_csv(p / "ptbxl_database.csv")
    pd.DataFrame({"diagnostic": [1, 1], "diagnostic_class": ["NORM", "MI"]}, index=["NORM", "IMI"]).to_csv(p / "scp_statements.csv")
    np.savez(p / "ptbxl_cache_100.npz", X=np.stack([_ecg(rng, 1000, 12) for _ in ids]).astype(np.float32), ecg_id=ids)
    return dict(root=str(root), data=str(root / "dataset"), ptbxl=str(p), ck=str(root / "ck"))


def _main(env, *args):
    r = subprocess.run([sys.executable, "main.py", "--exp_root", env["ck"], "--seed", "3", *ARCH, *args],
                       cwd=ROOT, capture_output=True, text=True, timeout=600)
    assert r.returncode == 0, r.stdout[-1500:] + r.stderr[-1500:]
    return r.stdout


def _val_threshold(bundle_path, data, sets, p=97.5):
    det = load_bundle(bundle_path)
    info = torch.load(bundle_path, weights_only=True)["data_info"]
    ds = ECGSegLoader(data, det.win_size, 1, "val", val_ratio=info["val_ratio"], holdout_val=True, sets=sets)
    scores = np.concatenate([det.score(s) for s in ds.raw_val_segments])
    return float(np.percentile(scores, p)), det


@pytest.mark.parametrize("variant", ["full", "diff_only"])
def test_three_protocols(env, variant):
    # ---- giao thức 1+2 (Research-verse): train/test riêng từng tập; @ratio = oracle, @deploy = p97.5 validation ----
    ps = os.path.join(env["ck"], "per_set", variant, "seed3", "ECG_A")
    _main(env, "--mode", "train", "--dataset", "ECG", "--data_path", env["data"], "--sets", "A", "--variant", variant)
    _main(env, "--mode", "test", "--dataset", "ECG", "--data_path", env["data"], "--sets", "A", "--variant", variant)
    res = json.load(open(os.path.join(ps, "ECG_wsize50_test_results.json"), encoding="utf-8"))
    assert res["variant"] == variant and res["deployed"] is not None and "ORACLE" in json.dumps(res["notes"])
    assert [r["set"] for r in res["per_set"]] == ["A", "ALL"]
    thr, det = _val_threshold(os.path.join(ps, "ECG_wsize50_deploy.pt"), env["data"], ["A"])
    assert res["deployed"]["threshold"] == pytest.approx(thr, rel=1e-9)
    assert det.calibration["percentile"] == 97.5
    for f in ("config.json", "train_history.json", "ECG_wsize50_checkpoint.pth"):
        assert os.path.isfile(os.path.join(ps, f))
    # thời gian huấn luyện / suy luận được ghi để báo cáo (xem utils/timing.py)
    hist = json.load(open(os.path.join(ps, "train_history.json"), encoding="utf-8"))
    assert hist["timing"]["n_epochs"] >= 1 and hist["timing"]["total_s"] == pytest.approx(hist["train_seconds"])
    assert hist["timing"]["calibration_s"] >= 0 and len(hist["epochs"][0]) >= 6 and "epoch_s" in hist["epochs"][0]
    assert res["inference"]["total"]["seconds"] == pytest.approx(res["best_raw"]["single_pass_time"])
    assert res["inference"]["total"]["ms_per_point"] > 0 and res["per_set"][0]["inf_seconds"] > 0
    assert res["training"]["total_train_s"] == pytest.approx(hist["train_seconds"])      # per_set: không pretrain

    # ---- giao thức 3 (Deployment-verse): PTB-XL pretrain -> finetune 6 tập nối nhau -> test từng tập ----
    _main(env, "--mode", "train", "--dataset", "PTBXL", "--data_path", env["ptbxl"], "--variant", variant)
    pre = os.path.join(env["ck"], "ptbxl", variant, "seed3", "PTBXL_wsize50_checkpoint.pth")
    assert os.path.isfile(pre)
    out = _main(env, "--mode", "train", "--dataset", "ECG", "--data_path", env["data"], "--variant", variant,
                "--pretrained_model", "auto")
    assert "Pretrained: nạp" in out
    dp = os.path.join(env["ck"], "deploy", variant, "seed3")
    info = torch.load(os.path.join(dp, "ECG_wsize50_deploy.pt"), weights_only=True)["data_info"]
    assert info["variant"] == variant and info["stage"] == "deploy" and info["sets"] == list("ABCDEF")
    assert os.path.join("ptbxl", variant, "seed3") in info["pretrained_from"] and info["holdout_val"] is True
    _main(env, "--mode", "test", "--dataset", "ECG", "--data_path", env["data"], "--variant", variant,
          "--pretrained_model", "auto")
    res = json.load(open(os.path.join(dp, "ECG_wsize50_test_results.json"), encoding="utf-8"))
    assert [r["set"] for r in res["per_set"]] == list("ABCDEF") + ["ALL"]
    # deploy: tổng thời gian train = finetune + pretrain PTB-XL của CHÍNH variant/seed; suy luận có theo từng tập
    tr = res["training"]
    assert tr["pretrain"] is not None and variant in tr["pretrained_from"]
    assert tr["total_train_s"] == pytest.approx(tr["own"]["total_s"] + tr["pretrain"]["total_s"])
    assert [r["set"] for r in res["inference"]["per_set"]] == list("ABCDEF")
    thr, _ = _val_threshold(os.path.join(dp, "ECG_wsize50_deploy.pt"), env["data"], None)
    assert res["deployed"]["threshold"] == pytest.approx(thr, rel=1e-9)
