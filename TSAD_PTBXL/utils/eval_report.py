"""
Tính metric đánh giá dùng chung cho solver.test() (không phụ thuộc torch, kiểm thử được riêng).

  threshold_free(gt, score)       : AUC-ROC, AUC-PR, VUS-ROC, VUS-PR  -> CHỈ SỐ CHÍNH, không phụ thuộc ngưỡng
  at_threshold(gt, pred)          : P/R/F1 point-wise (không PA), P/R/F1 point-adjust (PA), P/R/F1 Affiliation
                                    (+ Range-based nếu with_range) tại MỘT dự đoán nhị phân
  scaler_mismatch(...)            : phát hiện scaler dựng lại từ dữ liệu lệch với scaler trong bundle

Lưu ý khi đọc kết quả: PA điều chỉnh dự đoán theo cả đoạn bất thường nên có thể cao hơn thực tế; luôn báo cáo PA CẠNH
F1 không-PA, không dùng PA riêng lẻ.
"""
import numpy as np
from sklearn.metrics import precision_score, recall_score
from tsadmetrics.metrics.spm import PointwiseAucRoc, PointwiseAucPr
from tsadmetrics.metrics.tem.tpdm import PointadjustedFScore, RangebasedFScore
from tsadmetrics.metrics.tem.tstm import VusRoc, VusPr, AffiliationbasedFScore

from utils.metric_support import _RANGE_KW, _point_adjust, _pr_f1_from_fbeta

NAN = float("nan")
VUS_WINDOW = 100          # khớp solver.py / predict.py


def _safe(fn, *a, **kw):
    """Một metric lỗi (vd. không có dự đoán dương) -> NaN, không làm hỏng cả báo cáo."""
    try:
        return fn(*a, **kw)
    except Exception as e:  # noqa: BLE001
        print(f"[WARN] metric lỗi: {type(e).__name__}: {e}")
        return NAN


def _prf(y, pred):
    p = float(precision_score(y, pred, zero_division=0))
    r = float(recall_score(y, pred, zero_division=0))
    return p, r, (2 * p * r / (p + r) if p + r > 0 else 0.0)


def _triple(res):
    return tuple(float(v) for v in res) if isinstance(res, tuple) and len(res) == 3 else (NAN, NAN, NAN)


def has_both_classes(y):
    y = np.asarray(y)
    return 0 < y.sum() < len(y)


def threshold_free(gt, score, vus_window=VUS_WINDOW):
    """AUC-ROC, AUC-PR, VUS-ROC, VUS-PR trên điểm liên tục. NaN nếu nhãn chỉ có 1 lớp."""
    y = np.asarray(gt).astype(int)
    s = np.asarray(score, dtype=float)
    if not has_both_classes(y):
        return {"auc_roc": NAN, "auc_pr": NAN, "vus_roc": NAN, "vus_pr": NAN}
    return {
        "auc_roc": float(_safe(PointwiseAucRoc().compute, y, s)),
        "auc_pr": float(_safe(PointwiseAucPr().compute, y, s)),
        "vus_roc": float(_safe(VusRoc(window=vus_window).compute, y, s)),
        "vus_pr": float(_safe(VusPr(window=vus_window).compute, y, s)),
    }


def at_threshold(gt, pred, with_range=False):
    """
    Metric tại một dự đoán nhị phân `pred` (đã áp ngưỡng). Khóa trả về:
      p, r, f1                : point-wise, KHÔNG PA
      pa_p, pa_r, pa_f1       : sau point-adjust
      aff_p, aff_r, aff_f1    : Affiliation
      range_p, range_r, range_f1 (nếu with_range)
    """
    y = np.asarray(gt).astype(int)
    pred = np.asarray(pred).astype(int)

    out = {}
    out["p"], out["r"], out["f1"] = _prf(y, pred)

    adj = _point_adjust(y, pred)
    out["pa_p"], out["pa_r"], _ = _prf(y, adj)
    out["pa_f1"] = float(_safe(PointadjustedFScore(beta=1.0).compute, y, pred))

    both = has_both_classes(y)
    out["aff_p"], out["aff_r"], out["aff_f1"] = (
        _triple(_safe(_pr_f1_from_fbeta, AffiliationbasedFScore, y, pred)) if both else (NAN, NAN, NAN))
    if with_range:
        out["range_p"], out["range_r"], out["range_f1"] = (
            _triple(_safe(_pr_f1_from_fbeta, RangebasedFScore, y, pred, **_RANGE_KW)) if both else (NAN, NAN, NAN))
    return out


def scaler_mismatch(bundle_center, bundle_scale, data_center, data_scale, bundle_info, cfg):
    """
    So scaler trong bundle (đã dùng khi train) với scaler dựng lại từ dữ liệu theo cấu hình dòng lệnh.
    Trả None nếu khớp; ngược lại trả thông điệp lỗi nêu rõ tham số nào lệch.
    cfg: dict(val_ratio=..., holdout_val=..., sets=[...]) của lần test hiện tại.
    """
    bc, bs = np.asarray(bundle_center, dtype=float), np.asarray(bundle_scale, dtype=float)
    dc, ds_ = np.asarray(data_center, dtype=float), np.asarray(data_scale, dtype=float)
    if bc.shape == dc.shape and np.allclose(bc, dc, rtol=1e-6, atol=1e-9) \
            and np.allclose(bs, ds_, rtol=1e-6, atol=1e-9):
        return None

    info = bundle_info or {}
    hints = []
    if "val_ratio" in info and abs(float(info["val_ratio"]) - float(cfg["val_ratio"])) > 1e-12:
        hints.append(f"val_ratio: bundle={info['val_ratio']} nhưng --val_ratio={cfg['val_ratio']}")
    if "holdout_val" in info and bool(info["holdout_val"]) != bool(cfg["holdout_val"]):
        hints.append(f"holdout_val: bundle={info['holdout_val']} nhưng --holdout_val={cfg['holdout_val']}")
    if "sets" in info and list(info["sets"]) != list(cfg["sets"]):
        hints.append(f"sets: bundle={list(info['sets'])} nhưng dữ liệu test đang nạp {list(cfg['sets'])}")
    detail = "; ".join(hints) if hints else "không xác định được tham số lệch (dữ liệu train có thể đã thay đổi)"
    return ("Scaler dựng lại từ dữ liệu KHÁC scaler trong bundle, nên điểm test sẽ bị lệch so với lúc train. "
            f"Nguyên nhân: {detail}. Hãy chạy test với đúng --val_ratio/--holdout_val/--sets như lúc train.")
