import os

import numpy as np
from torch.utils.data import DataLoader
from sklearn.preprocessing import RobustScaler, StandardScaler

# Các tập ECG được gộp lại theo chiều thời gian, đúng thứ tự này.
# Layout (chỉ đọc .npy, bỏ qua .pkl):
#   data_path/ECG_A/ECG_train.npy, ECG_test.npy, ECG_test_label.npy
#   ...
#   data_path/ECG_F/...
ECG_SETS = ["A", "B", "C", "D", "E", "F"]


def _set_file(data_path, set_name, filename):
    path = os.path.join(data_path, f"ECG_{set_name}", filename)
    if not os.path.isfile(path):
        raise FileNotFoundError(
            f"Không tìm thấy {path}. --data_path phải là thư mục chứa ECG_A..ECG_F (ví dụ 'dataset').")
    return path


def _window_starts(lengths, win_size, step):
    """
    Chỉ số bắt đầu của các window trên chuỗi đã nối, sao cho mọi window nằm
    HOÀN TOÀN trong một tập. Window cuối của mỗi tập kết thúc đúng tại điểm
    cuối của tập đó, không lấn sang tập kế tiếp.
    """
    starts, offset = [], 0
    for n in lengths:
        if n >= win_size:
            starts.append(offset + np.arange(0, n - win_size + 1, step))
        offset += n
    if not starts:
        return np.zeros(0, dtype=np.int64)
    return np.concatenate(starts).astype(np.int64)


