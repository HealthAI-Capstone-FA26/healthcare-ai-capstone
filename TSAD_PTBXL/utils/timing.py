"""
Đo thời gian huấn luyện / suy luận để đưa vào báo cáo (không import torch khi nạp module; torch chỉ được dùng
muộn để đồng bộ CUDA, nên kiểm thử được riêng).

ĐỊNH NGHĨA (ghi rõ khi báo cáo, vì "training time" có nhiều cách hiểu):

  Huấn luyện  (TrainTimer -> train_history.json["timing"])
    total_s        thời gian đồng hồ tường từ epoch 1 đến epoch cuối: train + validation mỗi epoch + lưu checkpoint.
                   KHÔNG gồm nạp dữ liệu, ghi config.json (hash dữ liệu) và calibrate ngưỡng. <- số "training time" chính.
    train_loop_s   tổng thời gian forward/backward/optimizer.
    val_s          tổng thời gian validation (+ lưu checkpoint khi cải thiện).
    n_epochs       số epoch THỰC SỰ chạy (early stopping có thể dừng sớm hơn --num_epochs).
    sec_per_epoch  total_s / n_epochs  -> so sánh công bằng giữa các variant dừng ở epoch khác nhau.
    time_to_best_s thời gian tích lũy đến hết epoch có checkpoint tốt nhất.
    calibration_s  nạp checkpoint tốt nhất + chấm điểm validation + ghi bundle (ngoài total_s).
    data_load_s    dựng dataset/scaler (ngoài total_s).

  Suy luận   (Detector.score_timed -> *_test_results.json["inference"])
    seconds        end-to-end: tín hiệu RAW -> điểm theo từng bước (scale + chia window + model + gộp điểm).
    model_seconds  chỉ phần model.anomaly_score (+ chuyển kết quả về CPU), không gồm scale/chia window.
    ms_per_point   seconds / số bước thời gian * 1000   (không phụ thuộc độ dài tập -> so sánh được giữa các tập).
    ms_per_window  seconds / số window đã chấm * 1000   (phụ thuộc stride; ghi kèm n_windows).
    Có warm-up trước khi đo (khởi tạo CUDA/cudnn không bị tính vào tập đầu tiên) và đồng bộ GPU trước/sau mỗi lần đo.
    Luôn ghi kèm thiết bị (CPU/GPU): con số chỉ có nghĩa trên cùng phần cứng.

  Ba giao thức:
    ptbxl    : chỉ có thời gian pretrain (train_history.json của <exp_root>/ptbxl/<variant>/seed<seed>)
    per_set  : 6 model riêng -> tổng thời gian train = SUM 6 tập; suy luận theo từng tập
    deploy   : thời gian finetune + thời gian pretrain PTB-XL (total_train_s); suy luận theo từng tập
"""
import json
import math
import os
import statistics
import time

NAN = float("nan")
TRAIN_HISTORY = "train_history.json"
INFER_KEYS = ("seconds", "model_seconds", "n_points", "n_windows", "ms_per_point", "ms_per_window", "points_per_sec")


# ---------------------------------------------------------------------- #
def sync_device(device=None):
    """Chờ GPU xong việc (CUDA bất đồng bộ -> không đồng bộ thì đo sai). Không có torch/CUDA/CPU -> bỏ qua."""
    try:
        import torch
    except ImportError:
        return
    if not torch.cuda.is_available():
        return
    dev = torch.device(device) if device is not None else None
    if dev is not None and dev.type != "cuda":
        return
    torch.cuda.synchronize(dev)


def device_label(device):
    """'cpu' hoặc 'cuda (<tên GPU>)' để ghi cạnh mọi con số thời gian."""
    try:
        import torch
        dev = torch.device(device)
        if dev.type == "cuda" and torch.cuda.is_available():
            return f"cuda ({torch.cuda.get_device_name(dev)})"
        return dev.type
    except Exception:  # noqa: BLE001
        return str(device)


def fmt_seconds(v, spec=".2f"):
    return "n/a" if v is None or (isinstance(v, float) and math.isnan(v)) else f"{v:{spec}}s"


def _div(a, b, scale=1.0):
    return None if a is None or not b else a / b * scale


# ---------------------------------------------------------------------- #
class Stopwatch:
    """with Stopwatch(device) as sw: ...; sw.seconds  (đồng bộ GPU trước và sau)."""

    def __init__(self, device=None, clock=None):
        self.device, self._clock, self.seconds = device, clock or time.perf_counter, None

    def __enter__(self):
        sync_device(self.device)
        self._t0 = self._clock()
        return self

    def __exit__(self, *exc):
        sync_device(self.device)
        self.seconds = self._clock() - self._t0
        return False


