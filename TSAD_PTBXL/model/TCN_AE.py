"""
[ABLATION] Autoencoder-only: bỏ cả nhánh khuếch tán LẪN phần "variational" của VAE.

Đặt ở file riêng để model/TCN_VAE_Diff.py (model gốc) giữ nguyên từng byte: các variant cũ
(full / vae_only / diff_only / k3 / k3_5) không đổi kiến trúc, thứ tự khởi tạo tham số, loss hay điểm số.

AEModel so với variant `vae_only` (cùng encoder multi-kernel TCN, cùng decoder + proj_head, cùng siêu tham số):
    vae_only : z = mu + sigma * eps (lấy mẫu khi train), có to_logvar, loss = MSE + beta_kl * KL
    ae       : z = mu (tất định),   KHÔNG có to_logvar,  KHÔNG KL,  loss = MSE
    điểm bất thường (cả hai) = e_rec = MSE tái tạo theo từng bước (eval của vae_only vốn đã dùng z = mu)
=> chênh lệch ae vs vae_only đo đúng đóng góp của phần variational (lấy mẫu + KL); chênh lệch vae_only vs full
   đo đóng góp của nhánh khuếch tán. `beta_kl` bị bỏ qua, không có tham số "chết" trong state_dict.
"""
import torch.nn.functional as F

from model.TCN_VAE_Diff import BRANCHES, Model

AE_BRANCH = "ae"
ALL_BRANCHES = tuple(BRANCHES) + (AE_BRANCH,)


class AEModel(Model):
    def __init__(self, *args, branches: str = AE_BRANCH, **kwargs):
        if branches != AE_BRANCH:
            raise ValueError(f"AEModel chỉ dùng cho branches='{AE_BRANCH}', nhận '{branches}'")
        super().__init__(*args, branches="vae", **kwargs)     # dựng encoder + to_mu + decoder + proj_head như nhánh VAE
        del self.to_logvar                                    # autoencoder tất định: không có phương sai
        self.branches = AE_BRANCH                             # use_vae giữ True để forward/anomaly_score đi đường e_rec

    def vae_branch(self, x):                                  # ghi đè: không lấy mẫu, không logvar (cả train lẫn eval)
        mu = self.to_mu(self.encode(x))
        return self.decode(mu), mu, None

    def compute_loss(self, x, x_gen, x_den, mu, logvar):      # ghi đè: chỉ MSE tái tạo
        zero = x.new_zeros(())
        l_rec = F.mse_loss(x_gen, x)
        return l_rec, {"rec": l_rec.detach(), "diff": zero, "kl": zero}


def get_model_class(branches):
    return AEModel if branches == AE_BRANCH else Model


def build_model(**config):
    """Dựng model theo config['branches'] ('both' | 'vae' | 'diff' | 'ae'); thiếu khóa -> 'both' (bundle cũ)."""
    return get_model_class(config.get("branches", "both"))(**config)