class ECGSegLoader(object):
    """
    Gộp ECG_A..ECG_F theo thời gian để train; mode chỉ có 'train' hoặc 'val'.

    holdout_val=True  : mỗi tập được chia thành [train | val] theo val_ratio (đuôi của mỗi tập
                        làm validation). Validation KHÔNG nằm trong train và scaler chỉ fit trên
                        phần train -> early stopping và ngưỡng phát hiện không bị rò rỉ.
    holdout_val=False : hành vi cũ, val là đuôi của train (nằm trong train), scaler fit trên toàn bộ train.

    load_test=True    : nạp thêm ECG_test.npy + ECG_test_label.npy của TỪNG tập vào self.test_sets
                        (chưa scale, không nối) để đánh giá theo từng tập.
    """

    def __init__(self, data_path, win_size, step, mode="train", val_ratio=0.2, holdout_val=True,
                 load_test=False, sets=None):
        if mode not in ("train", "val"):
            raise ValueError(f"mode phải là 'train' hoặc 'val', nhận '{mode}'")
        if not 0.0 < val_ratio < 1.0:
            raise ValueError(f"val_ratio phải trong (0, 1), nhận {val_ratio}")
        self.mode = mode
        self.step = step
        self.win_size = win_size
        self.val_ratio = val_ratio
        self.holdout_val = holdout_val
        self.scaler = RobustScaler()

        # sets=None: dùng cả 6 tập (gộp). sets=["A"]: chỉ train/test trên riêng ECG_A (mỗi tập một model).
        use_sets = [str(n).upper().replace("ECG_", "") for n in sets] if sets else list(ECG_SETS)
        bad = [n for n in use_sets if n not in ECG_SETS]
        if bad:
            raise ValueError(f"Tập không hợp lệ: {bad}. Hợp lệ: {ECG_SETS}")
        self.use_sets = use_sets

        # ---------- Đọc các tập, tách train/val cho từng tập ----------
        train_raw, val_raw, self.set_names = [], [], []
        for name in use_sets:
            arr = np.load(_set_file(data_path, name, "ECG_train.npy"))
            if arr.ndim != 2:
                raise ValueError(f"ECG_{name}: cần shape (T, C), nhận {arr.shape}")
            if not np.isfinite(arr).all():
                raise ValueError(f"ECG_{name} chứa NaN/Inf; hãy làm sạch dữ liệu trước khi train")
            n = len(arr)
            if n < win_size:
                print(f"[WARN] ECG_{name} chỉ có {n} steps < win_size={win_size}, bỏ qua.")
                continue

            val_start = int(n * (1.0 - val_ratio))
            if holdout_val:
                if val_start < win_size or n - val_start < win_size:
                    print(f"[WARN] ECG_{name} ({n} steps) quá ngắn để tách validation với "
                          f"win_size={win_size}: dùng toàn bộ cho train, không có validation.")
                    train_raw.append(arr)
                    val_raw.append(arr[:0])
                else:
                    train_raw.append(arr[:val_start])
                    val_raw.append(arr[val_start:])
            else:
                train_raw.append(arr)
                val_raw.append(arr[val_start:])
            self.set_names.append(name)

        if not train_raw:
            raise ValueError(f"Không có tập ECG nào đủ dài (win_size={win_size})")
        n_feat = {a.shape[1] for a in train_raw}
        if len(n_feat) != 1:
            raise ValueError(f"Các tập ECG có số kênh khác nhau: {sorted(n_feat)}")
        self.n_features = n_feat.pop()

        # ---------- Một scaler duy nhất, fit trên toàn bộ train đã gộp ----------
        self.scaler.fit(np.concatenate(train_raw, axis=0))
        self.train_lengths = [len(a) for a in train_raw]
        self.train = self.scaler.transform(np.concatenate(train_raw, axis=0))

        self.raw_val_segments = [a for a in val_raw if len(a) >= win_size]  # chưa scale, dùng để calibrate
        val_scaled = [self.scaler.transform(a) for a in val_raw if len(a) > 0]
        self.val_lengths = [len(a) for a in val_scaled]
        self.val = (np.concatenate(val_scaled, axis=0) if val_scaled
                    else np.zeros((0, self.n_features), dtype=np.float32))

        # Chỉ số window hợp lệ (không băng qua ranh giới giữa các tập)
        self.train_starts = _window_starts(self.train_lengths, win_size, step)
        self.val_starts = _window_starts(self.val_lengths, win_size, step)

        # ---------- TEST: từng tập riêng, không nối ----------
        self.test_sets = []        # [(tên, x_raw (T, C), label (T,))]
        if load_test:
            for name in use_sets:
                x = np.load(_set_file(data_path, name, "ECG_test.npy"))
                y = np.load(_set_file(data_path, name, "ECG_test_label.npy")).reshape(-1)
                if x.ndim != 2 or x.shape[1] != self.n_features:
                    raise ValueError(f"ECG_{name} test: cần shape (T, {self.n_features}), nhận {x.shape}")
                if len(y) != len(x):
                    raise ValueError(f"ECG_{name}: test có {len(x)} steps nhưng label có {len(y)}")
                if not np.isfinite(x).all():
                    raise ValueError(f"ECG_{name} test chứa NaN/Inf")
                if len(x) < win_size:
                    print(f"[WARN] ECG_{name} test chỉ có {len(x)} steps < win_size={win_size}, bỏ qua.")
                    continue
                self.test_sets.append((name, x, y.astype(int)))

        print("train sets:", dict(zip(self.set_names, self.train_lengths)))
        print("train:", self.train.shape, "| windows:", len(self.train_starts))
        print("val:", self.val.shape, "| windows:", len(self.val_starts), "| holdout:", holdout_val)
        if load_test:
            print("test sets:", {n: len(x) for n, x, _ in self.test_sets})

    def __len__(self):
        return len(self.train_starts) if self.mode == "train" else len(self.val_starts)

    def __getitem__(self, index):
        if self.mode == "train":
            s = self.train_starts[index]
            x = self.train[s:s + self.win_size]
        else:
            s = self.val_starts[index]
            x = self.val[s:s + self.win_size]
        return np.float32(x), np.zeros_like(x, dtype=np.float32)   # Không cần label khi train/val


# =====================================================================================================
# Các tập benchmark chuẩn (PSM, MSL, SMAP, SMD, SWaT, 2DGesture): THÊM MỚI, không đụng tới phần ECG ở trên.
# Mỗi tập là MỘT chuỗi train + MỘT chuỗi test có nhãn theo từng điểm, nên dùng chung một lớp cơ sở theo đúng
# giao diện mà Solver của ai_ver3 cần (giống ECGSegLoader):
#   * StandardScaler mặc định (như data_loader gốc) fit CHỈ trên phần train; đuôi val_ratio của train làm validation
#     (holdout_val=True) hoặc hành vi cũ (holdout_val=False: val nằm trong train)
#   * train_starts / val_starts, train_lengths, val_lengths, raw_val_segments, set_names, n_features
#   * test_sets = [(tên, x_raw, nhãn)] khi load_test=True (chưa scale)
# Cách đọc file GIỮ NGUYÊN như data_loader gốc: data_path + "/MSL_train.npy", ... (data_path trỏ thẳng tới thư mục của tập).
# =====================================================================================================
class _StdScaler(StandardScaler):
    """StandardScaler mặc định; chỉ thêm `center_` (= mean_) để Solver/Detector (vốn dùng center_/scale_ của
    RobustScaler) dùng được mà không phải sửa."""

    @property
    def center_(self):
        return self.mean_


