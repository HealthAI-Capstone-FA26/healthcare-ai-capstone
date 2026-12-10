import numpy as np
import pytest
import torch
import torch.nn as nn

from model.TCN_VAE_Diff import BRANCHES, Model
from solver import Solver, _ScoreForward
from utils.model_complexity import complexity

C = 2
CFG = dict(input_dim=C, in_channels=[8, 16], out_channels=[16, 8], kernel_size=[3, 5, 7], z_dim=8,
           dropout=0.0, causal=True, diff_steps=20, beta_kl=0.01)


def _x(b=4, L=40, c=C):
    return torch.randn(b, L, c, generator=torch.Generator().manual_seed(0))


def test_module_sets_per_branch():
    full, vae, diff = (Model(**CFG, branches=b) for b in ("both", "vae", "diff"))
    names = lambda m: {k.split(".")[0] for k in m.state_dict()}
    assert {"encoder", "to_mu", "to_logvar", "decoder", "proj_head", "noisy_proj", "t_embed", "alpha_bar"} == names(full)
    assert "noisy_proj" not in names(vae) and "alpha_bar" not in names(vae)
    assert not ({"encoder", "to_mu", "to_logvar"} & names(diff))
    n = lambda m: sum(p.numel() for p in m.parameters())
    assert n(diff) < n(vae) < n(full)
    with pytest.raises(ValueError):
        Model(**CFG, branches="nope")


@pytest.mark.parametrize("branches", BRANCHES)
def test_no_dead_parameters_and_loss_finite(branches):
    m = Model(**CFG, branches=branches).train()
    out = m(_x())
    assert torch.isfinite(out["loss"])
    out["loss"].backward()
    dead = [k for k, p in m.named_parameters() if p.grad is None]
    assert not dead, f"tham số không nhận gradient: {dead[:3]}"
    assert (out["generated"] is None) == (branches == "diff")
    assert (out["denoised"] is None) == (branches == "vae")


def test_loss_parts_follow_branches():
    x = _x()
    vae = Model(**CFG, branches="vae").train()(x)["loss_parts"]
    diff = Model(**CFG, branches="diff").train()(x)["loss_parts"]
    assert vae["diff"] == 0 and vae["rec"] > 0
    assert diff["rec"] == 0 and diff["kl"] == 0 and diff["diff"] > 0


