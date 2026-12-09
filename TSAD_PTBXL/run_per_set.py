"""
Research-verse: train + test RIÊNG TỪNG TẬP. Mỗi tập ECG_X train từ đầu trên ECG_X/ECG_train.npy (đuôi val_ratio làm
validation) và test trên ECG_X/ECG_test.npy (+ ECG_test_label.npy). Mỗi (variant, seed, tập) có model/bundle riêng.

MỘT lần chạy cho ra cả hai giao thức Research-verse (cùng model, chỉ khác cách đặt ngưỡng):
    @ratio  : ngưỡng chọn bằng NHÃN TEST (oracle, cận trên)              -> Research-verse
    @deploy : ngưỡng = percentile 97.5 điểm validation, không dùng nhãn   -> Research-verse + ngưỡng validation

Ví dụ (từ thư mục gốc dự án):
    py run_per_set.py --data_path dataset                              # variant full, seed 42, cả A..F
    py run_per_set.py --data_path dataset --variant full vae_only diff_only k3 k3_5 --seeds 42 43 44
    py run_per_set.py --data_path dataset --sets A C --stage test      # chỉ test lại (đã có checkpoint)
    py run_per_set.py --data_path dataset --num_epochs 30 --lr 5e-4    # tham số lạ chuyển thẳng cho main.py

Kết quả (xem utils/experiment.py):
    <exp_root>/per_set/<variant>/seed<seed>/ECG_X/{train,test}.log, *_checkpoint.pth, *_deploy.pt, *_test_results.json,
                                                  config.json, train_history.json
    <exp_root>/per_set/<variant>/seed<seed>/per_set_summary.csv
"""
import argparse
import csv
import json
import os
import subprocess
import sys
import time
from utils.experiment import PRESETS, resolve_run, set_seed
from data_factory.data_loader import ECG_SETS
from utils.experiment import PRESETS, run_dir
from utils.timing import read_train_timing

HERE = os.path.dirname(os.path.abspath(__file__))

# Kiến trúc + dữ liệu: PHẢI giống nhau giữa train và test (scaler fit lại từ train nên val_ratio/holdout_val cũng phải khớp).
# kernel_size/branches do --variant quyết định; seed do --seeds.
COMMON = ["--dataset", "ECG", "--win_size", "100",
          "--in_channels", "32", "64", "128", "--out_channels", "128", "64", "32",
          "--z_dim", "32", "--dropout", "0.1", "--causal", "true", "--diff_steps", "100", "--beta_kl", "0.01",
          "--detach_gen", "false", "--val_ratio", "0.3", "--holdout_val", "true"]
TRAIN_ONLY = ["--lr", "5e-4", "--batch_size", "256", "--num_epochs", "50", "--patience", "5",
              "--grad_clip", "1.0", "--threshold_percentile", "97.5"]


def norm_set(v):
    name = v.upper().replace("ECG_", "")
    if name not in ECG_SETS:
        raise argparse.ArgumentTypeError(f"tập '{v}' không hợp lệ, chọn trong {ECG_SETS}")
    return name


def run(cmd, log_path, seed=None):
    """Chạy lệnh, in ra màn hình và ghi log cùng lúc. Trả về returncode."""
    env = dict(os.environ, PYTHONUTF8="1", PYTHONIOENCODING="utf-8")
    if seed is not None:
        env["PYTHONHASHSEED"] = str(seed)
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
    ap.add_argument("--exp_root", default="checkpoints", help="mỗi lần chạy lưu vào <exp_root>/per_set/<variant>/seed<seed>/ECG_X")
    ap.add_argument("--variant", nargs="+", default=["full"], choices=sorted(PRESETS), help="biến thể ablation (có thể nhiều)")
    ap.add_argument("--seeds", type=int, nargs="+", default=[42], help="nhiều seed -> báo cáo mean±std, không chọn seed đẹp")
    ap.add_argument("--python", default=sys.executable, help="interpreter dùng chạy main.py")
    args, extra = ap.parse_known_args()   # extra (vd. --num_epochs 30) được nối cuối nên ghi đè mặc định
    for bad in ("--pretrained_model", "--holdout_val", "--model_save_path", "--sets"):
        if bad in extra:
            ap.error(f"{bad} không được truyền qua run_per_set.py: giao thức per-set là train từ đầu trên phần train "
                     "của từng tập, validation giữ lại, thư mục lưu tự động (dùng main.py nếu muốn khác).")

    start = time.time()
    failed = []
    for variant in args.variant:
        for seed in args.seeds:
            set_seed(seed)
            base_dir = run_dir(args.exp_root, "per_set", variant, seed)
            for name in args.sets:
                out_dir = os.path.join(base_dir, f"ECG_{name}")
                os.makedirs(os.path.join(HERE, out_dir), exist_ok=True)
                base = [args.python, "main.py", "--data_path", args.data_path, "--sets", name,
                        "--exp_root", args.exp_root, "--variant", variant, "--seed", str(seed)] + COMMON

                print(f"\n{'=' * 20} {variant} | seed {seed} | ECG_{name} {'=' * 20}", flush=True)
                if args.stage in ("train", "both"):
                    cmd = base + ["--mode", "train"] + TRAIN_ONLY
                    if run(cmd + extra, os.path.join(HERE, out_dir, "train.log"), seed) != 0:
                        print(f"[LỖI] train ECG_{name} thất bại, xem {out_dir}/train.log")
                        failed.append((variant, seed, name, "train"))
                        continue
                if args.stage in ("test", "both"):
                    if run(base + ["--mode", "test"] + extra, os.path.join(HERE, out_dir, "test.log"), seed) != 0:
                        print(f"[LỖI] test ECG_{name} thất bại, xem {out_dir}/test.log")
                        failed.append((variant, seed, name, "test"))
            print(f"\n######## {variant} | seed {seed} ########")
            summarize(args.sets, base_dir)

    print(f"\nTổng thời gian: {time.time() - start:.0f}s")
    if failed:
        print("Thất bại:", ", ".join(f"{v}/seed{sd}/ECG_{n} ({st})" for v, sd, n, st in failed))
        sys.exit(1)


