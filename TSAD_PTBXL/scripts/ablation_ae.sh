#!/bin/bash
# Ablation autoencoder-only: CHỈ biến thể `ae`, cùng siêu tham số/dữ liệu/seed với ablation.sh (không đổi file đó).
# Thư mục riêng checkpoints/{ptbxl,deploy,per_set}/ae/seed<seed>/ -> không ghi đè biến thể nào khác.
#   bash scripts/ablation_ae.sh                 # train + test
#   MODE=test bash scripts/ablation_ae.sh       # chỉ test lại từ checkpoint có sẵn
# Mọi biến môi trường của ablation.sh (SEEDS, PTBXL_PATH, MODE, TIMING_REPEATS, RUN_PTBXL_EVAL) dùng được ở đây.
cd "$(dirname "$0")/.." || exit 1
VARIANTS=ae exec bash scripts/ablation.sh