def test_anomaly_score_matches_manual_per_branch():
    torch.manual_seed(1)
    x = _x()
    full = Model(**CFG, branches="both").eval()
    xt = x.permute(0, 2, 1)
    e_rec = (xt - full.vae_branch(xt)[0]).pow(2).mean(1)
    t = torch.full((4,), full.diff_steps // 10, dtype=torch.long)
    torch.manual_seed(7)
    e_diff = (xt - torch.stack([full.diffusion_branch(xt, t) for _ in range(4)]).mean(0)).pow(2).mean(1)
    torch.manual_seed(7)
    got = full.anomaly_score(x)
    torch.testing.assert_close(got, 0.5 * e_rec + 0.5 * e_diff)

    # vae-only: không dùng diffusion -> không phụ thuộc RNG, bằng đúng e_rec
    vae = Model(**CFG, branches="vae").eval()
    xv = x.permute(0, 2, 1)
    torch.testing.assert_close(vae.anomaly_score(x), (xv - vae.vae_branch(xv)[0]).pow(2).mean(1))
    # diff-only: không dùng VAE
    diff = Model(**CFG, branches="diff").eval()
    torch.manual_seed(3); a = diff.anomaly_score(x)
    torch.manual_seed(3); b = diff.anomaly_score(x)
    torch.testing.assert_close(a, b)
    assert a.shape == (4, 40)


@pytest.mark.parametrize("kernels", [[3], [3, 5], [3, 5, 7]])
def test_kernel_ablation(kernels):
    m = Model(**{**CFG, "kernel_size": kernels}).eval()
    assert len(m.encoder) == len(kernels) and m.latent_dim == len(kernels) * 16
    assert m.anomaly_score(_x()).shape == (4, 40)


def test_cost_wrapper_counts_real_inference_path():
    x = torch.randn(1, 40, C)
    m = Model(**CFG, branches="both").eval()
    fwd = complexity(m, x).macs_torch                   # chỉ nhánh VAE (forward eval)
    real = complexity(_ScoreForward(m), x).macs_torch   # VAE + 4 lần diffusion
    assert real > 1.3 * fwd
    v = Model(**CFG, branches="vae").eval()
    assert complexity(_ScoreForward(v), x).macs_torch == complexity(v, x).macs_torch


# ---------------- nạp pretrain nghiêm ngặt ----------------
def _solver(model_cfg, input_c):
    s = Solver.__new__(Solver)
    s.device = torch.device("cpu")
    s.input_c, s.branches, s.kernel_size = input_c, model_cfg["branches"], model_cfg["kernel_size"]
    s.model_config = {**model_cfg, "input_dim": input_c}
    s.model = Model(**s.model_config)
    return s


def _save(tmp_path, cfg, c_in, name="p.pth"):
    torch.manual_seed(0)
    m = Model(**{**cfg, "input_dim": c_in})
    torch.save(m.state_dict(), tmp_path / name)
    return str(tmp_path / name), m.state_dict()


def test_pretrain_channel_change_reinits_whole_modules(tmp_path):
    cfg = {**CFG, "branches": "both"}
    path, sd = _save(tmp_path, cfg, 12)
    s = _solver(cfg, 2)
    before = {k: v.clone() for k, v in s.model.state_dict().items()}
    s._load_pretrained(path)
    after = s.model.state_dict()
    # phần không phụ thuộc số kênh: bằng checkpoint
    for k in ("decoder.tcn.network.1.conv1.weight_v", "to_mu.weight", "t_embed.0.weight", "alpha_bar"):
        torch.testing.assert_close(after[k], sd[k])
    # module phụ thuộc số kênh: giữ nguyên khởi tạo mới TOÀN BỘ (kể cả weight_g/bias cùng shape)
    for k in ("proj_head.bias", "encoder.0.tcn.network.0.conv1.weight_g", "encoder.0.tcn.network.0.conv1.bias"):
        torch.testing.assert_close(after[k], before[k])


def test_pretrain_same_channels_loads_everything(tmp_path):
    cfg = {**CFG, "branches": "both"}
    path, sd = _save(tmp_path, cfg, 2)
    s = _solver(cfg, 2)
    s._load_pretrained(path)
    for k, v in s.model.state_dict().items():
        torch.testing.assert_close(v, sd[k])


@pytest.mark.parametrize("bad", [dict(branches="vae"), dict(kernel_size=[3]), dict(z_dim=16),
                                 dict(in_channels=[8, 32]), dict(diff_steps=40)])
def test_pretrain_architecture_mismatch_is_rejected(tmp_path, bad):
    base = {**CFG, "branches": "both"}
    path, _ = _save(tmp_path, base, 12)
    s = _solver({**base, **bad}, 2)
    with pytest.raises(RuntimeError):
        s._load_pretrained(path)


def test_vali_is_deterministic_and_preserves_global_rng():
    cfg = {**CFG, "branches": "both"}
    s = _solver(cfg, C)
    data = [(torch.randn(8, 40, C, generator=torch.Generator().manual_seed(i)), None) for i in range(3)]
    torch.manual_seed(123); expected = torch.rand(2)
    torch.manual_seed(123)
    a = s.vali(data); b = s.vali(data)
    assert a == b and np.isfinite(a)
    assert torch.equal(torch.rand(2), expected)          # vali không tiêu thụ RNG toàn cục
    # val metric đúng bằng trung bình score (mọi điểm), không phải MSE VAE
    s.model.eval()
    with torch.no_grad(), torch.random.fork_rng():
        torch.manual_seed(0)
        manual = float(np.mean(np.concatenate([s.model.anomaly_score(x).numpy().ravel() for x, _ in data])))
    assert a == pytest.approx(manual, rel=1e-6)