def summarize(sets, base_dir):
    rows = []
    for name in sets:
        p = os.path.join(HERE, base_dir, f"ECG_{name}", "ECG_wsize100_test_results.json")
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
        rec["p_pa_best"] = res["best_pa"].get("precision")       # P/R/ratio tại ngưỡng tối ưu F1-PA (khác ratio của F1 raw)
        rec["r_pa_best"] = res["best_pa"].get("recall")
        rec["best_ratio_pa"] = res["best_pa"].get("ratio")
        tt = read_train_timing(os.path.join(HERE, base_dir, f"ECG_{name}"))      # thời gian train của model của tập này
        if tt:
            rec["train_s"], rec["train_epochs"] = tt.get("total_s"), tt.get("n_epochs")
            rec["train_s_per_epoch"] = tt.get("sec_per_epoch")
        rows.append(rec)
    if not rows:
        print("\n(Chưa có kết quả test nào để tổng hợp)")
        return

    # Chỉ giữ: AUC/VUS (không phụ thuộc ngưỡng), PA-P/PA-R/PA-F1 + Aff-F1 (tại ngưỡng best-oracle và ngưỡng deploy),
    # cùng các cột hỗ trợ: steps, anom_pct, thời gian. (P/R/F1 raw vẫn nằm trong *_test_results.json.)
    free_cols = ["auc_roc", "auc_pr", "vus_roc", "vus_pr"]
    best_cols = ["p_pa_best", "r_pa_best", "f1_pa_best", "aff_f1_best"]
    dep_cols = ["pa_p_deploy", "pa_r_deploy", "pa_f1_deploy", "aff_f1_deploy"]
    time_cols = ["train_epochs", "train_s", "train_s_per_epoch", "inf_seconds", "inf_ms_per_point", "inf_ms_per_window"]
    cols = [c for c in ["set", "steps", "anom_pct"] + free_cols + best_cols + dep_cols + time_cols if any(c in r for r in rows)]

    def fmt(v):
        return "-" if v is None else (f"{v:.4f}" if isinstance(v, float) else str(v))

    def mean_of(c):
        vals = [r[c] for r in rows if isinstance(r.get(c), (int, float)) and r[c] == r[c]]
        return sum(vals) / len(vals) if vals else None

    def sum_of(c):
        vals = [r[c] for r in rows if isinstance(r.get(c), (int, float)) and r[c] == r[c]]
        return sum(vals) if vals else None

    def show(title, show_cols, sum_cols=()):
        show_cols = [c for c in show_cols if c in cols]
        if len(show_cols) < 2:          # kết quả cũ không có nhóm cột này
            return
        w = {c: max(15, len(c) + 2) for c in show_cols}
        print(f"\n--- {title} ---")
        print("".join(f"{c:>{w[c]}}" for c in show_cols))
        for r in rows:
            print("".join(f"{fmt(r.get(c)):>{w[c]}}" for c in show_cols))
        print("".join(f"{'MEAN':>{w[c]}}" if c == "set" else f"{fmt(mean_of(c)):>{w[c]}}" for c in show_cols))
        if sum_cols:
            print("".join(f"{'SUM':>{w[c]}}" if c == "set" else f"{fmt(sum_of(c)) if c in sum_cols else '':>{w[c]}}"
                          for c in show_cols))

    print("\n================ PER-SET SUMMARY (mỗi tập một model) ================")
    show("THRESHOLD-FREE (chỉ số chính) - AUC / VUS", ["set", "steps", "anom_pct", "auc_roc", "auc_pr", "vus_roc", "vus_pr"])
    show("BEST (ngưỡng chọn bằng nhãn test: oracle, cận trên) - PA-P / PA-R / PA-F1",
         ["set", "p_pa_best", "r_pa_best", "f1_pa_best"])
    show("BEST - Aff-F1 (ngưỡng tối ưu riêng của Aff-F1, oracle)", ["set", "aff_f1_best"])
    show("DEPLOYED (ngưỡng p97.5 validation, không dùng nhãn) - PA-P / PA-R / PA-F1",
         ["set", "pa_p_deploy", "pa_r_deploy", "pa_f1_deploy"])
    show("DEPLOYED - Aff-F1", ["set", "aff_f1_deploy"])
    show("THỜI GIAN: huấn luyện (mỗi tập một model: SUM = tổng chi phí train 6 model) và suy luận trên test của tập đó",
         ["set", "train_epochs", "train_s", "train_s_per_epoch", "inf_seconds", "inf_ms_per_point", "inf_ms_per_window"],
         sum_cols=("train_s", "inf_seconds"))
    print("Thời gian: train_s = đồng hồ tường epoch 1..cuối (gồm validation + checkpoint); inf_* = end-to-end RAW->điểm, "
          "đã warm-up + đồng bộ GPU; so sánh chỉ có nghĩa trên cùng phần cứng (xem utils/timing.py).")

    csv_path = os.path.join(HERE, base_dir, "per_set_summary.csv")
    with open(csv_path, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore")
        w.writeheader()
        w.writerows(rows)
    print(f"Đã ghi {os.path.join(base_dir, 'per_set_summary.csv')}")


if __name__ == "__main__":
    main()