export CUDA_VISIBLE_DEVICES=0

# ====================== BENCHMARK (PSM, MSL, SMAP, SMD, SWaT, 2DGesture) - CHỈ variant k3_5 ======================
# Mỗi dataset: train từ đầu (đuôi VAL_RATIO của train làm validation, scaler StandardScaler chỉ fit trên phần train)
# rồi test (ngưỡng deploy = percentile của điểm trên validation, không dùng nhãn).
#
# Cách dùng (đặt file này vào scripts/):
#   bash scripts/benchmarks_k3_5.sh                        # chạy cả 6 dataset
#   DATASETS="MSL SMAP" bash scripts/benchmarks_k3_5.sh    # chỉ một số dataset
#   STAGE=test bash scripts/benchmarks_k3_5.sh             # chỉ test lại (đã có checkpoint/bundle)
#   SEEDS="42" bash scripts/benchmarks_k3_5.sh             # chỉ một seed (mặc định chạy 3 seed: 42 43 44)
#
# data_path của MỖI dataset phải trỏ THẲNG vào thư mục chứa file của nó (như data_loader gốc), mặc định:
#   $DATA_ROOT/PSM/{train,test,test_label}.csv   $DATA_ROOT/SWaT/{swat_train2,swat2}.csv
#   $DATA_ROOT/MSL/MSL_{train,test,test_label}.npy ... (SMAP, SMD, 2DGesture tương tự)
# Đổi riêng từng tập bằng biến PATH_<TÊN>, ví dụ: PATH_MSL=E:/data/MSL bash scripts/benchmarks_k3_5.sh
#
# Lưu: checkpoints/benchmark/k3_5/seed<SEED>/<DATASET>/  (model_save_path đặt riêng cho từng dataset để không đè nhau)

PY=${PY:-py}
VARIANT=k3_5
SEEDS=${SEEDS:-"42 43 44"}
STAGE=${STAGE:-both}                 # train | test | both
DATA_ROOT=${DATA_ROOT:-dataset}
EXP_ROOT=${EXP_ROOT:-checkpoints/benchmark}
DATASETS=${DATASETS:-"PSM MSL SMAP SMD SWaT 2DGesture"}
WIN=${WIN:-100}
VAL_RATIO=${VAL_RATIO:-0.2}

# Bước giữa các window khi train/val (step=1 trên SMD/SWaT cho hàng trăm nghìn window -> rất lâu). Sửa nếu muốn.
step_of() {
  case "$1" in
    SMD|SWaT) echo "${TRAIN_STEP:-10}" ;;
    *)        echo "${TRAIN_STEP:-1}" ;;
  esac
}

path_of() {
  local v="PATH_$1"
  echo "${!v:-$DATA_ROOT/$1}"
}

# Tham số model/huấn luyện giống scripts/ECG.sh
COMMON="--win_size $WIN --variant $VARIANT \
  --in_channels 32 64 128 --out_channels 128 64 32 \
  --z_dim 32 --dropout 0.1 --causal true --diff_steps 100 --beta_kl 0.01 --detach_gen false \
  --val_ratio $VAL_RATIO --holdout_val true"
TRAIN_ARGS="--lr 5e-4 --batch_size 256 --num_epochs 10 --patience 5 --grad_clip 1.0 --threshold_percentile 97.5"

FAILED=""
for SEED in $SEEDS; do
for DS in $DATASETS; do
  DP=$(path_of "$DS")
  OUT="$EXP_ROOT/$VARIANT/seed$SEED/$DS"
  STEP=$(step_of "$DS")
  echo ""
  echo "==================== $DS | $VARIANT | seed $SEED | step $STEP | $DP ===================="

  if [ "$STAGE" = "train" ] || [ "$STAGE" = "both" ]; then
    $PY main.py --mode train --dataset $DS --data_path "$DP" --model_save_path "$OUT" --seed $SEED \
      --train_step $STEP $COMMON $TRAIN_ARGS || { FAILED="$FAILED $DS/seed$SEED(train)"; continue; }
  fi

  if [ "$STAGE" = "test" ] || [ "$STAGE" = "both" ]; then
    # --val_ratio/--holdout_val/--train_step PHẢI giống lúc train (đã dùng chung $COMMON và $STEP)
    $PY main.py --mode test --dataset $DS --data_path "$DP" --model_save_path "$OUT" --seed $SEED \
      --train_step $STEP $COMMON || { FAILED="$FAILED $DS/seed$SEED(test)"; continue; }
  fi
done
done

echo ""
if [ -n "$FAILED" ]; then
  echo "Thất bại:$FAILED"
  exit 1
fi
echo "Xong (seeds: $SEEDS). Kết quả: $EXP_ROOT/$VARIANT/seed<SEED>/<DATASET>/<DATASET>_wsize${WIN}_test_results.json"