class TrainTimer:
    """
        t = TrainTimer(device); t.start()
        for epoch ...:
            t.epoch_start();  ...train...;  t.train_done();  ...validation + checkpoint...;  t.epoch_end(is_best)
        t.stop();  t.summary(best_epoch=...)
    """

    def __init__(self, device=None, clock=None):
        self.device, self._clock = device, clock or time.perf_counter
        self.epochs, self.total_s, self.time_to_best_s = [], 0.0, None
        self._t_start = self._t_epoch = self._t_train = None

    def _now(self):
        sync_device(self.device)
        return self._clock()

    def start(self):
        self._t_start = self._t_epoch = self._now()

    def epoch_start(self):
        self._t_epoch, self._t_train = self._now(), None

    def train_done(self):
        self._t_train = self._now()

    def epoch_end(self, is_best=False):
        t = self._now()
        mid = self._t_train if self._t_train is not None else t
        rec = {"epoch_s": t - self._t_epoch, "train_s": mid - self._t_epoch, "val_s": t - mid}
        if is_best:
            self.time_to_best_s = t - self._t_start
        self.epochs.append(rec)
        return rec

    def stop(self):
        self.total_s = self._now() - self._t_start
        return self.total_s

    def summary(self, best_epoch=None, **extra):
        n = len(self.epochs)
        total = self.total_s or sum(e["epoch_s"] for e in self.epochs)
        out = {
            "total_s": float(total),
            "train_loop_s": float(sum(e["train_s"] for e in self.epochs)),
            "val_s": float(sum(e["val_s"] for e in self.epochs)),
            "n_epochs": n,
            "sec_per_epoch": _div(float(total), n),
            "train_sec_per_epoch": _div(sum(e["train_s"] for e in self.epochs), n),
            "best_epoch": best_epoch,
            "time_to_best_s": self.time_to_best_s,
        }
        out.update(extra)
        return out


# ---------------------------------------------------------------------- #
def inference_record(name, seconds, n_points, n_windows, model_seconds=None):
    n_points, n_windows = int(n_points), int(n_windows)
    return {"set": name, "seconds": float(seconds),
            "model_seconds": None if model_seconds is None else float(model_seconds),
            "n_points": n_points, "n_windows": n_windows,
            "ms_per_point": _div(seconds, n_points, 1000.0),
            "ms_per_window": _div(seconds, n_windows, 1000.0),
            "points_per_sec": _div(n_points, seconds)}


def summarize_inference(records):
    """Gộp nhiều bản ghi: cộng thời gian/số điểm/số window rồi chia (pooled), không lấy trung bình các tỉ lệ."""
    recs = list(records)
    sec = sum(r["seconds"] for r in recs)
    msec = [r.get("model_seconds") for r in recs]
    msec = None if not recs or any(m is None for m in msec) else float(sum(msec))
    pts, win = sum(r["n_points"] for r in recs), sum(r["n_windows"] for r in recs)
    out = inference_record("ALL", sec, pts, win, msec)
    out["n_signals"] = len(recs)
    return out


def time_scoring(detector, named_signals, repeats=1, warmup=True, **score_kw):
    """
    Chấm điểm từng tín hiệu RAW bằng detector.score_timed và trả (list điểm, list bản ghi thời gian).
    Điểm lấy từ lượt đo ĐẦU TIÊN (cùng seed -> giống hệt detector.score); repeats > 1 chỉ để lấy trung vị thời gian.
    Warm-up chạy trên vài window đầu của tín hiệu đầu tiên; RNG toàn cục được khôi phục nên không đổi kết quả.
    """
    named = list(named_signals)
    if warmup and named:
        detector.warmup(named[0][1], **score_kw)
    scores, records = [], []
    for name, x in named:
        out, info = detector.score_timed(x, **score_kw)
        passes = [info] + [detector.score_timed(x, **score_kw)[1] for _ in range(max(int(repeats), 1) - 1)]
        med = statistics.median(p["seconds"] for p in passes)
        mm = [p.get("model_seconds") for p in passes]
        mm = None if any(m is None for m in mm) else statistics.median(mm)
        scores.append(out)
        records.append(inference_record(name, med, info["n_points"], info["n_windows"], mm))
    return scores, records


# ---------------------------------------------------------------------- #
def read_train_timing(run_dir):
    """Đọc timing từ <run_dir>/train_history.json; hỗ trợ file cũ chỉ có train_seconds. Không có -> None."""
    try:
        with open(os.path.join(run_dir, TRAIN_HISTORY), encoding="utf-8") as f:
            h = json.load(f)
    except (OSError, ValueError):
        return None
    t = dict(h.get("timing") or {})
    if "total_s" not in t and h.get("train_seconds") is not None:
        n = len(h.get("epochs", []))
        t.update(total_s=float(h["train_seconds"]), n_epochs=n, best_epoch=h.get("best_epoch"),
                 sec_per_epoch=_div(float(h["train_seconds"]), n))
    return t or None


def training_summary(run_dir, pretrained_ckpt=None):
    """
    Thời gian train của run này + của checkpoint pretrain nó khởi tạo từ (nếu có).
    total_train_s = own + pretrain; None nếu cần pretrain mà không tìm thấy (không đoán).
    """
    own = read_train_timing(run_dir)
    pre = read_train_timing(os.path.dirname(pretrained_ckpt)) if pretrained_ckpt else None
    total = None
    if own and own.get("total_s") is not None:
        if not pretrained_ckpt:
            total = own["total_s"]
        elif pre and pre.get("total_s") is not None:
            total = own["total_s"] + pre["total_s"]
    return {"own": own, "pretrain": pre, "pretrained_from": str(pretrained_ckpt) if pretrained_ckpt else None,
            "total_train_s": total}
