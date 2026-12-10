"""
Tổng hợp kết quả test của MỌI lần chạy (stage x variant x seed) thành bảng mean ± std qua các seed.

    py summarize_results.py --exp_root checkpoints
    py summarize_results.py --exp_root checkpoints --stages per_set deploy --out checkpoints/summary.csv

Quy ước báo cáo (để khỏi vô tình thổi phồng kết quả):
  * Chỉ số chính: AUC-ROC / AUC-PR / VUS-ROC / VUS-PR (không phụ thuộc ngưỡng).
  * "@deploy" = ngưỡng p97.5 validation (không dùng nhãn test) -> con số có thể báo cáo như hiệu năng thực tế.
  * "@ratio(ORACLE)" = ngưỡng chọn bằng nhãn test -> cận trên, phải ghi rõ là oracle, không dùng làm headline.
  * THỜI GIAN (bảng thứ hai + <out>_timing.csv; định nghĩa chi tiết trong utils/timing.py):
      train_s       per_set: TỔNG thời gian train 6 model riêng | deploy: thời gian finetune | ptbxl: thời gian pretrain
      pretrain_s    deploy: thời gian pretrain PTB-XL của CHÍNH variant/seed đó (nan nếu thiếu train_history.json)
      total_train_s train_s + pretrain_s  <- chi phí thật để có model Deployment-verse
      infer_s       tổng thời gian suy luận end-to-end trên test của 6 tập; ms/step, ms/window = pooled (tổng giây / tổng bước)
    Thời gian chỉ so sánh được khi cùng phần cứng; mean ± std qua seed như metric.
  * Mỗi seed: trung bình macro qua 6 tập (mỗi tập trọng số bằng nhau); std tính qua các seed (ddof=1). Chạy < 3 seed
    thì std không đáng tin -> bảng sẽ cảnh báo. Bộ (variant, seed) chưa đủ 6 tập bị bỏ qua và được liệt kê.
"""
import argparse
import csv
import glob
import json
import os
import re
from collections import defaultdict

import numpy as np

from utils.timing import read_train_timing

SETS = list("ABCDEF")
METRICS = [("auc_roc", "AUC-ROC"), ("auc_pr", "AUC-PR"), ("vus_roc", "VUS-ROC"), ("vus_pr", "VUS-PR"),
           ("pa_p_deploy", "PA-P@deploy"), ("pa_r_deploy", "PA-R@deploy"), ("pa_f1_deploy", "PA-F1@deploy"),
           ("aff_f1_deploy", "AffF1@deploy"),
           ("p_pa_best", "PA-P best(ORACLE)"), ("r_pa_best", "PA-R best(ORACLE)"), ("f1_pa_best", "PA-F1 best(ORACLE)"),
           ("aff_f1_best", "AffF1 best(ORACLE)")]
# Nhóm cột khi in bảng theo từng tập (mỗi bảng đủ hẹp để đọc)
GROUPS = [("THRESHOLD-FREE", ["auc_roc", "auc_pr", "vus_roc", "vus_pr"]),
          ("DEPLOYED (p97.5 validation)", ["pa_p_deploy", "pa_r_deploy", "pa_f1_deploy", "aff_f1_deploy"]),
          ("BEST (ORACLE, cận trên)", ["p_pa_best", "r_pa_best", "f1_pa_best", "aff_f1_best"])]


def collect(exp_root, stages):
    """-> {(stage, variant): {seed: {set: record}}}"""
    out = defaultdict(lambda: defaultdict(dict))
    for stage in stages:
        pattern = os.path.join(exp_root, stage, "*", "seed*", "**", "*_test_results.json")
        for path in glob.glob(pattern, recursive=True):
            rel = os.path.relpath(path, os.path.join(exp_root, stage)).split(os.sep)
            variant, seed = rel[0], int(re.sub(r"\D", "", rel[1]))
            with open(path, encoding="utf-8") as f:
                res = json.load(f)
            for r in res["per_set"]:
                if r["set"] in SETS:
                    out[(stage, variant)][seed][r["set"]] = r
    return out


