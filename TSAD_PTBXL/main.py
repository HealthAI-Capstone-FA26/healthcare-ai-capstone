import os
import argparse
import random
from torch.backends import cudnn
from utils.utils import *

from solver import Solver
from data_factory.data_loader import ECG_SETS
from model.TCN_AE import ALL_BRANCHES as BRANCHES      # (both, vae, diff) + ae
from utils.experiment import PRESETS, resolve_run
from run_per_set import set_seed


def str2bool(v):
    if isinstance(v, bool):
        return v
    return v.lower() in ('true', '1', 'yes', 'y')


def parse_sets(v):
    """'A' / 'a' / 'ECG_A' -> 'A'"""
    name = v.upper().replace('ECG_', '')
    if name not in ECG_SETS:
        raise argparse.ArgumentTypeError(f"tập '{v}' không hợp lệ, chọn trong {ECG_SETS}")
    return name


def main(config):
    cudnn.benchmark = False
    cudnn.deterministic = False
    if not os.path.exists(config.model_save_path):
        mkdir(config.model_save_path)

    solver = Solver(vars(config))

    if config.mode == 'train':
        solver.train()
    elif config.mode == 'test':
        solver.test()

    return solver


if __name__ == '__main__':
    parser = argparse.ArgumentParser()

    parser.add_argument('--device', type=str, default="cuda")
    # ---------------- Training ----------------
    parser.add_argument('--seed', type=int, default=42)
    parser.add_argument('--lr', type=float, default=1e-4)
    parser.add_argument('--num_epochs', type=int, default=10)
    parser.add_argument('--batch_size', type=int, default=256)
    parser.add_argument('--patience', type=int, default=5,
                        help='Early stopping: số epoch không cải thiện validation loss')
    parser.add_argument('--grad_clip', type=float, default=0.0,
                        help='Gradient clipping theo norm (0 = tắt)')
    parser.add_argument('--pretrained_model', type=str, default=None,
                        help="đường dẫn checkpoint pretrain, hoặc 'auto' = checkpoint PTB-XL của CHÍNH --variant/--seed này "
                             "(<exp_root>/ptbxl/<variant>/seed<seed>/...)")
    parser.add_argument(
        "--scheduler",
        type=str,
        default=None,
        choices=["cosine_restart", "cosine", "step"],
        help="Strategy for learning rate scheduler (cosine_restart, cosine, step, or None)",
    )

    # ---------------- Data ----------------
    parser.add_argument('--dataset', type=str, default='ECG',
                        choices=['ECG', 'PTBXL', 'PSM', 'MSL', 'SMAP', 'SMD', 'SWaT', '2DGesture'],
                        help='ECG: 6 tập ECG_A..F; PTBXL: train thẳng trên PTB-XL (12 kênh, chỉ bản ghi NORM); '
                             'PSM/MSL/SMAP/SMD/SWaT/2DGesture: benchmark (xem data_factory/data_loader.py)')
    parser.add_argument('--data_path', type=str, default='./dataset')
    parser.add_argument('--win_size', type=int, default=100,
                        help='Độ dài sample/window')
    parser.add_argument('--input_c', type=int, default=None,
                        help='Số kênh; mặc định tự lấy từ dữ liệu (nếu đặt mà sai sẽ báo lỗi)')
    parser.add_argument('--output_c', type=int, default=None)
    parser.add_argument('--sets', type=parse_sets, nargs='+', default=None,
                        help="Chỉ dùng các tập ECG này (vd. --sets A). Mặc định: gộp cả A..F. "
                             "Train/test từng tập riêng: chạy mỗi lần một tập, xem run_per_set.py")
    parser.add_argument('--val_ratio', type=float, default=0.2,
                        help='Tỉ lệ đuôi của MỖI tập ECG dùng làm validation')
    parser.add_argument('--holdout_val', type=str2bool, default=True,
                        help='true: validation tách khỏi train, scaler chỉ fit trên phần train; '
                             'false: hành vi cũ (val nằm trong train)')
    parser.add_argument('--threshold_percentile', type=float, default=97.5,
                        help='Ngưỡng deploy = percentile này của điểm trên validation (không dùng label)')

    parser.add_argument('--sampling_rate', type=int, default=100, choices=[100, 500],
                        help='PTBXL: dùng records100 hay records500')
    parser.add_argument('--train_step', type=int, default=None,
                        help='Bước giữa các window (ECG mặc định 1; PTBXL mặc định win_size//2)')

    # ---------------- Đo thời gian suy luận (mode test) ----------------
    parser.add_argument('--timing_repeats', type=int, default=1,
                        help='số lượt đo thời gian suy luận mỗi tập để lấy trung vị (điểm số luôn lấy từ lượt đầu, không đổi). '
                             'Báo cáo chính thức nên dùng >= 3')
    parser.add_argument('--timing_warmup', type=str2bool, default=True,
                        help='warm-up vài window trước khi đo (loại thời gian khởi tạo CUDA/cudnn khỏi tập đầu tiên)')

    # ---------------- Mode / IO ----------------
    parser.add_argument('--mode', type=str, default='train', choices=['train', 'test'])
    parser.add_argument('--exp_root', type=str, default='checkpoints',
                        help='thư mục gốc; chạy lưu vào <exp_root>/<stage>/<variant>/seed<seed>[/ECG_X] (xem utils/experiment.py)')
    parser.add_argument('--model_save_path', type=str, default=None,
                        help='GHI ĐÈ thư mục lưu tự động (không khuyến nghị: dễ đè lên nhau khi chạy ablation)')

    # ---------------- TCN Encoder / Decoder ----------------
    parser.add_argument('--in_channels', type=int, nargs='+', default=[32, 64, 128],
                        help='Channels của từng TCN block trong encoder')
    parser.add_argument('--out_channels', type=int, nargs='+', default=[128, 64, 32],
                        help='Channels của từng TCN block trong decoder (dùng chung VAE + diffusion)')
    parser.add_argument('--kernel_size', type=int, nargs='+', default=None,
                        help='Các kernel của encoder (Inception-style); mặc định 3 5 7')
    # ---------------- Ablation ----------------
    parser.add_argument('--variant', type=str, default=None, choices=sorted(PRESETS),
                        help='preset ablation: full | vae_only | diff_only | k3 | k3_5 | ae (đặt branches + kernel_size)')
    parser.add_argument('--branches', type=str, default=None, choices=list(BRANCHES),
                        help='both (mặc định) | vae (chỉ nhánh VAE) | diff (chỉ nhánh diffusion) | ae (autoencoder tất định, không KL); tự suy ra khi dùng --variant')
    parser.add_argument('--dropout', type=float, default=0.1)
    parser.add_argument('--causal', type=str2bool, default=True)

    # # ---------------- SOCA ---------------
    # parser.add_argument('--cond_dim', type=int, default=64)
    # parser.add_argument('--cond_drop', type=float, default=0.3)

    # ---------------- VAE ----------------
    parser.add_argument('--z_dim', type=int, default=32)
    parser.add_argument('--beta_kl', type=float, default=5e-2)

    # ---------------- Diffusion ----------------
    parser.add_argument('--diff_steps', type=int, default=100)

    # ---------------- Loss weights ----------------
    # parser.add_argument('--lambda_cons', type=float, default=1.0,
    #                     help='Consistency: MSE(denoised, generated)')
    parser.add_argument('--detach_gen', type=str2bool, default=False,
                        help='Stop-gradient nhánh VAE trong loss consistency')

    config = resolve_run(parser.parse_args())
    set_seed(config.seed)

    args = vars(config)
    print('------------ Options -------------')
    for k, v in sorted(args.items()):
        print('%s: %s' % (str(k), str(v)))
    print('-------------- End ----------------')

    main(config)