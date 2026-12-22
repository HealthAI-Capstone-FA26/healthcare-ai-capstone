export CUDA_VISIBLE_DEVICES=0

# ====================== ABLATION ======================
# 5 biến thể x SEEDS, mỗi (variant, seed) có thư mục riêng nên KHÔNG ghi đè nhau:
#   full       : VAE + diffusion, kernel {3,5,7}
#   vae_only   : chỉ nhánh VAE        (score = e_rec,  loss = rec + beta*KL)
#   diff_only  : chỉ nhánh diffusion  (score = e_diff, loss = diff)
#   k3         : full, kernel {3}
#   k3_5       : full, kernel {3,5}
# Mọi biến thể dùng CÙNG siêu tham số, CÙNG dữ liệu/validation, CÙNG percentile 97.5 (không tinh chỉnh riêng từng biến thể).
VARIANTS=${VARIANTS:-"full vae_only diff_only k3 k3_5"}
SEEDS=${SEEDS:-"42 43 44"}
PTBXL_PATH=${PTBXL_PATH:-E:/Capstone/ecg/ptb-xl-a-large-publicly-available-electrocardiography-dataset-1.0.1}

# MODE=all  : train + test (mặc định, như cũ)
# MODE=test : CHỈ test lại từ checkpoint đã có (không train lại; cần checkpoints/{ptbxl,deploy,per_set}/<variant>/seed<seed>/ đủ)
MODE=${MODE:-all}
# Số lượt đo thời gian suy luận mỗi tập (lấy trung vị; điểm số không đổi). Báo cáo chính thức nên >= 3
TIMING_REPEATS=${TIMING_REPEATS:-5}
# RUN_PTBXL_EVAL=1 : chạy thêm eval_ptbxl.py để có thời gian suy luận trên fold 10 PTB-XL (ms/bản ghi)
RUN_PTBXL_EVAL=${RUN_PTBXL_EVAL:-0}
if [ "$MODE" = "test" ]; then STAGE=test; else STAGE=both; fi

ARCH="--win_size 100 --in_channels 32 64 128 --out_channels 128 64 32 --z_dim 32 --dropout 0.1 --causal true --diff_steps 100 --beta_kl 0.01 --detach_gen false"
OPT="--lr 5e-4 --batch_size 256 --num_epochs 50 --patience 5 --grad_clip 1.0"
VAL="--val_ratio 0.3 --holdout_val true"

for V in $VARIANTS; do
  # for S in $SEEDS; do
  #   echo "################ $V | seed $S | MODE=$MODE ################"
  #   # (a) Deployment-verse: PTB-XL pretrain -> finetune 6 tập nối -> test từng tập
  #   if [ "$MODE" != "test" ]; then
  #     py main.py --mode train --dataset PTBXL --data_path $PTBXL_PATH --sampling_rate 100 --train_step 50 \
  #        --variant $V --seed $S $ARCH $OPT
  #     py main.py --mode train --dataset ECG --data_path dataset --variant $V --seed $S --pretrained_model auto \
  #        $ARCH $OPT $VAL --threshold_percentile 97.5
  #   fi
  #   py main.py --mode test  --dataset ECG --data_path dataset --variant $V --seed $S --pretrained_model auto \
  #      $ARCH $VAL --timing_repeats $TIMING_REPEATS
  #   if [ "$RUN_PTBXL_EVAL" = "1" ]; then
  #     py eval_ptbxl.py --bundle checkpoints/ptbxl/$V/seed$S/PTBXL_wsize100_deploy.pt --data_path $PTBXL_PATH \
  #        --sampling_rate 100 --timing_repeats $TIMING_REPEATS
  #   fi
  # done
  # (b) Research-verse: train/test riêng từng tập (@ratio oracle + @deploy p97.5); STAGE=test -> chỉ test lại
  py run_per_set.py --data_path dataset --variant $V --seeds $SEEDS --stage $STAGE --timing_repeats $TIMING_REPEATS
done

# Bảng mean ± std theo variant (per_set + deploy) + bảng THỜI GIAN train/suy luận (checkpoints/summary_timing.csv)
py summarize_results.py --exp_root checkpoints
