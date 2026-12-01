"""
Train + test RIÊNG TỪNG TẬP: mỗi tập ECG_X được train trên ECG_X/ECG_train.npy và
test trên ECG_X/ECG_test.npy (+ ECG_test_label.npy). Mỗi tập có model/checkpoint/bundle riêng.

Ví dụ (chạy từ thư mục gốc dự án):
    py run_per_set.py --data_path dataset                       # cả A..F: train rồi test
    py run_per_set.py --data_path dataset --sets A C            # chỉ A và C
    py run_per_set.py --data_path dataset --stage test          # chỉ test (đã có checkpoint)
    py run_per_set.py --data_path dataset --pretrained checkpoints/ptbxl/PTBXL_wsize100_checkpoint.pth
    py run_per_set.py --data_path dataset --num_epochs 30 --lr 5e-4   # tham số lạ được chuyển thẳng cho main.py

Kết quả:
    <save_root>/ECG_X/{train,test}.log                 log từng tập
    <save_root>/ECG_X/ECG_wsize100_checkpoint.pth      checkpoint tốt nhất
    <save_root>/ECG_X/ECG_wsize100_deploy.pt           bundle deploy (model + scaler + ngưỡng)
    <save_root>/ECG_X/ECG_wsize100_test_results.json   metric test của tập đó
    <save_root>/per_set_summary.csv                    bảng tổng hợp 6 tập
"""
import argparse
import csv
import json
import os
import subprocess
import sys
import time

from data_factory.data_loader import ECG_SETS

HERE = os.path.dirname(os.path.abspath(__file__))

# Kiến trúc + dữ liệu: PHẢI giống nhau giữa train và test (scaler fit lại từ train nên val_ratio/holdout_val cũng phải khớp).
COMMON = ["--dataset", "ECG", "--win_size", "100",
          "--in_channels", "32", "64", "128", "--out_channels", "128", "64", "32", "--kernel_size", "3", "5", "7",
          "--z_dim", "32", "--dropout", "0.1", "--causal", "true", "--diff_steps", "100", "--beta_kl", "0.01",
          "--detach_gen", "false", "--val_ratio", "0.3", "--holdout_val", "true", "--seed", "42"]
TRAIN_ONLY = ["--lr", "5e-4", "--batch_size", "256", "--num_epochs", "50", "--patience", "5",
              "--grad_clip", "1.0", "--threshold_percentile", "97.5"]


def norm_set(v):
    name = v.upper().replace("ECG_", "")
    if name not in ECG_SETS:
        raise argparse.ArgumentTypeError(f"tập '{v}' không hợp lệ, chọn trong {ECG_SETS}")
    return name


def run(cmd, log_path):
    """Chạy lệnh, in ra màn hình và ghi log cùng lúc. Trả về returncode."""
    env = dict(os.environ, PYTHONUTF8="1", PYTHONIOENCODING="utf-8")
    print("\n$ " + " ".join(cmd), flush=True)
    with open(log_path, "w", encoding="utf-8") as log:
        log.write("$ " + " ".join(cmd) + "\n")
        proc = subprocess.Popen(cmd, cwd=HERE, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, encoding="utf-8", errors="replace", bufsize=1)
        for line in proc.stdout:
            sys.stdout.write(line)
            log.write(line)
        return proc.wait()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data_path", default="dataset", help="thư mục chứa ECG_A..ECG_F")
    ap.add_argument("--sets", type=norm_set, nargs="+", default=ECG_SETS, help="các tập cần chạy (mặc định A..F)")
    ap.add_argument("--stage", choices=["train", "test", "both"], default="both")
    ap.add_argument("--save_root", default="checkpoints/per_set", help="mỗi tập lưu vào <save_root>/ECG_X")
    ap.add_argument("--pretrained", default=None,
                    help="checkpoint pretrain (vd. PTB-XL) dùng khởi tạo cho MỌI tập; mặc định train từ đầu")
    ap.add_argument("--python", default=sys.executable, help="interpreter dùng chạy main.py")
    args, extra = ap.parse_known_args()   # extra (vd. --num_epochs 30) được nối cuối nên ghi đè mặc định

    start = time.time()
    failed = []
    for name in args.sets:
        out_dir = os.path.join(args.save_root, f"ECG_{name}")
        os.makedirs(os.path.join(HERE, out_dir), exist_ok=True)
        base = [args.python, "main.py", "--data_path", args.data_path, "--sets", name,
                "--model_save_path", out_dir] + COMMON

        print(f"\n{'=' * 20} ECG_{name} {'=' * 20}", flush=True)
        if args.stage in ("train", "both"):
            cmd = base + ["--mode", "train"] + TRAIN_ONLY
            if args.pretrained:
                cmd += ["--pretrained_model", args.pretrained]
            if run(cmd + extra, os.path.join(HERE, out_dir, "train.log")) != 0:
                print(f"[LỖI] train ECG_{name} thất bại, xem {out_dir}/train.log")
                failed.append((name, "train"))
                continue
        if args.stage in ("test", "both"):
            if run(base + ["--mode", "test"] + extra, os.path.join(HERE, out_dir, "test.log")) != 0:
                print(f"[LỖI] test ECG_{name} thất bại, xem {out_dir}/test.log")
                failed.append((name, "test"))

    summarize(args.sets, args.save_root)
    print(f"\nTổng thời gian: {time.time() - start:.0f}s")
    if failed:
        print("Thất bại:", ", ".join(f"ECG_{n} ({st})" for n, st in failed))
        sys.exit(1)


