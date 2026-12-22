export CUDA_VISIBLE_DEVICES=0

# ====================== RESEARCH-VERSE: train/test RIÊNG TỪNG TẬP ======================
# Mỗi tập ECG_X: train từ đầu trên ECG_X/ECG_train.npy (đuôi 30% làm validation), test trên ECG_X/ECG_test.npy.
# MỘT lần chạy cho ra cả hai báo cáo (cùng model, khác cách đặt ngưỡng):
#   (1) Research-verse            : cột @ratio  = ngưỡng chọn bằng NHÃN TEST (oracle, cận trên) + AUC/VUS
#   (2) Research-verse + p97.5 val: cột @deploy = ngưỡng p97.5 điểm validation, không dùng nhãn
# Lưu: checkpoints/per_set/<variant>/seed<seed>/ECG_X/  và per_set_summary.csv

# Một variant, một seed:
py run_per_set.py --data_path dataset --variant full --seeds 42

# Nhiều seed (khuyến nghị >= 3 để có mean ± std):
# py run_per_set.py --data_path dataset --variant full --seeds 42 43 44
# Chỉ một số tập / chỉ test lại / đổi siêu tham số:
# py run_per_set.py --data_path dataset --sets A C
# py run_per_set.py --data_path dataset --stage test
# py run_per_set.py --data_path dataset --num_epochs 30 --lr 1e-4

# ---- Tương đương chạy tay cho MỘT tập (ví dụ ECG_A) ----
# py main.py --mode train --dataset ECG --data_path dataset --sets A --variant full --seed 42 --win_size 100 \
#   --in_channels 32 64 128 --out_channels 128 64 32 \
#   --z_dim 32 --dropout 0.1 --causal true --diff_steps 100 --beta_kl 0.01 --detach_gen false \
#   --lr 5e-4 --batch_size 256 --num_epochs 50 --patience 5 --grad_clip 1.0 \
#   --val_ratio 0.3 --holdout_val true --threshold_percentile 97.5
# py main.py --mode test --dataset ECG --data_path dataset --sets A --variant full --seed 42 --win_size 100 \
#   --in_channels 32 64 128 --out_channels 128 64 32 --z_dim 32 --diff_steps 100 --val_ratio 0.3 --holdout_val true
