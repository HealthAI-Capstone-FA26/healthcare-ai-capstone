"""
OBJ-02 · metric (2): sensitivity (recall) của model trên TẬP TEST GIỮ LẠI — mục tiêu >= 90%.

  TC-OBJ02-12  recall trên ECG_A..F test (bundle + dataset THẬT) >= 0.90          [cần torch + checkpoint + dataset, tự skip nếu thiếu]
  TC-OBJ02-12a kiểm tra hàm đo recall (điểm / sự kiện) trên dữ liệu tổng hợp      [luôn chạy]

Chạy (từ thư mục gốc TSAD_PTBXL):
    ECG_BUNDLE_PATH=checkpoints/deploy/full/seed42/ECG_wsize100_deploy.pt ECG_DATASET_PATH=dataset python -m pytest tests/test_obj02_recall.py -s
    (hoặc python -m unittest tests.test_obj02_recall -v)

Định nghĩa (CẦN CHỐT với nhóm — bảng objectives chỉ ghi "sensitivity (recall)"):
  * 'event' (mặc định) : tỉ lệ ĐOẠN bất thường thật có >= 1 step bị model gắn cờ  -> phản ánh việc bác sĩ có thấy đoạn bất thường hay không.
  * 'point'            : recall từng step (cùng công thức recall_score trong predict.py) — khắt khe hơn nhiều.
  Chọn bằng biến môi trường ECG_RECALL_MODE=event|point. Ngưỡng dùng đúng ngưỡng calibrate sẵn trong bundle (không dùng nhãn test để chỉnh).
"""
import os
import unittest

import numpy as np

TARGET = 0.90
SETS = ["A", "B", "C", "D", "E", "F"]


def point_recall(y, flags):
    y, flags = np.asarray(y).astype(bool), np.asarray(flags).astype(bool)
    pos = int(y.sum())
    return (int((y & flags).sum()), pos)


def true_segments(y):
    y = np.asarray(y).astype(np.int8)
    edges = np.diff(np.concatenate([[0], y, [0]]))
    return list(zip(np.where(edges == 1)[0], np.where(edges == -1)[0]))          # [start, end)


def event_recall(y, flags):
    segs = true_segments(y)
    flags = np.asarray(flags).astype(bool)
    return (sum(1 for s, e in segs if flags[s:e].any()), len(segs))


class RecallMetricSelfCheck(unittest.TestCase):
    """TC-OBJ02-12a — đảm bảo chính phép đo đúng trước khi tin con số."""

    def test_point_and_event_recall(self):
        y = np.array([0, 1, 1, 1, 0, 0, 1, 1, 0, 1])
        f = np.array([0, 1, 0, 0, 0, 1, 0, 0, 0, 1])
        self.assertEqual(point_recall(y, f), (2, 6))             # 2 / 6 step
        self.assertEqual(event_recall(y, f), (2, 3))             # đoạn 1 và đoạn 3 được bắt, đoạn 2 bị lỡ
        self.assertEqual(event_recall(np.zeros(5), np.ones(5)), (0, 0))


@unittest.skipUnless(os.getenv("ECG_BUNDLE_PATH") or os.path.isfile("checkpoints/deploy/full/seed42/ECG_wsize100_deploy.pt"),
                     "Thiếu bundle checkpoints/deploy/full/seed42/ECG_wsize100_deploy.pt (đặt ECG_BUNDLE_PATH) — không đo được recall của model thật")
class ModelRecallOnHeldOutTest(unittest.TestCase):
    """TC-OBJ02-12 — sensitivity trên ECG_A..F/ECG_test.npy + ECG_test_label.npy."""

    def test_recall_at_least_90_percent(self):
        try:
            import torch  # noqa: F401
            from utils.deploy import load_bundle
        except Exception as e:                                                         # noqa: BLE001
            self.skipTest(f"Không nạp được torch/utils.deploy: {e}")

        bundle = os.getenv("ECG_BUNDLE_PATH", "checkpoints/deploy/full/seed42/ECG_wsize100_deploy.pt")
        root = os.getenv("ECG_DATASET_PATH", "dataset")
        mode = os.getenv("ECG_RECALL_MODE", "event")
        det = load_bundle(bundle, device=os.getenv("ECG_AI_DEVICE", "cpu"))
        self.assertIsNotNone(det.threshold, "Bundle chưa có ngưỡng calibrate")

        rows, hit_tot, pos_tot, seen = [], 0, 0, 0
        for s in SETS:
            sig, lab = (os.path.join(root, f"ECG_{s}", n) for n in ("ECG_test.npy", "ECG_test_label.npy"))
            if not (os.path.isfile(sig) and os.path.isfile(lab)):
                continue
            seen += 1
            x, y = np.load(sig), np.load(lab).reshape(-1).astype(int)
            _, flags = det.detect(x, seed=0, nan_policy="interpolate")
            y = y[: len(flags)]
            ph, pp_ = point_recall(y, flags)
            eh, ep = event_recall(y, flags)
            rows.append((f"ECG_{s}", ph, pp_, eh, ep))
            hit_tot, pos_tot = (hit_tot + (eh if mode == "event" else ph)), (pos_tot + (ep if mode == "event" else pp_))

        if not seen:
            self.skipTest(f"Không có ECG_x/ECG_test.npy + ECG_test_label.npy trong '{root}'")
        print(f"\n{'set':<8}{'point R':>12}{'event R':>12}")
        for n, ph, pp_, eh, ep in rows:
            print(f"{n:<8}{(ph / pp_ if pp_ else float('nan')):>12.3f}{(eh / ep if ep else float('nan')):>12.3f}")
        recall = hit_tot / pos_tot if pos_tot else float("nan")
        print(f"POOLED recall ({mode}) = {recall:.3f}  (mục tiêu >= {TARGET})")
        self.assertGreaterEqual(recall, TARGET, f"recall {mode} = {recall:.3f} < {TARGET}")


if __name__ == "__main__":
    unittest.main()
