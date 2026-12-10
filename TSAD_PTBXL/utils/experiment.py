"""
Bố cục lưu checkpoint + biến thể ablation (không phụ thuộc torch, kiểm thử được riêng).

    <exp_root>/<stage>/<variant>/seed<seed>[/ECG_X]/
        ECG_wsize100_checkpoint.pth      trọng số tốt nhất (theo validation)
        ECG_wsize100_deploy.pt           bundle: model + model_config + scaler + ngưỡng + data_info
        ECG_wsize100_test_results.json   kết quả test (ghi bởi main.py --mode test)
        config.json                      TOÀN BỘ tham số + fingerprint dữ liệu của lần train
        train_history.json               train/val loss từng epoch, epoch tốt nhất

    stage  : ptbxl    = pretrain trên PTB-XL
             per_set  = train + test riêng từng tập ECG (Research-verse), thư mục con ECG_A..ECG_F
             deploy   = finetune ECG_A..F nối nhau từ checkpoint ptbxl CÙNG variant + seed (Deployment-verse)
             custom   = mọi tổ hợp khác (vd. nối nhiều tập nhưng không pretrain)
    variant: full | vae_only | diff_only | k3 | k3_5 | ae  (hoặc tên tự sinh <branches>_k<kernel>)

Mỗi (stage, variant, seed) có thư mục riêng nên các lần chạy ablation KHÔNG BAO GIỜ ghi đè lên nhau, và
`--pretrained_model auto` tự chọn đúng checkpoint pretrain của chính variant/seed đó.
"""
import hashlib
import os
import random
import numpy as np
import torch

def set_seed(seed=44):
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    torch.cuda.manual_seed(seed)
    torch.cuda.manual_seed_all(seed)

ECG_ALL = ("A", "B", "C", "D", "E", "F")
DEFAULT_KERNELS = (3, 5, 7)

PRESETS = {
    "full":      dict(branches="both", kernel_size=[3, 5, 7]),
    "vae_only":  dict(branches="vae",  kernel_size=[3, 5, 7]),
    "diff_only": dict(branches="diff", kernel_size=[3, 5, 7]),
    "k3":        dict(branches="both", kernel_size=[3]),
    "k3_5":      dict(branches="both", kernel_size=[3, 5]),
    "ae":        dict(branches="ae",   kernel_size=[3, 5, 7]),   # autoencoder-only (model/TCN_AE.py)
}


def auto_variant_name(branches, kernel_size):
    """Trùng preset -> tên preset; ngược lại <branches>_k<k1-k2-...> (duy nhất theo kiến trúc)."""
    kernels = [int(k) for k in kernel_size]
    for name, p in PRESETS.items():
        if p["branches"] == branches and p["kernel_size"] == kernels:
            return name
    return f"{branches}_k{'-'.join(map(str, kernels))}"


def resolve_variant(variant, branches, kernel_size):
    """
    Trả về (tên variant, branches, kernel_size). `branches`/`kernel_size` là None nếu người dùng không đặt.
    --variant là preset; nếu đồng thời đặt --branches/--kernel_size mà mâu thuẫn -> lỗi (không âm thầm chọn một).
    """
    if variant in PRESETS:
        p = PRESETS[variant]
        if branches is not None and branches != p["branches"]:
            raise ValueError(f"--variant {variant} có branches={p['branches']} nhưng --branches={branches}")
        if kernel_size is not None and [int(k) for k in kernel_size] != p["kernel_size"]:
            raise ValueError(f"--variant {variant} có kernel_size={p['kernel_size']} nhưng --kernel_size={list(kernel_size)}")
        return variant, p["branches"], list(p["kernel_size"])
    if variant is not None:
        raise ValueError(f"variant '{variant}' không hợp lệ, chọn trong {sorted(PRESETS)}")
    branches = branches or "both"
    kernels = [int(k) for k in (kernel_size if kernel_size is not None else DEFAULT_KERNELS)]
    return auto_variant_name(branches, kernels), branches, kernels


def stage_and_scope(dataset, sets, pretrained):
    """-> (stage, scope). scope là thư mục con (ECG_A cho per_set) hoặc None."""
    if dataset == "PTBXL":
        return "ptbxl", None
    names = [str(s).upper().replace("ECG_", "") for s in sets] if sets else list(ECG_ALL)
    if len(names) == 1 and not pretrained:
        return "per_set", f"ECG_{names[0]}"
    if sorted(names) == list(ECG_ALL) and pretrained:
        return "deploy", None
    return "custom", "ECG_" + "".join(names) + ("_pt" if pretrained else "")


def run_dir(exp_root, stage, variant, seed, scope=None):
    parts = [exp_root, stage, variant, f"seed{int(seed)}"] + ([scope] if scope else [])
    return os.path.join(*parts)


def checkpoint_name(dataset, win_size):
    return f"{dataset}_wsize{win_size}_checkpoint.pth"


def resolve_run(config):
    """
    Điền vào `config` (argparse.Namespace): variant, branches, kernel_size, stage, model_save_path, pretrained_model.
    --model_save_path đặt tay vẫn được tôn trọng (tương thích cũ); khi đó stage chỉ để ghi nhãn.
    """
    config.variant, config.branches, config.kernel_size = resolve_variant(
        getattr(config, "variant", None), getattr(config, "branches", None), getattr(config, "kernel_size", None))
    pre = getattr(config, "pretrained_model", None)
    stage, scope = stage_and_scope(config.dataset, getattr(config, "sets", None), pre)
    if pre == "auto":
        if config.dataset != "ECG":
            config.pretrained_model = None
        else:
            pre_dir = run_dir(config.exp_root, "ptbxl", config.variant, config.seed)
            config.pretrained_model = os.path.join(pre_dir, checkpoint_name("PTBXL", config.win_size))
            if config.mode == "train" and not os.path.isfile(config.pretrained_model):
                raise FileNotFoundError(
                    f"--pretrained_model auto cần checkpoint pretrain của CHÍNH variant/seed này: "
                    f"{config.pretrained_model}. Hãy pretrain PTB-XL với cùng --variant {config.variant} "
                    f"--seed {config.seed} trước.")
    config.stage = stage
    if getattr(config, "model_save_path", None) is None:
        config.model_save_path = run_dir(config.exp_root, stage, config.variant, config.seed, scope)
    return config


def file_sha256(path, chunk=1 << 20):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(chunk), b""):
            h.update(block)
    return h.hexdigest()


def data_fingerprint(data_path, sets, with_test=False):
    """sha256 các file ECG thực sự dùng -> config.json chứng minh lần train/test dùng đúng phiên bản dữ liệu nào."""
    out = {}
    for s in (sets or ECG_ALL):
        name = str(s).upper().replace("ECG_", "")
        files = ["ECG_train.npy"] + (["ECG_test.npy", "ECG_test_label.npy"] if with_test else [])
        for fn in files:
            p = os.path.join(data_path, f"ECG_{name}", fn)
            if os.path.isfile(p):
                out[f"ECG_{name}/{fn}"] = file_sha256(p)
    return out
