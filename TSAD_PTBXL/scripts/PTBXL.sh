export CUDA_VISIBLE_DEVICES=0
# Bước 1 của Deployment-verse: PRETRAIN trên PTB-XL (chỉ bản ghi NORM; fold 1-8 train, fold 9 val).
# Mỗi variant ablation PHẢI pretrain riêng (kiến trúc khác nhau không dùng chung checkpoint được).
#   VARIANT=full|vae_only|diff_only|k3|k3_5   SEED=42   PTBXL_PATH=<thư mục PTB-XL>
VARIANT=${VARIANT:-full}
SEED=${SEED:-42}
PTBXL_PATH=${PTBXL_PATH:-E:/Capstone/ecg/ptb-xl-a-large-publicly-available-electrocardiography-dataset-1.0.1}

# Ghi checkpoints/ptbxl/$VARIANT/seed$SEED/PTBXL_wsize100_{checkpoint.pth,deploy.pt}, config.json, train_history.json
py main.py --mode train --dataset PTBXL --data_path $PTBXL_PATH --sampling_rate 100 \
  --variant $VARIANT --seed $SEED --win_size 100 --train_step 50 \
  --in_channels 32 64 128 --out_channels 128 64 32 \
  --z_dim 32 --dropout 0.1 --causal true --diff_steps 100 --beta_kl 0.01 --detach_gen false \
  --lr 5e-4 --batch_size 256 --num_epochs 50 --patience 5 --grad_clip 1.0

# Đánh giá cấp bản ghi trên fold 10 (ngưỡng p97.5 trên fold 9)
py eval_ptbxl.py --bundle checkpoints/ptbxl/$VARIANT/seed$SEED/PTBXL_wsize100_deploy.pt --data_path $PTBXL_PATH --sampling_rate 100
