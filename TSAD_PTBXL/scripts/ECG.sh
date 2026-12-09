export CUDA_VISIBLE_DEVICES=0

# ====================== DEPLOYMENT-VERSE ======================
# PTB-XL pretrain -> FINETUNE ECG_A..F NỐI NHAU -> TEST TỪNG TẬP ĐỘC LẬP.
# Ngưỡng = percentile 97.5 của điểm trên VALIDATION của dữ liệu finetune (đuôi 30% mỗi tập, không dùng trong train, không dùng nhãn).
#   VARIANT=full|vae_only|diff_only|k3|k3_5   SEED=42
VARIANT=${VARIANT:-full}
SEED=${SEED:-42}

# ---- Bước 1: pretrain PTB-XL cùng variant/seed (xem scripts/PTBXL.sh) ----
#   VARIANT=$VARIANT SEED=$SEED bash scripts/PTBXL.sh

# ---- Bước 2: finetune. --pretrained_model auto = checkpoints/ptbxl/$VARIANT/seed$SEED/PTBXL_wsize100_checkpoint.pth ----
# PTB-XL 12 kênh -> ECG 2 kênh: các module phụ thuộc số kênh được khởi tạo lại, phần còn lại chuyển giao; khác kiến trúc -> báo lỗi.
# Ghi checkpoints/deploy/$VARIANT/seed$SEED/ECG_wsize100_{checkpoint.pth,deploy.pt}
py main.py --mode train --dataset ECG --data_path dataset --win_size 100 \
  --variant $VARIANT --seed $SEED --pretrained_model auto \
  --in_channels 32 64 128 --out_channels 128 64 32 \
  --z_dim 32 --dropout 0.1 --causal true --diff_steps 100 --beta_kl 0.01 --detach_gen false \
  --lr 5e-4 --batch_size 256 --num_epochs 50 --patience 5 --grad_clip 1.0 \
  --val_ratio 0.3 --holdout_val true --threshold_percentile 97.5

# ---- Bước 3: test từng tập độc lập (bảng PER-SET RESULTS; cột @deploy là kết quả Deployment-verse) ----
# Cấu hình model lấy từ bundle (CLI lệch bundle sẽ được cảnh báo). --val_ratio/--holdout_val PHẢI giống bước 2.
py main.py --mode test --dataset ECG --data_path dataset --win_size 100 \
  --variant $VARIANT --seed $SEED --pretrained_model auto \
  --in_channels 32 64 128 --out_channels 128 64 32 \
  --z_dim 32 --dropout 0.1 --causal true --diff_steps 100 --beta_kl 0.01 --detach_gen false \
  --val_ratio 0.3 --holdout_val true

# Suy luận production: py predict.py --bundle checkpoints/deploy/$VARIANT/seed$SEED/ECG_wsize100_deploy.pt --data_path dataset
# Phân tích độ nhạy theo percentile (báo cáo TẤT CẢ mức, không chọn theo test):
#   py compare_percentiles.py --bundle checkpoints/deploy/$VARIANT/seed$SEED/ECG_wsize100_deploy.pt --data_path dataset
