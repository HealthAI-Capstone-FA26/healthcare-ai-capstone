import os
from types import SimpleNamespace as NS

import pytest

from utils.experiment import PRESETS, auto_variant_name, resolve_run, resolve_variant, run_dir, stage_and_scope


def _cfg(**kw):
    base = dict(exp_root="ck", seed=42, win_size=100, mode="test", variant=None, branches=None, kernel_size=None,
                model_save_path=None, dataset="ECG", sets=None, pretrained_model=None)
    base.update(kw)
    return NS(**base)


def test_presets_match_requested_ablation():
    assert PRESETS["full"] == dict(branches="both", kernel_size=[3, 5, 7])
    assert PRESETS["vae_only"]["branches"] == "vae" and PRESETS["diff_only"]["branches"] == "diff"
    assert PRESETS["k3"]["kernel_size"] == [3] and PRESETS["k3_5"]["kernel_size"] == [3, 5]
    assert len({str(v) for v in PRESETS.values()}) == len(PRESETS)       # không preset nào trùng cấu hình


def test_variant_resolution_and_conflicts():
    assert resolve_variant(None, None, None) == ("full", "both", [3, 5, 7])
    assert resolve_variant(None, "vae", [3, 5]) == ("vae_k3-5", "vae", [3, 5])
    assert auto_variant_name("both", [5, 7]) == "both_k5-7"
    with pytest.raises(ValueError):
        resolve_variant("k3", None, [3, 5])
    with pytest.raises(ValueError):
        resolve_variant("vae_only", "diff", None)
    with pytest.raises(ValueError):
        resolve_variant("nonexistent", None, None)


def test_every_stage_variant_seed_gets_its_own_directory():
    dirs = set()
    for v in PRESETS:
        for seed in (1, 2):
            for kw in (dict(dataset="PTBXL"), dict(sets=["A"]), dict(sets=["B"]),
                       dict(pretrained_model="auto")):
                c = resolve_run(_cfg(variant=v, seed=seed, **kw))
                dirs.add(c.model_save_path)
    assert len(dirs) == len(PRESETS) * 2 * 4                              # không có hai lần chạy nào trùng thư mục


def test_stage_scope_rules():
    assert stage_and_scope("PTBXL", None, None) == ("ptbxl", None)
    assert stage_and_scope("ECG", ["a"], None) == ("per_set", "ECG_A")
    assert stage_and_scope("ECG", None, "auto") == ("deploy", None)
    assert stage_and_scope("ECG", None, None)[0] == "custom"              # nối 6 tập nhưng không pretrain
    assert stage_and_scope("ECG", ["A"], "x.pth")[0] == "custom"


def test_auto_pretrained_points_to_same_variant_and_seed(tmp_path):
    c = resolve_run(_cfg(exp_root=str(tmp_path), variant="diff_only", seed=7, pretrained_model="auto"))
    expect = os.path.join(run_dir(str(tmp_path), "ptbxl", "diff_only", 7), "PTBXL_wsize100_checkpoint.pth")
    assert c.pretrained_model == expect and c.stage == "deploy"
    with pytest.raises(FileNotFoundError):
        resolve_run(_cfg(exp_root=str(tmp_path), variant="diff_only", mode="train", pretrained_model="auto"))


def test_explicit_save_path_is_respected():
    assert resolve_run(_cfg(model_save_path="somewhere")).model_save_path == "somewhere"
