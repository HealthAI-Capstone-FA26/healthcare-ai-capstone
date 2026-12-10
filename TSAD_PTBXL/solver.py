import torch
import torch.nn as nn
import numpy as np
import os
import time
import json
from utils.cost import EvaluationCost
from utils.utils import *
from utils.deploy import Detector, save_bundle
from utils.experiment import auto_variant_name, data_fingerprint
from model.TCN_VAE_Diff import Model
from model.TCN_AE import build_model as build_model_from_config      # chọn Model / AEModel theo branches
from data_factory.data_loader import get_loader_segment
from sklearn.metrics import precision_score, recall_score
from tsadmetrics.metrics.spm import PointwiseFScore, PointwiseAucRoc, PointwiseAucPr
from tsadmetrics.metrics.tem.tpdm import PointadjustedFScore
from tsadmetrics.metrics.tem.tstm import VusRoc, VusPr
from utils.metric_support import _point_adjust
from utils.eval_report import threshold_free, at_threshold, scaler_mismatch, best_pa_sweep, best_aff_sweep
from utils.timing import (TrainTimer, Stopwatch, time_scoring, summarize_inference, training_summary,
                          device_label, fmt_seconds)


class _ScoreForward(nn.Module):
    """Bọc anomaly_score thành forward để đo cost đúng đường suy luận thật (VAE + n_draws lần diffusion).
    forward() ở eval chỉ chạy nhánh VAE nên đo trực tiếp model sẽ báo thiếu MACs/latency."""

    def __init__(self, model):
        super().__init__()
        self.model = model

    def forward(self, x):
        return self.model.anomaly_score(x)


class EarlyStopping:
    def __init__(self, patience=7, verbose=False, dataset_name='', delta=0):
        self.patience = patience
        self.verbose = verbose
        self.counter = 0
        self.best_score = None
        self.early_stop = False
        self.val_loss_min = np.inf
        self.delta = delta
        self.dataset = dataset_name
        self.best_epoch = None
        self.epoch = 0

    def __call__(self, win_size, val_loss, model, path):
        self.epoch += 1
        score = -val_loss
        if self.best_score is None:
            self.best_score = score
            self.save_checkpoint(win_size, val_loss, model, path)
        elif score < self.best_score + self.delta:
            self.counter += 1
            print(f'EarlyStopping counter: {self.counter} out of {self.patience}')
            if self.counter >= self.patience:
                self.early_stop = True
        else:
            self.best_score = score
            self.save_checkpoint(win_size, val_loss, model, path)
            self.counter = 0

    def save_checkpoint(self, win_size, val_loss, model, path):
        if self.verbose:
            print(f'Validation loss decreased ({self.val_loss_min:.6f} --> {val_loss:.6f}). Saving model ...')
        target = os.path.join(path, f"{self.dataset}_wsize{win_size}_checkpoint.pth")
        torch.save(model.state_dict(), target + ".tmp")
        os.replace(target + ".tmp", target)       # ghi nguyên tử, không để lại checkpoint dở dang
        self.val_loss_min = val_loss
        self.best_epoch = self.epoch