TIME_COLS = [("train_s", "train_s"), ("pretrain_s", "pretrain_s"), ("total_train_s", "total_train_s"),
             ("epochs", "epochs"), ("sec_per_epoch", "s/epoch"), ("infer_s", "infer_s"),
             ("infer_ms_step", "ms/step"), ("infer_ms_window", "ms/window")]
NAN = float("nan")


def _num(v):
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v == v else NAN


def _sum_all(vals):
    """Tổng; nan nếu thiếu bất kỳ giá trị nào (không báo tổng thiếu như thể đủ)."""
    vals = [_num(v) for v in vals]
    return float(sum(vals)) if vals and not any(v != v for v in vals) else NAN


def _infer_cols(recs):
    """recs: các dòng per_set (khóa inf_*) -> infer_s, ms/step, ms/window gộp (pooled)."""
    sec = _sum_all([r.get("inf_seconds") for r in recs])
    steps = _sum_all([r.get("steps") for r in recs])
    wins = _sum_all([r.get("inf_n_windows") for r in recs])
    return {"infer_s": sec,
            "infer_ms_step": sec / steps * 1000.0 if steps == steps and steps and sec == sec else NAN,
            "infer_ms_window": sec / wins * 1000.0 if wins == wins and wins and sec == sec else NAN}


def collect_timing(exp_root, stages):
    """-> {(stage, variant): {seed: {cột thời gian}}}; chỉ nhận bộ đủ 6 tập (như metric). Stage 'ptbxl' chỉ có cột train."""
    groups = defaultdict(lambda: defaultdict(lambda: {"trains": [], "recs": {}}))
    for stage in [x for x in stages if x != "ptbxl"]:
        for path in glob.glob(os.path.join(exp_root, stage, "*", "seed*", "**", "*_test_results.json"), recursive=True):
            rel = os.path.relpath(path, os.path.join(exp_root, stage)).split(os.sep)
            variant, seed = rel[0], int(re.sub(r"\D", "", rel[1]))
            with open(path, encoding="utf-8") as f:
                res = json.load(f)
            g = groups[(stage, variant)][seed]
            g["trains"].append(read_train_timing(os.path.dirname(path)))
            for r in res["per_set"]:
                if r["set"] in SETS:
                    g["recs"][r["set"]] = r

    out = defaultdict(dict)
    for (stage, variant), seeds in groups.items():
        for seed, g in seeds.items():
            if set(g["recs"]) != set(SETS):
                continue
            trains = g["trains"]
            ok = all(t and t.get("total_s") is not None for t in trains)
            train_s = _sum_all([t.get("total_s") if t else None for t in trains]) if ok else NAN
            epochs = _sum_all([t.get("n_epochs") if t else None for t in trains]) if ok else NAN
            row = {"train_s": train_s, "epochs": epochs,
                   "sec_per_epoch": train_s / epochs if epochs == epochs and epochs and train_s == train_s else NAN}
            if stage == "deploy":                      # + pretrain PTB-XL của chính variant/seed
                pre = read_train_timing(os.path.join(exp_root, "ptbxl", variant, f"seed{seed}"))
                row["pretrain_s"] = _num(pre.get("total_s")) if pre else NAN
                row["total_train_s"] = train_s + row["pretrain_s"]
            else:
                row["pretrain_s"] = NAN
                row["total_train_s"] = train_s
            row.update(_infer_cols(list(g["recs"].values())))
            out[(stage, variant)][seed] = row

    if "ptbxl" in stages:                              # pretrain PTB-XL: chỉ thời gian train (+ suy luận fold test nếu đã chạy eval_ptbxl.py)
        for hist in glob.glob(os.path.join(exp_root, "ptbxl", "*", "seed*", "train_history.json")):
            run = os.path.dirname(hist)
            variant, seed = os.path.basename(os.path.dirname(run)), int(re.sub(r"\D", "", os.path.basename(run)))
            t = read_train_timing(run) or {}
            row = {c: NAN for c, _ in TIME_COLS}
            row.update(train_s=_num(t.get("total_s")), total_train_s=_num(t.get("total_s")), epochs=_num(t.get("n_epochs")),
                       sec_per_epoch=_num(t.get("sec_per_epoch")))
            try:
                with open(os.path.join(run, "eval_inference_time.json"), encoding="utf-8") as f:
                    te = json.load(f)["test"]
                row.update(infer_s=_num(te["seconds"]), infer_ms_step=_num(te["ms_per_point"]),
                           infer_ms_window=_num(te["ms_per_window"]))
            except (OSError, ValueError, KeyError):
                pass
            out[("ptbxl", variant)][seed] = row
    return out