class _SingleSeriesSegLoader(object):
    NAME = None

    def _read(self, data_path):
        """-> (train (T, C), test (T2, C), test_label (T2,)), chưa scale. Lớp con phải cài đặt."""
        raise NotImplementedError

    def __init__(self, data_path, win_size, step, mode="train", val_ratio=0.2, holdout_val=True,
                 load_test=False, sets=None):
        if mode not in ("train", "val"):
            raise ValueError(f"mode phải là 'train' hoặc 'val', nhận '{mode}'")
        if not 0.0 < val_ratio < 1.0:
            raise ValueError(f"val_ratio phải trong (0, 1), nhận {val_ratio}")
        if sets:
            print(f"[WARN] {self.NAME} chỉ có một tập, bỏ qua --sets {list(sets)}")
        self.mode, self.step, self.win_size = mode, step, win_size
        self.val_ratio, self.holdout_val = val_ratio, holdout_val
        self.scaler = _StdScaler()

        arr, test_x, test_y = self._read(data_path)
        name = self.NAME
        arr = np.asarray(arr, dtype=np.float64)
        if arr.ndim != 2:
            raise ValueError(f"{name}: cần shape (T, C), nhận {arr.shape}")
        if not np.isfinite(arr).all():
            raise ValueError(f"{name} train chứa NaN/Inf; hãy làm sạch dữ liệu trước khi train")
        n = len(arr)
        if n < win_size:
            raise ValueError(f"{name} train chỉ có {n} steps < win_size={win_size}")

        val_start = int(n * (1.0 - val_ratio))
        if holdout_val:
            if val_start < win_size or n - val_start < win_size:
                print(f"[WARN] {name} ({n} steps) quá ngắn để tách validation với "
                      f"win_size={win_size}: dùng toàn bộ cho train, không có validation.")
                train_raw, val_raw = arr, arr[:0]
            else:
                train_raw, val_raw = arr[:val_start], arr[val_start:]
        else:
            train_raw, val_raw = arr, arr[val_start:]

        self.n_features = train_raw.shape[1]
        self.set_names = [name]
        self.scaler.fit(train_raw)
        self.train_lengths = [len(train_raw)]
        self.train = self.scaler.transform(train_raw)
        self.raw_val_segments = [val_raw] if len(val_raw) >= win_size else []       # chưa scale, dùng để calibrate
        self.val = (self.scaler.transform(val_raw) if len(val_raw) > 0
                    else np.zeros((0, self.n_features), dtype=np.float32))
        self.val_lengths = [len(self.val)] if len(self.val) > 0 else []
        self.train_starts = _window_starts(self.train_lengths, win_size, step)
        self.val_starts = _window_starts(self.val_lengths, win_size, step)

        self.test_sets = []
        if load_test:
            x = np.asarray(test_x, dtype=np.float64)
            y = np.asarray(test_y).reshape(-1)
            if x.ndim != 2 or x.shape[1] != self.n_features:
                raise ValueError(f"{name} test: cần shape (T, {self.n_features}), nhận {x.shape}")
            if len(y) != len(x):
                raise ValueError(f"{name}: test có {len(x)} steps nhưng label có {len(y)}")
            if not np.isfinite(x).all():
                raise ValueError(f"{name} test chứa NaN/Inf")
            if len(x) < win_size:
                print(f"[WARN] {name} test chỉ có {len(x)} steps < win_size={win_size}, bỏ qua.")
            else:
                self.test_sets.append((name, x, y.astype(int)))

        print("train sets:", dict(zip(self.set_names, self.train_lengths)))
        print("train:", self.train.shape, "| windows:", len(self.train_starts))
        print("val:", self.val.shape, "| windows:", len(self.val_starts), "| holdout:", holdout_val)
        if load_test:
            print("test sets:", {n: len(x) for n, x, _ in self.test_sets},
                  "| ratio_1:", {n: round(float(np.mean(y == 1)), 4) for n, _, y in self.test_sets})

    def __len__(self):
        return len(self.train_starts) if self.mode == "train" else len(self.val_starts)

    def __getitem__(self, index):
        if self.mode == "train":
            s = self.train_starts[index]
            x = self.train[s:s + self.win_size]
        else:
            s = self.val_starts[index]
            x = self.val[s:s + self.win_size]
        return np.float32(x), np.zeros_like(x, dtype=np.float32)   # Không cần label khi train/val