class Solver(object):
    # Giá trị mặc định cho các khóa config mới, để Solver vẫn chạy được khi config thiếu chúng.
    DEFAULTS = {
        "mode": "train",
        "sets": None,
        "val_ratio": 0.2,
        "holdout_val": True,
        "threshold_percentile": 97.5,
        "patience": 5,
        "grad_clip": 0.0,
        "input_c": None,
        "sampling_rate": 100,
        "train_step": None,
        "device": "cuda",
        "branches": "both",
        "variant": None,
        "stage": None,
        "seed": None,
        "pretrained_model": None,
        "scheduler": None,
        "timing_repeats": 1,        # số lần đo lại suy luận để lấy trung vị thời gian (điểm số luôn lấy từ lượt đầu)
        "timing_warmup": True,
    }
    MAX_BAD_BATCHES = 10      # số batch loss không hữu hạn liên tiếp cho phép trước khi dừng hẳn

    def __init__(self, config):
        self.__dict__.update(Solver.DEFAULTS, **config)
        self._config = dict(config)        # bản gốc, ghi vào config.json

        requested = str(self.device)
        if requested.startswith("cuda") and not torch.cuda.is_available():
            print("[WARN] CUDA không khả dụng, chuyển sang CPU")
            requested = "cpu"
        self.device = torch.device("cuda:0" if requested == "cuda" else requested)
        self.criterion = nn.MSELoss()

        t_data = time.perf_counter()
        self._build_data()
        self.data_load_s = time.perf_counter() - t_data
        self.build_model()

    # ------------------------------------------------------------------ #
    def _loader(self, mode, load_test=False):
        return get_loader_segment(self.data_path, batch_size=self.batch_size, win_size=self.win_size,
                                  step=self.train_step, mode=mode, dataset=self.dataset,
                                  val_ratio=self.val_ratio, holdout_val=self.holdout_val,
                                  load_test=load_test, sampling_rate=self.sampling_rate, sets=self.sets)

    def _build_data(self):
        """Chỉ dựng loader mà mode hiện tại thật sự dùng (mỗi loader phải nạp và fit scaler lại)."""
        if self.dataset == 'PTBXL' and self.mode != 'train':
            raise ValueError("PTBXL có nhãn theo bản ghi, không theo điểm: đánh giá bằng "
                             "`python eval_ptbxl.py --bundle <...deploy.pt> --data_path <...>`")
        if self.mode == 'train':
            self.train_loader = self._loader('train')
            self.vali_loader = self._loader('val')
            ref = self.train_loader.dataset
            if len(self.train_loader.dataset) == 0:
                raise ValueError("Train không có window nào; kiểm tra win_size và độ dài các tập ECG")
            if len(self.vali_loader.dataset) == 0:
                raise ValueError(
                    "Validation không có window nào (đuôi mỗi tập ngắn hơn win_size). "
                    "Giảm --win_size hoặc tăng --val_ratio; nếu không early stopping sẽ vô nghĩa.")
        else:
            self.train_loader = self._loader('train', load_test=True)
            ref = self.train_loader.dataset
            if not ref.test_sets:
                raise ValueError("Không có tập test nào đủ dài so với win_size")

        # Số kênh lấy từ dữ liệu, không tin vào CLI
        if self.input_c is not None and int(self.input_c) != ref.n_features:
            raise ValueError(f"--input_c={self.input_c} nhưng dữ liệu có {ref.n_features} kênh")
        self.input_c = ref.n_features
        self.set_names, self.train_lengths = ref.set_names, ref.train_lengths

    def compute_flops_and_macs(self) -> dict:
        """Tinh cost 1 lan va LUU vao self.cost (ban cu bo mat ket qua tra ve)."""
        evaluator = EvaluationCost(
            model=_ScoreForward(self.model),
            input_shape=(1, self.win_size, self.input_c),
            device=self.device,
        )
        self.cost = evaluator.evaluate(verbose=True)
        return self.cost

    def build_model(self):
        self.model_config = dict(
            input_dim=self.input_c,
            in_channels=list(self.in_channels),
            out_channels=list(self.out_channels),
            kernel_size=list(self.kernel_size),
            z_dim=self.z_dim,
            dropout=self.dropout,
            causal=self.causal,
            diff_steps=self.diff_steps,
            beta_kl=self.beta_kl,
            detach_gen=self.detach_gen,
            seq_len=self.win_size,
            branches=self.branches,
        )
        if self.mode == 'test':
            self._adopt_bundle_config()
        self.model = build_model_from_config(**self.model_config).to(self.device)
        self.optimizer = torch.optim.Adam(self.model.parameters(), lr=self.lr)

        scheduler_type = self.scheduler
        if scheduler_type == "cosine_restart":
            self.scheduler = torch.optim.lr_scheduler.CosineAnnealingWarmRestarts(
                self.optimizer, T_0=5, T_mult=1, eta_min=1e-5)
        elif scheduler_type == "cosine":
            self.scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(
                self.optimizer, T_max=self.num_epochs // 2, eta_min=1e-5)
        elif scheduler_type == "step":
            self.scheduler = torch.optim.lr_scheduler.StepLR(
                self.optimizer, step_size=10, gamma=0.5)
        else:
            self.scheduler = None

        if self.pretrained_model:
            self._load_pretrained(self.pretrained_model)

    def _adopt_bundle_config(self):
        """
        Test phải chấm đúng model đã train: kiến trúc (đặc biệt `branches`, vốn KHÔNG đổi shape tensor nên
        load_state_dict không bắt được) lấy từ bundle, không từ dòng lệnh. Lệch dòng lệnh -> cảnh báo rõ ràng.
        """
        if not os.path.isfile(self.bundle_path()):
            return
        bc = dict(torch.load(self.bundle_path(), map_location="cpu", weights_only=True)["model_config"])
        bc.setdefault("branches", "both")                     # bundle cũ (trước ablation) luôn là full model
        if int(bc["input_dim"]) != int(self.model_config["input_dim"]):
            raise RuntimeError(f"Bundle có input_dim={bc['input_dim']} nhưng dữ liệu có {self.model_config['input_dim']} kênh")
        diffs = {k: (self.model_config.get(k), v) for k, v in bc.items()
                 if k != "dataset" and list(np.atleast_1d(self.model_config.get(k))) != list(np.atleast_1d(v))}
        if diffs:
            print("[WARN] Tham số dòng lệnh khác bundle; DÙNG cấu hình của bundle: "
                  + "; ".join(f"{k}: CLI={a} bundle={b}" for k, (a, b) in diffs.items()))
        self.model_config = {**self.model_config, **bc}
        self.branches, self.kernel_size = self.model_config["branches"], list(self.model_config["kernel_size"])
        self.variant = auto_variant_name(self.branches, self.kernel_size)     # nhãn theo kiến trúc THẬT của bundle

    def _load_pretrained(self, path):
        """
        Nạp checkpoint pretrain (vd. PTB-XL 12 kênh -> ECG 2 kênh) một cách NGHIÊM NGẶT:
          1. tập khóa phải khớp hệt model hiện tại (khác branches/kernel_size -> lỗi, không nạp một phần âm thầm);
          2. mọi tensor phải khớp shape của CÙNG kiến trúc dựng với số kênh của checkpoint -> chỉ số kênh vào/ra
             được phép khác; khác bất kỳ chiều nào khác (kernel, channels, z_dim ...) -> lỗi;
          3. module nào có tensor khác shape thì khởi tạo lại TOÀN BỘ module (không trộn weight_g cũ với weight_v mới).
        """
        state = torch.load(path, map_location=self.device, weights_only=True)
        own = self.model.state_dict()
        unexpected = sorted(k for k in state if k not in own)
        missing = sorted(k for k in own if k not in state)
        if unexpected or missing:
            raise RuntimeError(
                f"Checkpoint '{path}' không cùng kiến trúc với model hiện tại (branches={self.branches}, "
                f"kernel_size={list(self.kernel_size)}). Thừa: {unexpected[:3]} | Thiếu: {missing[:3]}. "
                "Mỗi variant ablation phải pretrain riêng (dùng --pretrained_model auto); checkpoint của model cũ "
                "(HighFreqWeight/freq_weight) cũng bị từ chối.")
        ckpt_in = int(state["proj_head.weight"].shape[0])              # số kênh tín hiệu của checkpoint
        ref = build_model_from_config(**{**self.model_config, "input_dim": ckpt_in}).state_dict()
        bad = [f"{k}: ckpt={tuple(v.shape)} vs kiến trúc={tuple(ref[k].shape)}" for k, v in state.items()
               if tuple(v.shape) != tuple(ref[k].shape)]
        if bad:
            raise RuntimeError(f"Checkpoint '{path}' khác kiến trúc ở chiều không phải số kênh tín hiệu: {bad[:3]}")
        reinit = {k.rsplit(".", 1)[0] for k, v in state.items() if tuple(v.shape) != tuple(own[k].shape)}
        loaded = {k: v for k, v in state.items() if k.rsplit(".", 1)[0] not in reinit}
        skipped = [k for k in state if k not in loaded]
        own.update(loaded)
        self.model.load_state_dict(own)
        print(f"Pretrained: nạp {len(loaded)}/{len(own)} tensor; khởi tạo lại {len(skipped)} tensor của "
              f"{len(reinit)} module phụ thuộc số kênh ({ckpt_in} -> {self.input_c}): {sorted(reinit)}")
        print(f"Loaded pretrained model: {path}")

    def vali(self, vali_loader):
        """
        Điểm bất thường TRUNG BÌNH trên validation (dữ liệu bình thường giữ lại), tính bằng ĐÚNG hàm score dùng
        lúc suy luận (nhánh nào bật thì nhánh đó góp mặt) -> early stopping / chọn checkpoint tối ưu đúng thứ
        sẽ được deploy. (Bản cũ chỉ đo MSE nhánh VAE nên bỏ qua nhánh diffusion, và vô nghĩa khi ablation diff-only.)
        Seed cố định + khôi phục RNG toàn cục: val loss tất định, không làm lệch dòng RNG của quá trình train.
        """
        self.model.eval()
        cuda_devs = [self.device.index or 0] if self.device.type == "cuda" else []
        total, n = 0.0, 0
        with torch.no_grad(), torch.random.fork_rng(devices=cuda_devs):
            torch.manual_seed(0)
            for input_data, _ in vali_loader:
                sc = self.model.anomaly_score(input_data.float().to(self.device))      # (B, L)
                total += float(sc.double().sum().item())
                n += sc.numel()
        if n == 0:
            raise RuntimeError("Validation loader rỗng")
        return total / n

    def checkpoint_path(self):
        return os.path.join(self.model_save_path, f"{self.dataset}_wsize{self.win_size}_checkpoint.pth")

    def bundle_path(self):
        return os.path.join(self.model_save_path, f"{self.dataset}_wsize{self.win_size}_deploy.pt")

    def results_path(self):
        return os.path.join(self.model_save_path, f"{self.dataset}_wsize{self.win_size}_test_results.json")

    def train(self):
        print("======================TRAIN MODE======================")

        time_now = time.time()
        path = self.model_save_path
        if not os.path.exists(path):
            os.makedirs(path)
        early_stopping = EarlyStopping(patience=self.patience, verbose=True, dataset_name=self.dataset)
        train_steps = len(self.train_loader)
        history = []
        self.write_run_metadata()

        timer = TrainTimer(self.device)       # bắt đầu SAU khi ghi config.json (hash dữ liệu không tính vào train time)
        timer.start()
        for epoch in range(self.num_epochs):
            timer.epoch_start()
            iter_count = 0
            loss1_list = []
            bad_batches = 0

            epoch_time = time.time()
            self.model.train()
            for i, (input_data, labels) in enumerate(self.train_loader):

                self.optimizer.zero_grad()
                iter_count += 1
                input = input_data.float().to(self.device)

                output = self.model(input)       # model.train() -> dict
                loss = output["loss"]

                # Bỏ qua batch có loss NaN/Inf thay vì làm hỏng trọng số; quá nhiều thì dừng hẳn
                if not torch.isfinite(loss):
                    bad_batches += 1
                    print(f"[WARN] loss không hữu hạn ở epoch {epoch + 1}, batch {i + 1}; bỏ qua batch")
                    if bad_batches > self.MAX_BAD_BATCHES:
                        raise RuntimeError("Loss không hữu hạn liên tục; dừng train. "
                                           "Kiểm tra dữ liệu, giảm --lr hoặc đặt --grad_clip 1.0")
                    continue
                bad_batches = 0

                loss1_list.append(loss.item())

                if (i + 1) % 100 == 0:
                    speed = (time.time() - time_now) / iter_count
                    left_time = speed * ((self.num_epochs - epoch) * train_steps - i)
                    print('\tspeed: {:.4f}s/iter; left time: {:.4f}s'.format(speed, left_time))
                    iter_count = 0
                    time_now = time.time()

                loss.backward()
                if self.grad_clip and self.grad_clip > 0:
                    torch.nn.utils.clip_grad_norm_(self.model.parameters(), self.grad_clip)
                self.optimizer.step()
            timer.train_done()
            if self.scheduler is not None:
                self.scheduler.step()

            if not loss1_list:
                raise RuntimeError(f"Epoch {epoch + 1}: không có batch hợp lệ nào")

            print("Epoch: {} cost time: {}".format(epoch + 1, time.time() - epoch_time))
            train_loss = np.average(loss1_list)

            vali_loss1 = self.vali(self.vali_loader)

            print(
                "Epoch: {0}, Steps: {1} | Train Loss: {2:.7f} Vali Score: {3:.7f} ".format(
                    epoch + 1, train_steps, train_loss, vali_loss1))

            early_stopping(self.win_size, vali_loss1, self.model, path)
            ep_time = timer.epoch_end(is_best=(early_stopping.best_epoch == epoch + 1))
            history.append({"epoch": epoch + 1, "train_loss": float(train_loss), "val_score": float(vali_loss1),
                            **{k: float(v) for k, v in ep_time.items()}})

            if early_stopping.early_stop:
                print("Early stopping")
                break

        training_time = timer.stop()
        timing = timer.summary(best_epoch=early_stopping.best_epoch,
                               data_load_s=float(getattr(self, "data_load_s", float("nan"))),
                               n_train_windows=len(self.train_loader.dataset),
                               n_val_windows=len(self.vali_loader.dataset),
                               batch_size=int(self.batch_size), device=device_label(self.device),
                               pretrained=bool(self.pretrained_model))
        print(f"Total training time: {training_time:.2f}s | {timing['n_epochs']} epoch x "
              f"{fmt_seconds(timing['sec_per_epoch'])}/epoch | train loop {fmt_seconds(timing['train_loop_s'])}, "
              f"validation+checkpoint {fmt_seconds(timing['val_s'])} | best epoch {timing['best_epoch']} "
              f"đạt sau {fmt_seconds(timing['time_to_best_s'])} | device {timing['device']}")
        history_doc = {"epochs": history, "best_epoch": early_stopping.best_epoch,
                       "best_val_score": float(early_stopping.val_loss_min),
                       "stopped_early": bool(early_stopping.early_stop),
                       "train_seconds": float(training_time),      # giữ khóa cũ; = timing["total_s"]
                       "timing": timing}
        self._write_history(history_doc)           # ghi trước: export_bundle lỗi cũng không mất lịch sử

        with Stopwatch(self.device) as sw:
            self.export_bundle()
        timing["calibration_s"] = float(sw.seconds)
        print(f"Calibrate ngưỡng + ghi bundle: {sw.seconds:.2f}s (không tính vào training time)")
        self._write_history(history_doc)

    def _write_history(self, doc):
        with open(os.path.join(self.model_save_path, "train_history.json"), "w", encoding="utf-8") as f:
            json.dump(doc, f, indent=2)

    def write_run_metadata(self):
        """config.json: toàn bộ tham số + phiên bản + fingerprint dữ liệu -> mỗi checkpoint tự mô tả được nó là gì."""
        import platform
        meta = {"config": self._config, "model_config": self.model_config, "stage": self.stage,
                "variant": self.variant, "created": time.strftime("%Y-%m-%d %H:%M:%S"),
                "versions": {"torch": torch.__version__, "numpy": np.__version__, "python": platform.python_version()}}
        if self.dataset == "ECG":
            meta["data_sha256"] = data_fingerprint(self.data_path, self.sets or None)
        with open(os.path.join(self.model_save_path, "config.json"), "w", encoding="utf-8") as f:
            json.dump(meta, f, ensure_ascii=False, indent=2, default=str)

    def export_bundle(self):
        """Nạp checkpoint tốt nhất, calibrate ngưỡng trên validation giữ lại, ghi bundle để deploy."""
        self.model.load_state_dict(
            torch.load(self.checkpoint_path(), map_location=self.device, weights_only=True))
        self.model.eval()

        ds = self.vali_loader.dataset
        detector = Detector(self.model, ds.scaler.center_, ds.scaler.scale_,
                            self.win_size, self.device)
        cal = detector.calibrate(ds.raw_val_segments, self.threshold_percentile)
        if not self.holdout_val:
            print("[WARN] holdout_val=False: validation nằm trong train nên ngưỡng có thể thấp hơn thực tế")

        data_info = {
            "sets": list(self.set_names),
            "train_lengths": [int(n) for n in self.train_lengths],
            "val_ratio": float(self.val_ratio),
            "holdout_val": bool(self.holdout_val),
            "threshold_percentile": float(self.threshold_percentile),
            "variant": str(self.variant), "branches": str(self.branches), "stage": str(self.stage),
            "seed": -1 if self.seed is None else int(self.seed),
            "pretrained_from": str(self.pretrained_model) if self.pretrained_model else "",
        }
        out = save_bundle(self.bundle_path(), detector, self.model_config, data_info)
        print(f"Calibrated threshold = {cal['threshold']:.6f} "
              f"(p{cal['percentile']} trên {cal['n_points']} điểm validation)")
        print(f"Deploy bundle: {out}")

    def test(self):
        # Chấm đúng thứ sẽ deploy: trọng số lấy từ BUNDLE (nếu có); không có mới dùng file .pth
        bundle = (torch.load(self.bundle_path(), map_location="cpu", weights_only=True)
                  if os.path.isfile(self.bundle_path()) else None)
        if bundle is not None:
            self.model.load_state_dict(bundle["state_dict"])
        else:
            self.model.load_state_dict(
                torch.load(self.checkpoint_path(), map_location=self.device, weights_only=True))
        self.model.eval()

        print("======================TEST MODE (OPTIMIZING RATIO)======================")
        ds = self.train_loader.dataset

        # Scaler + ngưỡng deploy lấy từ BUNDLE (đúng thứ đã dùng lúc train). Scaler dựng lại từ dữ liệu theo cấu hình
        # dòng lệnh chỉ được chấp nhận khi khớp bundle; lệch (vd. quên --val_ratio) -> báo lỗi thay vì chấm điểm lệch.
        center, scale, cal, deploy_thr = ds.scaler.center_, ds.scaler.scale_, None, None
        if bundle is not None:
            msg = scaler_mismatch(bundle["scaler"]["center"].numpy(), bundle["scaler"]["scale"].numpy(),
                                  ds.scaler.center_, ds.scaler.scale_, bundle.get("data_info", {}),
                                  dict(val_ratio=self.val_ratio, holdout_val=self.holdout_val,
                                       sets=list(ds.set_names)))
            if msg:
                raise RuntimeError(msg)
            center, scale = bundle["scaler"]["center"].numpy(), bundle["scaler"]["scale"].numpy()
            cal = bundle["calibration"]
            deploy_thr = cal.get("threshold")
        else:
            print(f"[WARN] Không thấy bundle {self.bundle_path()}: dùng scaler dựng lại từ dữ liệu "
                  "và bỏ qua kết quả DEPLOYED")
        detector = Detector(self.model, center, scale, self.win_size, self.device,
                            threshold=deploy_thr, calibration=cal)

        # --- Bước 1: Energy trên train set — CÙNG pipeline (Detector.score) và CÙNG seed với test ---
        # ds.train đã được scale nên dùng detector scaler đơn vị; mỗi tập train chấm riêng, window không băng ranh giới.
        ident = Detector(self.model, np.zeros(ds.n_features), np.ones(ds.n_features), self.win_size,
                         self.device, calibration=cal)
        train_energy, off = [], 0
        for n in ds.train_lengths:
            if n >= self.win_size:
                train_energy.append(ident.score(ds.train[off:off + n]))
            off += n
        train_energy = np.concatenate(train_energy, axis=0)

        # --- Bước 2: Inference trên TỪNG tập test (không nối, window không băng ranh giới) ---
        # time_scoring: warm-up + đồng bộ GPU + đếm window; điểm lấy từ lượt đo đầu (cùng seed -> không đổi so với score()).
        label_sets = [y for _, _, y in ds.test_sets]
        energy_sets, inf_records = time_scoring(
            detector, [(name, x_raw) for name, x_raw, _ in ds.test_sets],
            repeats=self.timing_repeats, warmup=bool(self.timing_warmup))
        inf_total = summarize_inference(inf_records)
        single_pass_inference_time = inf_total["seconds"]          # giữ khóa cũ 'single_pass_time'
        self.inference = {
            "definition": "seconds = end-to-end (RAW -> điểm từng bước: scale + chia window + model + gộp); "
                          "model_seconds = chỉ model.anomaly_score; ms_per_point = seconds/n_points*1000. "
                          "Điểm train (Bước 1) và metric không tính vào.",
            "device": device_label(self.device), "repeats": int(self.timing_repeats),
            "warmup": bool(self.timing_warmup), "per_set": inf_records, "total": inf_total}
        self.training = training_summary(self.model_save_path, self.pretrained_model)

        test_energy = np.concatenate(energy_sets)
        test_labels = np.concatenate(label_sets).astype(int)
        combined_energy = np.concatenate([train_energy, test_energy], axis=0)
        gt = test_labels.copy()

        # --- Bước 3: Tìm ratio tối ưu (F1 tính bằng tsadmetrics) ---
        pw_f1_metric = PointwiseFScore(beta=1.0)
        pa_f1_metric = PointadjustedFScore(beta=1.0)

        best_no_pa = {"f1": -1, "ratio": None, "pred": None}
        best_pa = {"f1": -1, "ratio": None, "pred": None}

        for ratio in np.arange(0.1, 50.1, 0.5):
            thresh = np.percentile(combined_energy, 100 - ratio)
            pred = (test_energy > thresh).astype(int)

            f1 = pw_f1_metric.compute(gt, pred)
            if f1 > best_no_pa["f1"]:
                best_no_pa = {"f1": f1, "ratio": ratio, "pred": pred}

            f1_pa = pa_f1_metric.compute(gt, pred)
            if f1_pa > best_pa["f1"]:
                best_pa = {"f1": f1_pa, "ratio": ratio, "pred": pred}

        # Precision / Recall cho ratio tốt nhất (thư viện không có)
        pred_no_pa = best_no_pa.pop("pred")
        best_no_pa["precision"] = precision_score(gt, pred_no_pa, zero_division=0)
        best_no_pa["recall"] = recall_score(gt, pred_no_pa, zero_division=0)

        pred_pa = _point_adjust(gt, best_pa.pop("pred"))
        best_pa["precision"] = precision_score(gt, pred_pa, zero_division=0)
        best_pa["recall"] = recall_score(gt, pred_pa, zero_division=0)

        # --- Range-based & Affiliation (tại ratio tốt nhất của raw F1; at_threshold: lỗi -> NaN, không sập) ---
        m_raw = at_threshold(gt, pred_no_pa, with_range=True)
        range_p, range_r, range_f1 = m_raw["range_p"], m_raw["range_r"], m_raw["range_f1"]
        aff_p, aff_r, aff_f1 = m_raw["aff_p"], m_raw["aff_r"], m_raw["aff_f1"]

        # --- Bước 4: AUC & VUS (score liên tục) ---
        auc_roc = PointwiseAucRoc().compute(gt, test_energy)
        auc_pr = PointwiseAucPr().compute(gt, test_energy)
        vus_roc_val = VusRoc(window=100).compute(gt, test_energy)
        vus_pr_val = VusPr(window=100).compute(gt, test_energy)

        model_stats = self.compute_flops_and_macs()

        common_metrics = {
            'auc_roc': auc_roc,
            'auc_pr': auc_pr,
            'vus_roc': vus_roc_val,
            'vus_pr': vus_pr_val,
            'range_p': range_p, 'range_r': range_r, 'range_f1': range_f1,
            'aff_p': aff_p, 'aff_r': aff_r, 'aff_f1': aff_f1,
            'single_pass_time': single_pass_inference_time,
            'inference_ms_per_point': inf_total['ms_per_point'],
            'inference_ms_per_window': inf_total['ms_per_window'],
            'params': model_stats.get('params'),
            'macs': model_stats.get('macs'),
            'flops': model_stats.get('flops'),
            'latency_ms': model_stats.get('latency_ms'),
            'throughput_fps': model_stats.get('throughput_fps'),
            'peak_memory_mb': model_stats.get('peak_memory_mb'),
        }

        best_no_pa.update(common_metrics)
        best_pa.update(common_metrics)

        # --- DEPLOYED: ngưỡng calibrate trên validation (không dùng nhãn), áp cho toàn bộ test ---
        deployed = None
        if deploy_thr is not None:
            pred_dep = (test_energy > deploy_thr).astype(int)
            deployed = at_threshold(gt, pred_dep, with_range=True)
            deployed.update(threshold=float(deploy_thr), percentile=cal.get("percentile"),
                            flagged_pct=float(pred_dep.mean() * 100))

        self.print_results(best_no_pa, best_pa, deployed)

        ratio_thresh = float(np.percentile(combined_energy, 100 - best_no_pa["ratio"]))
        global_free = {"auc_roc": auc_roc, "auc_pr": auc_pr, "vus_roc": vus_roc_val, "vus_pr": vus_pr_val}
        per_set = self.print_per_set(ds.test_sets, energy_sets, ratio_thresh,
                                     deploy_thr=deploy_thr, global_free=global_free, train_energy=train_energy)
        self.save_results(ds.set_names, best_no_pa, best_pa, per_set, ratio_thresh, deployed,
                          inference=self.inference, training=self.training)

    def save_results(self, set_names, best_no_pa, best_pa, per_set, ratio_thresh, deployed=None,
                     inference=None, training=None):
        """Ghi kết quả test ra JSON (cạnh checkpoint) để run_per_set.py tổng hợp, không phải parse log."""
        def py(v):
            if isinstance(v, dict):
                return {k: py(x) for k, x in v.items()}
            if isinstance(v, (list, tuple)):
                return [py(x) for x in v]
            if isinstance(v, np.generic):
                return v.item()
            return v

        # Gắn thời gian suy luận vào từng dòng per_set (khóa inf_*) để run_per_set/summarize_results đọc cùng chỗ với metric.
        if inference:
            by_set = {r["set"]: r for r in inference["per_set"]}
            by_set["ALL"] = inference["total"]
            for rec in per_set:
                r = by_set.get(rec["set"])
                if r:
                    rec.update({"inf_seconds": r["seconds"], "inf_model_seconds": r["model_seconds"],
                                "inf_ms_per_point": r["ms_per_point"], "inf_ms_per_window": r["ms_per_window"],
                                "inf_points_per_sec": r["points_per_sec"], "inf_n_windows": r["n_windows"]})

        out = {"notes": {
                   "best_raw/best_pa/per_set.*_ratio": "ORACLE: ngưỡng (ratio) chọn bằng NHÃN TEST -> cận trên, KHÔNG phải hiệu năng deploy",
                   "deployed/per_set.*_deploy": f"ngưỡng = p{self.threshold_percentile:g} điểm validation giữ lại, không dùng nhãn",
                   "auc_*/vus_*": "không phụ thuộc ngưỡng (chỉ số chính)",
                   "inference/inf_*": "thời gian suy luận trên máy+thiết bị ghi trong inference.device; xem định nghĩa trong inference.definition",
                   "training": "thời gian train của run này (+ pretrain PTB-XL nếu có); total_train_s = None khi thiếu train_history.json"},
               "variant": self.variant, "branches": self.branches, "stage": self.stage,
               "kernel_size": list(self.kernel_size), "seed": self.seed,
               "sets": list(set_names), "ratio_threshold": float(ratio_thresh),
               "best_raw": py(best_no_pa), "best_pa": py(best_pa), "per_set": py(per_set),
               "deployed": py(deployed),
               "inference": py(inference), "training": py(training)}
        with open(self.results_path(), "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=2)
        print(f"Đã ghi kết quả test: {self.results_path()}")

    def print_per_set(self, test_sets, energy_sets, ratio_thresh, deploy_thr=None, global_free=None, train_energy=None):
        """
        Kết quả theo từng tập test (+ dòng ALL).
          - AUC-ROC / AUC-PR / VUS-ROC / VUS-PR : chỉ số chính, không phụ thuộc ngưỡng
          - @ratio  : ngưỡng chọn bằng nhãn test (oracle, cận trên — KHÔNG phải hiệu năng triển khai)
          - @deploy : ngưỡng calibrate trên validation, không dùng nhãn
        PA / Affiliation luôn in cạnh F1 không-PA. Trả về list dict để ghi JSON.
        """
        def fmt(v):
            return f"{v:>9.4f}"

        header = (f"{'set':<6}{'steps':>8}{'anom%':>8}{'AUC-ROC':>9}{'AUC-PR':>8}{'VUS-ROC':>9}{'VUS-PR':>8}"
                  f"{'P@ratio':>9}{'R@ratio':>9}{'F1@ratio':>9}")
        if deploy_thr is not None:
            header += f"{'P@deploy':>10}{'R@deploy':>10}{'F1@deploy':>10}"
        header2 = f"{'set':<6}{'F1-PA@ratio':>13}{'AffF1@ratio':>13}"
        if deploy_thr is not None:
            header2 += f"{'F1-PA@deploy':>14}{'AffF1@deploy':>14}"

        rows = list(zip([n for n, _, _ in test_sets], [y for _, _, y in test_sets], energy_sets))
        rows.append(("ALL", np.concatenate([y for _, y, _ in rows]), np.concatenate([e for _, _, e in rows])))

        records, lines, lines2, lines3 = [], [], [], []
        for name, y, e in rows:
            if name == "ALL" and global_free is not None:      # đã tính ở test(): không chấm VUS lại lần nữa
                free = {k: float(v) for k, v in global_free.items()}
            else:
                free = threshold_free(y, e)
            rec = {"set": name, "steps": int(len(y)), "anom_pct": float(y.mean() * 100), **free}

            m1 = at_threshold(y, (e > ratio_thresh).astype(int))
            rec.update({f"{k}_ratio": v for k, v in m1.items()})
            # P/R/F1-PA tại ngưỡng tối ưu RIÊNG của tập này (oracle). Ngưỡng tính trên train_energy + điểm tập đó
            # (giống per_set); dòng ALL tái tạo best_pa toàn cục.
            ref = e if train_energy is None else np.concatenate([train_energy, e])
            bpa = best_pa_sweep(y, e, ref=ref)
            rec.update(bpa)
            baff = best_aff_sweep(y, e, ref=ref)       # ngưỡng tối ưu RIÊNG của Aff-F1 (oracle)
            rec.update(baff)
            lines3.append(f"{name:<6}{bpa['p_pa_best']:>10.4f}{bpa['r_pa_best']:>10.4f}{bpa['f1_pa_best']:>10.4f}"
                          f"{bpa['best_ratio_pa']:>10.1f}{baff['aff_f1_best']:>12.4f}{baff['best_ratio_aff']:>12.1f}")
            line = (f"{name:<6}{len(y):>8}{y.mean() * 100:>8.2f}{free['auc_roc']:>9.4f}{free['auc_pr']:>8.4f}"
                    f"{free['vus_roc']:>9.4f}{free['vus_pr']:>8.4f}{fmt(m1['p'])}{fmt(m1['r'])}{fmt(m1['f1'])}")
            line2 = f"{name:<6}{m1['pa_f1']:>13.4f}{m1['aff_f1']:>13.4f}"
            if deploy_thr is not None:
                m2 = at_threshold(y, (e > deploy_thr).astype(int))
                rec.update({f"{k}_deploy": v for k, v in m2.items()})
                line += f"{m2['p']:>10.4f}{m2['r']:>10.4f}{m2['f1']:>10.4f}"
                line2 += f"{m2['pa_f1']:>14.4f}{m2['aff_f1']:>14.4f}"
            records.append(rec)
            lines.append(line)
            lines2.append(line2)

        print("\n---------------- PER-SET RESULTS ----------------")
        print(header)
        print("\n".join(lines))
        print("\n--- PA / Affiliation theo từng tập (đọc cạnh F1 không-PA ở bảng trên) ---")
        print(header2)
        print("\n".join(lines2))
        print("\n--- BEST F1-PA theo từng tập (oracle: ratio tối ưu riêng cho F1-PA của tập đó, cận trên) ---")
        print(f"{'set':<6}{'P-PA':>10}{'R-PA':>10}{'F1-PA':>10}{'ratioPA%':>10}{'AffF1best':>12}{'ratioAff%':>12}")
        print("\n".join(lines3))
        print("@ratio = ngưỡng chọn bằng nhãn test (oracle, cận trên).")
        if deploy_thr is not None:
            print(f"@deploy = ngưỡng calibrate trên validation, không dùng label (threshold = {deploy_thr:.6f}).")
        print("-------------------------------------------------\n")
        return records

    def print_results(self, res_no_pa: dict, res_pa: dict, deployed: dict = None) -> None:
        # ---------------- 1. FORMATTING HELPERS ----------------
        def format_large_num(val) -> str:
            """K, M, G cho Params / MACs / FLOPs."""
            if val is None:
                return "N/A"
            for p, s in ((1e12, "T"), (1e9, "G"), (1e6, "M"), (1e3, "K")):
                if val >= p:
                    return f"{val / p:.3f} {s}"
            return f"{val:.0f}"

        def format_bytes(val) -> str:
            """Dung luong theo don vi nhi phan (KiB, MiB, GiB)."""
            if val is None:
                return "N/A"
            for p, s in ((1024 ** 3, "GiB"), (1024 ** 2, "MiB"), (1024, "KiB")):
                if val >= p:
                    return f"{val / p:.2f} {s}"
            return f"{val:.0f} B"

        def format_num(val, spec: str = ".2f", unit: str = "") -> str:
            if val is None:
                return "N/A"
            return f"{val:{spec}}" + (f" {unit}" if unit else "")

        # ---------------- 2. GET DATA ----------------
        res_no_pa = res_no_pa or {}
        res_pa = res_pa or {}
        # Cost lay tu self.cost; neu res_no_pa co cung key thi res_no_pa uu tien
        cost = {**getattr(self, "cost", {}), **res_no_pa}

        ratio_no_pa = res_no_pa.get("ratio", 0.0)
        prec_no_pa = res_no_pa.get("precision", 0.0)
        rec_no_pa = res_no_pa.get("recall", 0.0)
        f1_no_pa = res_no_pa.get("f1", 0.0)

        ratio_pa = res_pa.get("ratio", 0.0)
        prec_pa = res_pa.get("precision", 0.0)
        rec_pa = res_pa.get("recall", 0.0)
        f1_pa = res_pa.get("f1", 0.0)

        auc_roc = res_no_pa.get("auc_roc", 0.0)
        auc_pr = res_no_pa.get("auc_pr", 0.0)
        vus_roc = res_no_pa.get("vus_roc", 0.0)
        vus_pr = res_no_pa.get("vus_pr", 0.0)

        range_p = res_no_pa.get("range_p", 0.0)
        range_r = res_no_pa.get("range_r", 0.0)
        range_f1 = res_no_pa.get("range_f1", 0.0)
        aff_p = res_no_pa.get("aff_p", 0.0)
        aff_r = res_no_pa.get("aff_r", 0.0)
        aff_f1 = res_no_pa.get("aff_f1", 0.0)

        params = cost.get("params")
        trainable = cost.get("trainable_params")
        param_bytes = cost.get("param_bytes")
        buffer_bytes = cost.get("buffer_bytes")
        model_bytes = cost.get("model_bytes")
        sd_bytes = cost.get("state_dict_bytes")
        macs = cost.get("macs")
        flops = cost.get("flops")
        lat = cost.get("latency_ms")
        tp = cost.get("throughput_fps")
        mem = cost.get("peak_memory_mb")
        single_pass = res_no_pa.get("single_pass_time", 0.0)

        # ---------------- 3. PRINT ----------------
        print("\n====================== MAIN METRICS (không phụ thuộc ngưỡng) ======================")
        print(f"AUC-ROC        : {auc_roc:.4f} | AUC-PR: {auc_pr:.4f}")
        print(f"VUS-ROC        : {vus_roc:.4f} | VUS-PR: {vus_pr:.4f}")

        print("\n====================== BEST RESULTS (ngưỡng chọn bằng nhãn test: oracle, cận trên) ======================")
        print("--- 1. OPTIMIZED BY RAW (NO PA) ---")
        print(f"Best Ratio : {ratio_no_pa:.1f}")
        print(f"Precision  : {prec_no_pa:.4f}")
        print(f"Recall     : {rec_no_pa:.4f}")
        print(f"F1 Score   : {f1_no_pa:.4f}\n")

        print("--- 2. OPTIMIZED BY POINT ADJUSTMENT (PA) --- (đọc cạnh F1 không-PA; PA điều chỉnh dự đoán theo cả đoạn)")
        print(f"Best Ratio : {ratio_pa:.1f}")
        print(f"Precision  : {prec_pa:.4f}")
        print(f"Recall     : {rec_pa:.4f}")
        print(f"F1 Score   : {f1_pa:.4f}")

        print("------- RANGE-BASED / AFFILIATION (at best raw ratio) -------")
        print(f"Range-P        : {range_p:.4f}")
        print(f"Range-R        : {range_r:.4f}")
        print(f"Range-F1       : {range_f1:.4f}")
        print(f"Aff-P          : {aff_p:.4f}")
        print(f"Aff-R          : {aff_r:.4f}")
        print(f"Aff-F1         : {aff_f1:.4f}")

        print("\n====================== DEPLOYED RESULTS (ngưỡng calibrate trên validation, không dùng nhãn) ======================")
        if deployed is None:
            print("(không có bundle deploy -> không có kết quả DEPLOYED)")
        else:
            d = deployed
            print(f"Threshold      : {d['threshold']:.6f} (p{d.get('percentile')} của điểm validation) | "
                  f"flagged: {d['flagged_pct']:.2f}% điểm test")
            print("--- NO PA ---")
            print(f"Precision      : {d['p']:.4f}")
            print(f"Recall         : {d['r']:.4f}")
            print(f"F1 Score       : {d['f1']:.4f}")
            print("--- POINT ADJUSTMENT (PA) ---")
            print(f"Precision      : {d['pa_p']:.4f}")
            print(f"Recall         : {d['pa_r']:.4f}")
            print(f"F1 Score       : {d['pa_f1']:.4f}")
            print("--- RANGE-BASED / AFFILIATION ---")
            print(f"Range-P / R / F1 : {d['range_p']:.4f} / {d['range_r']:.4f} / {d['range_f1']:.4f}")
            print(f"Aff-P / R / F1   : {d['aff_p']:.4f} / {d['aff_r']:.4f} / {d['aff_f1']:.4f}")

        print("---------------- MODEL SIZE ----------------")
        print(f"Parameters     : {format_large_num(params)} ({format_num(params, ',.0f', 'params')})")
        print(f"  Trainable    : {format_num(trainable, ',.0f')}")
        print(f"Param bytes    : {format_bytes(param_bytes)} ({format_num(param_bytes, ',.0f', 'B')})")
        print(f"Buffer bytes   : {format_bytes(buffer_bytes)}")
        print(f"Total bytes    : {format_bytes(model_bytes)}")
        print(f"state_dict file: {format_bytes(sd_bytes)}")

        print("---------------- MODEL COMPLEXITY (per sample) ----------------")
        print(f"MACs           : {format_large_num(macs)} ({format_num(macs, ',.0f', 'MACs')})")
        print(f"FLOPs (2xMACs) : {format_large_num(flops)} ({format_num(flops, ',.0f', 'FLOPs')})")
        print(f"Latency        : {format_num(lat, '.2f', 'ms/batch')}")
        print(f"Throughput     : {format_num(tp, '.2f', 'sample/sec')}")
        print(f"Peak GPU Memory: {format_num(mem, '.2f', 'MiB')}")

        inf = getattr(self, "inference", None) or {}
        tot = inf.get("total") or {}
        print("---------------- INFERENCE TIME ----------------")
        print(f"Inference Time : {single_pass:.4f} sec (toàn bộ test, end-to-end: scale + chia window + model + gộp điểm)")
        if tot:
            print(f"  Model only   : {fmt_seconds(tot.get('model_seconds'), '.4f')} (anomaly_score + chuyển về CPU)")
            print(f"  Per point    : {format_num(tot.get('ms_per_point'), '.4f', 'ms/step')} "
                  f"| Per window: {format_num(tot.get('ms_per_window'), '.3f', 'ms/window')} ({tot.get('n_windows')} window)")
            print(f"  Throughput   : {format_num(tot.get('points_per_sec'), ',.0f', 'step/sec')} "
                  f"| device: {inf.get('device')} | warmup: {inf.get('warmup')} | repeats(median): {inf.get('repeats')}")
            print(f"  {'set':<6}{'steps':>9}{'windows':>9}{'seconds':>10}{'ms/step':>10}{'ms/window':>11}")
            for r in inf.get("per_set", []):
                print(f"  {r['set']:<6}{r['n_points']:>9}{r['n_windows']:>9}{r['seconds']:>10.4f}"
                      f"{format_num(r['ms_per_point'], '.4f'):>10}{format_num(r['ms_per_window'], '.3f'):>11}")
        tr = getattr(self, "training", None) or {}
        own, pre = tr.get("own"), tr.get("pretrain")
        print("---------------- TRAINING TIME (đọc từ train_history.json) ----------------")
        if not own:
            print("(không thấy train_history.json cạnh checkpoint -> không có thời gian huấn luyện)")
        else:
            print(f"Train          : {fmt_seconds(own.get('total_s'))} | {own.get('n_epochs')} epoch x "
                  f"{fmt_seconds(own.get('sec_per_epoch'))}/epoch | best epoch {own.get('best_epoch')} "
                  f"sau {fmt_seconds(own.get('time_to_best_s'))} | device {own.get('device', 'n/a')}")
            if tr.get("pretrained_from"):
                print(f"Pretrain       : {fmt_seconds(pre.get('total_s')) if pre else 'n/a (không thấy train_history.json của pretrain)'}"
                      f" <- {tr['pretrained_from']}")
            print(f"Total train    : {fmt_seconds(tr.get('total_train_s'))}"
                  + (" (finetune + pretrain)" if tr.get("pretrained_from") else ""))
        print("=========================================================\n")