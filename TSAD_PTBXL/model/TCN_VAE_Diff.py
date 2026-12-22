import math
import torch
import torch.nn as nn
import torch.nn.functional as F

from model.modules.TCN_Block import TCNBlock
    
BRANCHES = ("both", "vae", "diff")      # both = full model; vae = chỉ nhánh VAE; diff = chỉ nhánh diffusion


class Model(nn.Module):
    def __init__(
        self,
        input_dim: int,
        in_channels: list,
        out_channels: list,
        dataset: str = None,          # chỉ để tương thích version_capstone; model không dùng. Bundle deploy không lưu khóa này
        kernel_size: list = (3, 5, 7),
        z_dim: int = 32,
        dropout: float = 0.1,
        causal: bool = True,
        diff_steps: int = 100,
        beta_kl: float = 1e-2,
        detach_gen: bool = False,    # không còn tác dụng (loss consistency đã bỏ); giữ để tương thích bundle/CLI
        seq_len: int = 100,          # không dùng; giữ để tương thích bundle/CLI
        branches: str = "both",      # [ABLATION] "both" | "vae" | "diff"
    ):
        super().__init__()
        if branches not in BRANCHES:
            raise ValueError(f"branches phải thuộc {BRANCHES}, nhận '{branches}'")
        kernel_size = [int(k) for k in kernel_size]
        self.branches = branches
        self.use_vae = branches in ("both", "vae")
        self.use_diff = branches in ("both", "diff")
        self.latent_dim = len(kernel_size) * in_channels[-1]
        self.z_dim, self.diff_steps = z_dim, diff_steps
        self.beta_kl = beta_kl
        self.detach_gen = detach_gen

        # Chỉ dựng module của nhánh đang dùng: params/MACs/state_dict phản ánh đúng biến thể ablation
        # (không để lại trọng số "chết" chưa từng được train mà vẫn bị tính vào kích thước model).
        if self.use_vae:
            # 1. Multi-kernel TCN encoder
            self.encoder = nn.ModuleList([
                TCNBlock(input_dim=input_dim, channels=in_channels, kernel_size=k,
                         dropout=dropout, causal=causal, dilation=True)
                for k in kernel_size
            ])
            # 2. VAE bottleneck
            self.to_mu = nn.Conv1d(self.latent_dim, z_dim, 1)
            self.to_logvar = nn.Conv1d(self.latent_dim, z_dim, 1)

        # 3. Decoder + head: DÙNG CHUNG cho VAE và Diffusion
        self.decoder = TCNBlock(input_dim=z_dim, channels=out_channels, kernel_size=3,
                                dropout=dropout, causal=causal, dilation=True)
        self.proj_head = nn.Linear(out_channels[-1], input_dim)

        if self.use_diff:
            # 4. Diffusion: chỉ thêm adapter đưa x_t về không gian z_dim của decoder
            self.noisy_proj = nn.Conv1d(input_dim, z_dim, 1)
            self.t_embed = nn.Sequential(nn.Linear(z_dim, z_dim), nn.SiLU(), nn.Linear(z_dim, z_dim))
            betas = torch.linspace(1e-4, 2e-2, diff_steps)
            self.register_buffer("alpha_bar", torch.cumprod(1.0 - betas, dim=0))

    def encode(self, x):                                    # (B, D, L) -> (B, latent_dim, L)
        return torch.cat([enc(x) for enc in self.encoder], dim=1)

    def decode(self, z):                                    # z: (B, z_dim, L) -> (B, D, L)
            h = self.decoder(z)
            return self.proj_head(h.permute(0, 2, 1)).permute(0, 2, 1)

    def vae_branch(self, x):
        lat = self.encode(x)
        mu = self.to_mu(lat)
        if not self.training:
            return self.decode(mu), mu, None
        logvar = self.to_logvar(lat).clamp(-10, 10)
        z = mu + torch.randn_like(mu) * (0.5 * logvar).exp()
        return self.decode(z), mu, logvar

    # ---------- [ABLATION] Diffusion branch ----------
    def sinusoidal_t(self, t):                              # (B,) -> (B, z_dim)
        half = self.z_dim // 2
        freqs = torch.exp(-math.log(10000) * torch.arange(half, device=t.device) / half)
        args = t.float()[:, None] * freqs[None]
        emb = torch.cat([args.sin(), args.cos()], dim=-1)
        return F.pad(emb, (0, self.z_dim - emb.size(-1)))

    def q_sample(self, x0, t):
        ab = self.alpha_bar[t].view(-1, 1, 1)
        return ab.sqrt() * x0 + (1 - ab).sqrt() * torch.randn_like(x0)

    def diffusion_branch(self, x, t=None):                  # trả về x0_hat (B, D, L)
        if t is None:
            t = torch.randint(0, self.diff_steps, (x.size(0),), device=x.device)
        x_t = self.q_sample(x, t)
        z_t = self.noisy_proj(x_t) + self.t_embed(self.sinusoidal_t(t)).unsqueeze(-1)
        return self.decode(z_t)                             # dùng chung decoder + proj_head

    # ---------- Forward ----------
    def forward(self, x: torch.Tensor):
        """
        train: dict(loss, loss_parts, generated, denoised, mu, logvar); khóa của nhánh tắt = None.
        eval : tái tạo (B, L, D) của nhánh VAE; nếu chỉ có nhánh diffusion thì là x0_hat ở t_eval mặc định.
               (điểm bất thường dùng anomaly_score, KHÔNG dùng forward.)
        """
        x = x.permute(0, 2, 1)                              # (B, D, L)
        x_gen = mu = logvar = x_den = None
        if self.use_vae:
            x_gen, mu, logvar = self.vae_branch(x)
        if self.training:
            if self.use_diff:
                x_den = self.diffusion_branch(x)
            loss, parts = self.compute_loss(x, x_gen, x_den, mu, logvar)
            return {
                "generated": None if x_gen is None else x_gen.permute(0, 2, 1),
                "denoised": None if x_den is None else x_den.permute(0, 2, 1),
                "mu": mu, "logvar": logvar,
                "loss": loss, "loss_parts": parts,
            }
        if x_gen is not None:
            return x_gen.permute(0, 2, 1)
        t = torch.full((x.size(0),), self.diff_steps // 10, device=x.device, dtype=torch.long)
        return self.diffusion_branch(x, t).permute(0, 2, 1)

    def compute_loss(self, x, x_gen, x_den, mu, logvar):
        zero = x.new_zeros(())
        loss, parts = zero, {"rec": zero, "diff": zero, "kl": zero}
        if self.use_vae:
            l_rec = F.mse_loss(x_gen, x)
            l_kl = -0.5 * torch.mean(1 + logvar - mu.pow(2) - logvar.exp())
            loss = loss + l_rec + self.beta_kl * l_kl
            parts["rec"], parts["kl"] = l_rec.detach(), l_kl.detach()
        if self.use_diff:
            l_diff = F.mse_loss(x_den, x)
            loss = loss + l_diff
            parts["diff"] = l_diff.detach()
        return loss, parts

    @torch.no_grad()
    def anomaly_score(self, x, alpha=0.5, t_eval=None, n_draws=4):
        """
        x: (B, L, D) -> (B, L).
        both: alpha * e_rec + (1 - alpha) * e_diff   |   vae: e_rec   |   diff: e_diff
        """
        assert not self.training, "gọi model.eval() trước khi tính score"
        x = x.permute(0, 2, 1)                               # (B, D, L)
        e_rec = e_diff = None
        if self.use_vae:
            x_vae, _, _ = self.vae_branch(x)
            e_rec = (x - x_vae).pow(2).mean(1)
        if self.use_diff:
            t_eval = self.diff_steps // 10 if t_eval is None else t_eval
            t = torch.full((x.size(0),), t_eval, device=x.device, dtype=torch.long)
            x_den = torch.stack([self.diffusion_branch(x, t) for _ in range(n_draws)]).mean(0)
            e_diff = (x - x_den).pow(2).mean(1)
        if e_rec is None:
            return e_diff
        if e_diff is None:
            return e_rec
        return alpha * e_rec + (1 - alpha) * e_diff