class _NpyPrefixSegLoader(_SingleSeriesSegLoader):
    """File {PREFIX}_train.npy, {PREFIX}_test.npy, {PREFIX}_test_label.npy (MSL, SMAP, SMD, 2DGesture)."""
    PREFIX = None

    def _read(self, data_path):
        f = lambda suffix: np.load(data_path + f"/{self.PREFIX}_{suffix}.npy")
        return f("train"), f("test"), f("test_label")


class MSLSegLoader(_NpyPrefixSegLoader):
    NAME, PREFIX = "MSL", "MSL"


class SMAPSegLoader(_NpyPrefixSegLoader):
    NAME, PREFIX = "SMAP", "SMAP"


class SMDSegLoader(_NpyPrefixSegLoader):
    NAME, PREFIX = "SMD", "SMD"


class Gesture2DSegLoader(_NpyPrefixSegLoader):
    NAME, PREFIX = "2DGesture", "2DGesture"


class PSMSegLoader(_SingleSeriesSegLoader):
    """Đọc y hệt bản gốc: train.csv / test.csv / test_label.csv, bỏ cột đầu (index), NaN -> 0."""
    NAME = "PSM"

    def _read(self, data_path):
        import pandas as pd
        data = np.nan_to_num(pd.read_csv(data_path + '/train.csv').values[:, 1:])
        test_data = np.nan_to_num(pd.read_csv(data_path + '/test.csv').values[:, 1:])
        labels = pd.read_csv(data_path + '/test_label.csv').values[:, 1:]
        return data, test_data, labels.reshape(-1)


class SWaTSegLoader(_SingleSeriesSegLoader):
    """Đọc y hệt bản gốc: swat_train2.csv (bỏ cột cuối), swat2.csv (cột cuối là nhãn)."""
    NAME = "SWaT"

    def _read(self, data_path):
        import pandas as pd
        data = pd.read_csv(data_path + '/swat_train2.csv').values[:, :-1]
        test_raw = pd.read_csv(data_path + '/swat2.csv').values
        return data, test_raw[:, :-1], test_raw[:, -1]


TABULAR_LOADERS = {
    "PSM": PSMSegLoader,
    "MSL": MSLSegLoader,
    "SMAP": SMAPSegLoader,
    "SMD": SMDSegLoader,
    "SWaT": SWaTSegLoader,
    "2DGesture": Gesture2DSegLoader,
}


def get_loader_segment(data_path, batch_size, win_size=127, step=None, mode='train', dataset='ECG',
                       val_ratio=0.2, holdout_val=True, load_test=False, sampling_rate=100, sets=None):
    """step=None: ECG dùng 1 (như cũ), PTBXL dùng win_size//2 (step=1 trên PTB-XL cho hàng triệu window)."""
    if dataset == 'ECG':
        ds = ECGSegLoader(data_path, win_size, step or 1, mode, val_ratio=val_ratio,
                          holdout_val=holdout_val, load_test=load_test, sets=sets)
    elif dataset == 'PTBXL':      # train thẳng trên PTB-XL (12 kênh, chỉ bản ghi NORM), xem ptbxl_loader.py
        from data_factory.ptbxl_loader import PTBXLSegLoader
        ds = PTBXLSegLoader(data_path, win_size, step or max(1, win_size // 2), mode,
                            sampling_rate=sampling_rate, load_test=load_test)
    elif dataset in TABULAR_LOADERS:       # PSM / MSL / SMAP / SMD / SWaT / 2DGesture
        ds = TABULAR_LOADERS[dataset](data_path, win_size, step or 1, mode, val_ratio=val_ratio,
                                      holdout_val=holdout_val, load_test=load_test, sets=sets)
    else:
        raise ValueError(f"dataset phải thuộc {['ECG', 'PTBXL'] + list(TABULAR_LOADERS)}, nhận '{dataset}'")

    return DataLoader(dataset=ds,
                      batch_size=batch_size,
                      shuffle=(mode == 'train'),
                      num_workers=0)