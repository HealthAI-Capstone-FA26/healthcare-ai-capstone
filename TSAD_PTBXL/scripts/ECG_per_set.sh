export CUDA_VISIBLE_DEVICES=0

# ====================== CHIẾN LƯỢC: train/test RIÊNG TỪNG TẬP ======================
# Mỗi tập ECG_X: train trên dataset/ECG_X/ECG_train.npy, test trên dataset/ECG_X/ECG_test.npy (+ ECG_test_label.npy).
# Mỗi tập có model/checkpoint/bundle riêng tại checkpoints/per_set/ECG_X. (Khác scripts/ECG.sh: ở đó 6 tập được GỘP để train 1 model.)
# Kiến trúc + siêu tham số giống ECG.sh bước 2; xem run_per_set.py để đổi.

# Train + test cả 6 tập, cuối cùng in bảng tổng hợp và ghi checkpoints/per_set/per_set_summary.csv
py run_per_set.py --data_path dataset

# ---- Các biến thể ----
# Chỉ một số tập:
# py run_per_set.py --data_path dataset --sets A C
# Chỉ test lại (đã có checkpoint):
# py run_per_set.py --data_path dataset --stage test
# Khởi tạo từ pretrain PTB-XL (chạy scripts/PTBXL.sh trước):
# py run_per_set.py --data_path dataset --pretrained checkpoints/ptbxl/PTBXL_wsize100_checkpoint.pth
# Đổi siêu tham số (được chuyển thẳng cho main.py):
# py run_per_set.py --data_path dataset --num_epochs 30 --lr 5e-4

# ---- Tương đương chạy tay cho MỘT tập (ví dụ ECG_A) ----
# py main.py --mode train --dataset ECG --data_path dataset --sets A --model_save_path checkpoints/per_set/ECG_A --win_size 100 \
#   --in_channels 32 64 128 --out_channels 128 64 32 --kernel_size 3 5 7 \
#   --z_dim 32 --dropout 0.1 --causal true --diff_steps 100 --beta_kl 0.01 --detach_gen false \
#   --lr 1e-4 --batch_size 256 --num_epochs 50 --patience 5 --grad_clip 1.0 --seed 42 \
#   --val_ratio 0.3 --holdout_val true --threshold_percentile 97.5
# py main.py --mode test --dataset ECG --data_path dataset --sets A --model_save_path checkpoints/per_set/ECG_A --win_size 100 \
#   --in_channels 32 64 128 --out_channels 128 64 32 --kernel_size 3 5 7 \
#   --z_dim 32 --dropout 0.1 --causal true --diff_steps 100 --beta_kl 0.01 --detach_gen false \
#   --val_ratio 0.3 --holdout_val true