def summarize(sets, save_root):
    rows = []
    for name in sets:
        p = os.path.join(HERE, save_root, f"ECG_{name}", "ECG_wsize100_test_results.json")
        if not os.path.isfile(p):
            continue
        with open(p, encoding="utf-8") as f:
            res = json.load(f)
        rec = next((r for r in res["per_set"] if r["set"] == name), None)
        if rec is None:
            continue
        rec = dict(rec)
        rec["best_ratio"] = res["best_raw"].get("ratio")
        rec["f1_raw_best"] = res["best_raw"].get("f1")
        rec["f1_pa_best"] = res["best_pa"].get("f1")
        rows.append(rec)
    if not rows:
        print("\n(Chưa có kết quả test nào để tổng hợp)")
        return

    # Thứ tự cột CSV: các cột cũ giữ nguyên vị trí, cột mới nối thêm ở cuối.
    old_cols = ["set", "steps", "anom_pct", "auc_roc", "auc_pr", "p_ratio", "r_ratio", "f1_ratio",
                "p_deploy", "r_deploy", "f1_deploy", "best_ratio", "f1_raw_best", "f1_pa_best"]
    new_cols = ["vus_roc", "vus_pr",
                "pa_p_ratio", "pa_r_ratio", "pa_f1_ratio", "aff_p_ratio", "aff_r_ratio", "aff_f1_ratio",
                "pa_p_deploy", "pa_r_deploy", "pa_f1_deploy", "aff_p_deploy", "aff_r_deploy", "aff_f1_deploy"]
    cols = [c for c in old_cols + new_cols if any(c in r for r in rows)]

    def fmt(v):
        return "-" if v is None else (f"{v:.4f}" if isinstance(v, float) else str(v))

    def mean_of(c):
        vals = [r[c] for r in rows if isinstance(r.get(c), float) and r[c] == r[c]]
        return sum(vals) / len(vals) if vals else None

    def show(title, show_cols):
        show_cols = [c for c in show_cols if c in cols]
        if len(show_cols) < 2:          # kết quả cũ không có nhóm cột này
            return
        print(f"\n--- {title} ---")
        print("".join(f"{c:>15}" for c in show_cols))
        for r in rows:
            print("".join(f"{fmt(r.get(c)):>15}" for c in show_cols))
        print("".join(f"{'MEAN':>15}" if c == "set" else f"{fmt(mean_of(c)):>15}" for c in show_cols))

    print("\n================ PER-SET SUMMARY (mỗi tập một model) ================")
    show("MAIN: chỉ số không phụ thuộc ngưỡng", ["set", "steps", "anom_pct", "auc_roc", "auc_pr", "vus_roc", "vus_pr"])
    show("BEST (ngưỡng chọn bằng nhãn test: oracle, cận trên)",
         ["set", "p_ratio", "r_ratio", "f1_ratio", "pa_f1_ratio", "aff_f1_ratio", "f1_pa_best", "best_ratio"])
    show("DEPLOYED (ngưỡng calibrate trên validation, không dùng nhãn)",
         ["set", "p_deploy", "r_deploy", "f1_deploy", "pa_f1_deploy", "aff_f1_deploy"])
    print("\nPA (pa_*) và Affiliation (aff_*) được đọc CẠNH F1 không-PA; P/R/F1 đầy đủ của PA/Aff nằm trong CSV.")

    csv_path = os.path.join(HERE, save_root, "per_set_summary.csv")
    with open(csv_path, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore")
        w.writeheader()
        w.writerows(rows)
    print(f"Đã ghi {os.path.join(save_root, 'per_set_summary.csv')}")


if __name__ == "__main__":
    main()