def print_and_save_timing(exp_root, stages, out_csv):
    timing = collect_timing(exp_root, stages)
    if not timing:
        print("\n(Chưa có train_history.json / kết quả test nào để tổng hợp THỜI GIAN)")
        return
    rows = []
    for (stage, variant), seeds in sorted(timing.items()):
        row = {"stage": stage, "variant": variant, "n_seeds": len(seeds)}
        for c, _ in TIME_COLS:
            v = np.array([sd.get(c, NAN) for sd in seeds.values()], dtype=float)
            row[c + "_mean"] = float(np.nanmean(v)) if not np.all(np.isnan(v)) else NAN
            row[c + "_std"] = float(np.nanstd(v, ddof=1)) if np.sum(~np.isnan(v)) > 1 else NAN
        rows.append(row)

    def cell(r, c):
        m, sd = r[c + "_mean"], r[c + "_std"]
        if m != m:
            return f"{'n/a':>17}"
        return f"{m:>9.2f} ±{sd:>5.2f}" if sd == sd else f"{m:>9.2f} ± n/a"

    print("\n================ THỜI GIAN (giây; mean ± std qua seed; cùng phần cứng) ================")
    print(f"{'stage':<9}{'variant':<12}{'seeds':>6}" + "".join(f"{lab:>17}" for _, lab in TIME_COLS))
    for r in rows:
        print(f"{r['stage']:<9}{r['variant']:<12}{r['n_seeds']:>6}" + "".join(cell(r, c) for c, _ in TIME_COLS))
    print("train_s: per_set = tổng 6 model | deploy = finetune | ptbxl = pretrain. total_train_s = train_s + pretrain_s (deploy). "
          "epochs: per_set = tổng epoch của 6 model. n/a = thiếu train_history.json (run cũ) hoặc chưa đo.")
    with open(out_csv, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader(); w.writerows(rows)
    print(f"Đã ghi {out_csv}")


def _mean_std(vals):
    """mean, std (ddof=1) bỏ qua NaN; trả (nan, nan) nếu không có giá trị hợp lệ; std=nan nếu chỉ 1 giá trị."""
    v = np.asarray(vals, dtype=float)
    v = v[~np.isnan(v)]
    if v.size == 0:
        return NAN, NAN
    return float(v.mean()), float(v.std(ddof=1)) if v.size > 1 else NAN


def print_and_save_per_set(groups, out_csv):
    """Với mỗi (stage, variant): bảng mean ± std QUA CÁC SEED cho TỪNG TẬP A..F (+ dòng MEAN macro qua 6 tập)."""
    label = dict(METRICS)
    csv_rows = []
    for (stage, variant), seeds in sorted(groups.items()):
        full = {sd: recs for sd, recs in seeds.items() if set(recs) == set(SETS)}
        if not full:
            continue
        n = len(full)
        print(f"\n================ {stage} | {variant} | {n} seed - mean ± std THEO TỪNG TẬP ================")
        stats = {}                                   # (tập|MEAN, metric) -> (mean, std)
        for k, _ in METRICS:
            for name in SETS:
                stats[(name, k)] = _mean_std([recs[name].get(k, NAN) for recs in full.values()])
            # MEAN: macro qua 6 tập trong từng seed, rồi mean ± std qua seed (khớp bảng tổng)
            stats[("MEAN", k)] = _mean_std([np.nanmean([recs[nm].get(k, NAN) for nm in SETS]) if
                                            any(_num(recs[nm].get(k)) == _num(recs[nm].get(k)) for nm in SETS) else NAN
                                            for recs in full.values()])
        for title, keys in GROUPS:
            print(f"\n--- {title} ---")
            print(f"{'set':<6}" + "".join(f"{label[k]:>24}" for k in keys))
            for name in SETS + ["MEAN"]:
                cells = ""
                for k in keys:
                    m, sd = stats[(name, k)]
                    cells += (f"{'n/a':>24}" if m != m else
                              f"{m:>14.4f} ±{sd:>6.4f}" if sd == sd else f"{m:>14.4f} ± n/a ")
                print(f"{name:<6}{cells}")
        for name in SETS + ["MEAN"]:
            row = {"stage": stage, "variant": variant, "set": name, "n_seeds": n}
            for k, _ in METRICS:
                row[k + "_mean"], row[k + "_std"] = stats[(name, k)]
            csv_rows.append(row)
    if not csv_rows:
        return
    with open(out_csv, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(csv_rows[0]))
        w.writeheader(); w.writerows(csv_rows)
    print(f"\nĐã ghi {out_csv}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--exp_root", default="checkpoints")
    ap.add_argument("--stages", nargs="+", default=["per_set", "deploy"])
    ap.add_argument("--out", default=None, help="CSV đầu ra (mặc định <exp_root>/summary.csv)")
    args = ap.parse_args()

    groups = collect(args.exp_root, args.stages)
    if not groups:
        raise SystemExit(f"Không thấy *_test_results.json nào dưới {args.exp_root}")
    rows, skipped = [], []
    for (stage, variant), seeds in sorted(groups.items()):
        per_seed = []
        for seed, recs in sorted(seeds.items()):
            if set(recs) != set(SETS):
                skipped.append(f"{stage}/{variant}/seed{seed}: thiếu tập {sorted(set(SETS) - set(recs))}")
                continue
            per_seed.append({k: float(np.nanmean([recs[s].get(k, np.nan) for s in SETS])) for k, _ in METRICS})
        if not per_seed:
            continue
        row = {"stage": stage, "variant": variant, "n_seeds": len(per_seed)}
        for k, _ in METRICS:
            v = np.array([p[k] for p in per_seed])
            row[k + "_mean"] = float(np.nanmean(v))
            row[k + "_std"] = float(np.nanstd(v, ddof=1)) if len(v) > 1 else float("nan")
        rows.append(row)

    print(f"{'stage':<9}{'variant':<12}{'seeds':>6}" + "".join(f"{n:>22}" for _, n in METRICS))
    for r in rows:
        cells = "".join(f"{r[k + '_mean']:>13.4f} ±{r[k + '_std']:>6.4f}" if r["n_seeds"] > 1
                        else f"{r[k + '_mean']:>13.4f} ± n/a " for k, _ in METRICS)
        print(f"{r['stage']:<9}{r['variant']:<12}{r['n_seeds']:>6}" + cells)
    if any(r["n_seeds"] < 3 for r in rows):
        print("\n[CẢNH BÁO] có nhóm < 3 seed: std không đáng tin; không kết luận 'tốt hơn' khi chênh lệch nằm trong ~1 std.")
    if skipped:
        print("\nBỏ qua (chưa đủ 6 tập):\n  " + "\n  ".join(skipped))
    print("\n@ratio(ORACLE) dùng nhãn test để chọn ngưỡng -> chỉ là cận trên; số báo cáo chính là AUC/VUS và @deploy.")

    out = args.out or os.path.join(args.exp_root, "summary.csv")
    with open(out, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader(); w.writerows(rows)
    print(f"Đã ghi {out}")
    print_and_save_per_set(groups, os.path.splitext(out)[0] + "_per_set.csv")
    print_and_save_timing(args.exp_root, list(dict.fromkeys(list(args.stages) + ["ptbxl"])),
                          os.path.splitext(out)[0] + "_timing.csv")


if __name__ == "__main__":
    main()