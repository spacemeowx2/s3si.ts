"""Multi-task screen-context + top-HUD offset model (Track 1).

Single lightweight MobileNetV3-Small that replaces both
``context_mnv3l_512.onnx`` (6-class context) and ``hud11n_960.onnx`` (one-shot
HUD offset calibration).

Input contract is identical to the old context model, so Deno preprocessing
stays byte-for-byte the same: BGR frame -> 512x288, RGB, ImageNet mean/std.

Outputs:

* ``logits``  ``[B, 6]`` classes ``hud, map_open, finish_banner, result_screen,
  menu, other``
* ``offset``  ``[B, 2]`` top-HUD translation ``(dx, dy)`` in nominal 1920x1080
  pixels.  The head is ``tanh``-bounded to ``[-80, 80] x [-60, 60]``.

The offset head is only supervised on ``hud`` frames that carry a teacher label
(``data_context/hud_offsets.json``) and were drawn with the *pure translation*
augmentation, where the ground-truth translation is exactly known.  All other
draws use the full colour/layout augmentation and set ``offset_valid = False``.

Two details matter for the offset head to work at all (both measured):

* The head reads a *spatial* stride-8 feature map cropped to the HUD icon
  window, not the global-pooled embedding (which is translation invariant) and
  not the stride-32 map (one cell = 120 nominal px, wider than two icons).
* Supervision uses the per-recording median teacher offset.  Per-frame teacher
  labels jump by +/-3..6 px with no temporal structure even though a recording
  has one fixed HUD, so frame labels are noise-dominated.

Frames are preloaded into RAM once (~0.9 GB for train+val), which cuts an epoch
from ~1.5 min of disk reads to ~5 s end-to-end on an RTX 4060.

    python train_context_small.py --epochs 45 --batch 32

Writes ``models/context_mnv3s_512.pt`` and ``models/context_small_train.json``.
"""
from __future__ import annotations

import argparse
import json
import random
import time
from pathlib import Path

import cv2
import numpy as np
import torch
import torch.nn as nn
from torch.utils.data import DataLoader, Dataset, WeightedRandomSampler
from torchvision.models import MobileNet_V3_Small_Weights, mobilenet_v3_small

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data_context"
MODELS = ROOT / "models"
CLASSES = ["hud", "map_open", "finish_banner", "result_screen", "menu", "other"]
CLS_TO_IDX = {c: i for i, c in enumerate(CLASSES)}
SIZE = (512, 288)  # w, h
NOMINAL = (1920.0, 1080.0)
OFFSET_SCALE = (80.0, 60.0)  # nominal px, also the tanh bound
MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)
PIXEL_PER_NOMINAL = SIZE[0] / NOMINAL[0]  # 512/1920 == 288/1080


def seed_all(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    torch.cuda.manual_seed_all(seed)


def load_manifest(split: str) -> list[dict]:
    rows = []
    for line in (DATA / "manifest.jsonl").read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if row["split"] == split:
            rows.append(row)
    return rows


def load_offsets(path: Path) -> dict[str, dict]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    return payload.get("frames", {})


def record_median_targets(rows: list[dict], offsets: dict[str, dict]
                          ) -> dict[str, tuple[float, float]]:
    """Per-recording median teacher offset, the denoised training target.

    A recording has one fixed HUD layout, yet the per-frame teacher label moves
    by +/-3..6 px from frame to frame with no temporal structure: that spread is
    detector noise, not geometry.  Supervising the head on per-frame labels makes
    it fit the noise, so training uses the per-recording median instead.
    """
    by_match: dict[str, list[tuple[int, int]]] = {}
    for row in rows:
        teacher = offsets.get(row["id"])
        if teacher is None:
            continue
        by_match.setdefault(str(row.get("match")), []).append(
            (teacher["dx"], teacher["dy"]))
    median = {match: (round(float(np.median([p[0] for p in vals])), 3),
                      round(float(np.median([p[1] for p in vals])), 3))
              for match, vals in by_match.items()}
    print("record median teacher offsets:", median)
    return {row["id"]: median[str(row.get("match"))]
            for row in rows if row["id"] in offsets
            and str(row.get("match")) in median}


# ---------------------------------------------------------------- augmentation
def _hue(img: np.ndarray, shift: int, sat: float, val: float) -> np.ndarray:
    """HSV jitter in uint8 space (float round-trip cost 7 ms/frame)."""
    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    h = hsv[:, :, 0].astype(np.int16)
    h += shift
    h %= 180
    hsv[:, :, 0] = h.astype(np.uint8)
    hsv[:, :, 1] = cv2.convertScaleAbs(hsv[:, :, 1], alpha=sat)
    hsv[:, :, 2] = cv2.convertScaleAbs(hsv[:, :, 2], alpha=val)
    return cv2.cvtColor(hsv, cv2.COLOR_HSV2BGR)


def _layout(img: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    h, w = img.shape[:2]
    s = rng.uniform(0.78, 1.0)
    ang = rng.uniform(-1.5, 1.5)
    M = cv2.getRotationMatrix2D((w / 2, h / 2), ang, s)
    M[0, 2] += rng.uniform(-0.055, 0.055) * w
    M[1, 2] += rng.uniform(-0.055, 0.055) * h
    return cv2.warpAffine(img, M, (w, h), borderValue=(114, 114, 114))


def _letterbox(img: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    h, w = img.shape[:2]
    mode = rng.integers(0, 3)
    if mode == 0:
        return img
    if mode == 1:  # tall capture / pillarbox
        pad = int(rng.uniform(0.03, 0.22) * w)
        out = np.full((h, w + 2 * pad, 3), 114, np.uint8)
        out[:, pad:pad + w] = img
        return out
    pad = int(rng.uniform(0.03, 0.18) * h)  # wide capture / letterbox
    out = np.full((h + 2 * pad, w, 3), 114, np.uint8)
    out[pad:pad + h, :] = img
    return out


def _crop(img: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    h, w = img.shape[:2]
    cw = int(w * rng.uniform(0.82, 1.0))
    ch = int(h * rng.uniform(0.82, 1.0))
    x = int(rng.integers(0, w - cw + 1))
    y = int(rng.integers(0, h - ch + 1))
    return img[y:y + ch, x:x + cw]


def _photo_finish(img: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    if rng.random() < 0.9:
        img = _hue(img, int(rng.integers(-90, 91)), rng.uniform(0.65, 1.35),
                   rng.uniform(0.75, 1.25))
    if rng.random() < 0.35:
        sigma = rng.uniform(0.3, 1.4)
        img = cv2.GaussianBlur(img, (0, 0), sigma)
    if rng.random() < 0.35:
        noise = np.empty(img.shape, np.float32)
        cv2.randn(noise, 0.0, rng.uniform(2.0, 9.0))
        img = np.clip(img.astype(np.float32) + noise, 0, 255).astype(np.uint8)
    return img


def augment(img: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """Full geometry augmentation (offset target becomes invalid)."""
    img = _crop(img, rng)
    img = _letterbox(img, rng)
    img = _layout(img, rng)
    img = cv2.resize(img, SIZE, interpolation=cv2.INTER_AREA)
    return _photo_finish(img, rng)


def translate_augment(img: np.ndarray, rng: np.random.Generator,
                      max_dx: float = 48.0, max_dy: float = 32.0
                      ) -> tuple[np.ndarray, float, float]:
    """Pure translation in nominal 1920x1080 px, no crop/scale/rotate.

    Returns the translated image plus the exact nominal translation applied, so
    the offset target is ``teacher + (tx, ty)``.

    The border is edge-replicated rather than flat grey: a hard grey strip is
    an artificial cue the head can latch onto instead of the icon geometry
    (measured: zero correlation with real offsets when it was grey).
    """
    tx = float(rng.uniform(-max_dx, max_dx))
    ty = float(rng.uniform(-max_dy, max_dy))
    M = np.float32([[1.0, 0.0, tx * PIXEL_PER_NOMINAL],
                    [0.0, 1.0, ty * PIXEL_PER_NOMINAL]])
    img = cv2.warpAffine(img, M, (SIZE[0], SIZE[1]),
                         flags=cv2.INTER_LINEAR,
                         borderMode=cv2.BORDER_REPLICATE)
    img = _photo_finish(img, rng)
    return img, tx, ty


MEAN_T = torch.from_numpy(MEAN).view(1, 3, 1, 1)
STD_T = torch.from_numpy(STD).view(1, 3, 1, 1)


def to_tensor(img: np.ndarray) -> torch.Tensor:
    """BGR uint8 HWC -> RGB uint8 CHW.

    Colour normalisation runs on the GPU in ``normalize_batch``; packing uint8
    (0.2 ms) instead of float32 (3 ms) keeps the loader off the CPU critical
    path.
    """
    return torch.from_numpy(np.ascontiguousarray(img[:, :, ::-1].transpose(2, 0, 1)))


def normalize_batch(x: torch.Tensor, device: torch.device) -> torch.Tensor:
    """uint8 RGB CHW -> ImageNet-normalised float32 on ``device``."""
    x = x.to(device, non_blocking=True).float().div_(255.0)
    return x.sub_(MEAN_T.to(device)).div_(STD_T.to(device))


class ContextOffsetData(Dataset):
    """Manifest rows with the 512x288 frames preloaded into RAM.

    The dataset is ~2k frames, so the whole resized BGR cache is <1 GB.  Every
    ``__getitem__`` works on a private copy, which keeps the cache immutable
    while removing the per-epoch disk reads that dominated training time.

    ``targets`` maps ``id`` -> ``(dx, dy)`` used for offset supervision.  The
    teacher labels carry +/-3..6 px of per-frame detector noise on a HUD that is
    fixed within a recording, so training uses the per-recording median (see
    ``record_median_targets``).  Evaluation always passes the raw per-frame
    labels, which is the honest number to report.
    """

    def __init__(self, rows: list[dict], train: bool,
                 offsets: dict[str, dict], seed: int = 0,
                 translate_prob: float = 0.5,
                 targets: dict[str, tuple[float, float]] | None = None) -> None:
        self.rows = rows
        self.train = train
        self.offsets = offsets
        self.seed = seed
        self.translate_prob = translate_prob
        if targets is None:
            targets = {rid: (o["dx"], o["dy"]) for rid, o in offsets.items()}
        self.targets = targets
        self.frames: list[np.ndarray] = []
        for row in rows:
            img = cv2.imread(str(DATA / row["path"]))
            if img is None:
                img = np.full((SIZE[1], SIZE[0], 3), 114, np.uint8)
            elif img.shape[1] != SIZE[0] or img.shape[0] != SIZE[1]:
                img = cv2.resize(img, SIZE, interpolation=cv2.INTER_AREA)
            img = np.ascontiguousarray(img)
            img.setflags(write=False)
            self.frames.append(img)
        cache_mb = sum(f.nbytes for f in self.frames) / 1e6
        print(f"  preloaded {len(self.frames)} frames "
              f"({cache_mb:.0f} MB BGR cache)")

    def __len__(self) -> int:
        return len(self.rows)

    def __getitem__(self, i: int):
        row = self.rows[i]
        img = self.frames[i].copy()
        target = self.targets.get(row["id"])
        off = np.zeros(2, np.float32)
        valid = 0.0

        if not self.train:
            if target is not None:
                off = np.array(target, np.float32)
                valid = 1.0
        else:
            rng = np.random.default_rng(
                self.seed + i * 100003 + random.randrange(1 << 30))
            use_translation = target is not None and rng.random() < self.translate_prob
            if use_translation:
                img, tx, ty = translate_augment(img, rng)
                off = np.array([target[0] + tx, target[1] + ty], np.float32)
                valid = 1.0
            else:
                img = augment(img, rng)

        return (to_tensor(img), CLS_TO_IDX[row["cls"]],
                torch.from_numpy(off), torch.tensor(valid, dtype=torch.float32))


# ----------------------------------------------------------------------- model
# The classifier head is global-pooled, hence translation invariant.  The
# offset head must be the opposite, so it reads a *spatial* feature map and
# crops it to the window that contains the HUD icon row at any allowed shift.
# Three taps are supported:
#
# * ``"8"`` (default): stride-8 stage, [B, 24, 36, 64], one cell = 30 nominal
#   px.  Window rows 0..5 / cols 16..48 covers nominal y 0..150, x 480..1440:
#   exactly where the eight icons can be for any offset in +/-80/60 px.
# * ``"16"``: stride-16 stage, [B, 48, 18, 32], one cell = 60 nominal px.
# * ``"32"``: final stride-32 map, [B, 576, 9, 16], one cell = 120 nominal px.
#
# A stride-32 cell is as wide as two adjacent icons, so the head cannot see the
# geometry at all: measured synthetic-shift MAE was ~13 px (zero baseline ~10)
# and output had no correlation to the teacher.  Stride 8 is the first tap that
# resolves the icons, and cropping to the icon window stops background content
# from injecting +/-4 px of frame-dependent noise.
FEAT_ROWS = SIZE[1] // 32  # 9
FEAT_COLS = SIZE[0] // 32  # 16
BAND_ROWS = 3
BAND_BOTTLENECK = 32
TAP16_SPLIT = 8            # features[:8] -> 48 ch at stride 16
TAP16_ROWS = 4
TAP16_COLS = SIZE[0] // 16  # 32
TAP16_CH = 48
TAP8_SPLIT = 4             # features[:4] -> 24 ch at stride 8
TAP8_CH = 24
TAP8_R0, TAP8_R1 = 0, 5    # nominal y 0..150
TAP8_C0, TAP8_C1 = 16, 48  # nominal x 480..1440
# The pure-translation augmentation fills at most 48 nominal px (~13 input px)
# at each side with a replicated strip.  That strip is a cheating cue: the head
# learns "strip width = shift" and then has no idea what to do on real frames,
# which have no strip.  Dropping the outermost cell on each side hides it; the
# HUD icons start at nominal x=580 (~155 input px).  The stride-8 window starts
# far inside the frame, so it never sees the strip at all.
EDGE_COLS = 1
TAP_GEOMETRY = {
    "8": dict(split=TAP8_SPLIT, ch=TAP8_CH, band=(TAP8_R0, TAP8_R1, TAP8_C0, TAP8_C1)),
    "16": dict(split=TAP16_SPLIT, ch=TAP16_CH,
               band=(0, TAP16_ROWS, EDGE_COLS, TAP16_COLS - EDGE_COLS)),
    "32": dict(split=None, ch=576,
               band=(0, BAND_ROWS, EDGE_COLS, FEAT_COLS - EDGE_COLS)),
}


class MultiTaskMobileNetV3Small(nn.Module):
    """MobileNetV3-Small with a 6-way head and a bounded offset head.

    The context head is translation invariant (global average pool), as a
    screen-type classifier should be.  The offset head is the opposite: it
    consumes a *spatial* feature map cropped to the HUD icon window so the
    (x, y) position of the icons is preserved, projects it with a 1x1
    bottleneck and regresses the translation with a small MLP.
    """

    def __init__(self, num_classes: int = len(CLASSES),
                 pretrained: bool = True, offset_tap: str = "8") -> None:
        super().__init__()
        if offset_tap not in TAP_GEOMETRY:
            raise ValueError(f"offset_tap must be one of {list(TAP_GEOMETRY)}, "
                             f"got {offset_tap}")
        geom = TAP_GEOMETRY[offset_tap]
        weights = MobileNet_V3_Small_Weights.DEFAULT if pretrained else None
        base = mobilenet_v3_small(weights=weights)
        blocks = list(base.features)
        split = geom["split"] if geom["split"] is not None else len(blocks)
        self.slice_blocks = nn.Sequential(*blocks[:split])
        self.deep_blocks = nn.Sequential(*blocks[split:])
        self.avgpool = base.avgpool
        self.classifier = base.classifier
        feat = self.classifier[0].in_features  # 576
        self.classifier[3] = nn.Linear(self.classifier[3].in_features, num_classes)
        self.offset_tap = offset_tap
        self.band = tuple(geom["band"])
        bottleneck = 16 if offset_tap != "32" else BAND_BOTTLENECK
        r0, r1, c0, c1 = self.band
        self.offset_head = nn.Sequential(
            nn.Conv2d(int(geom["ch"]), bottleneck, kernel_size=1),
            nn.Hardswish(),
            nn.Flatten(),
            nn.Linear(bottleneck * (r1 - r0) * (c1 - c0), 64),
            nn.Hardswish(),
            nn.Dropout(0.1),
            nn.Linear(64, 2),
        )
        # Most HUD frames sit at (0, 0); start from that prior so the first
        # epochs do not waste capacity un-learning random head weights.
        nn.init.zeros_(self.offset_head[-1].weight)
        nn.init.zeros_(self.offset_head[-1].bias)
        self.register_buffer("offset_scale", torch.tensor(OFFSET_SCALE))

    def arch(self) -> dict:
        return {"name": "multitask_mnv3s_512", "offset_tap": self.offset_tap,
                "offset_band": list(self.band),
                "num_classes": len(self.classifier[-1].bias)}

    def forward(self, x: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        tap = self.slice_blocks(x)        # stride 8, 16 or 32 depending on tap
        feat_map = self.deep_blocks(tap)  # [B, 576, 9, 16] at 512x288
        if feat_map.shape[2:] != (FEAT_ROWS, FEAT_COLS):
            raise ValueError(
                f"expected feature map {(FEAT_ROWS, FEAT_COLS)} for a "
                f"{SIZE[1]}x{SIZE[0]} input, got {tuple(feat_map.shape[2:])}")
        logits = self.classifier(torch.flatten(self.avgpool(feat_map), 1))
        r0, r1, c0, c1 = self.band
        top_feat = tap[:, :, r0:r1, c0:c1]
        offset = torch.tanh(self.offset_head(top_feat)) * self.offset_scale
        return logits, offset


# ------------------------------------------------------------------ evaluation
@torch.no_grad()
def evaluate(model: nn.Module, loader: DataLoader, device: torch.device) -> dict:
    model.eval()
    ys, ps = [], []
    preds, gts, valids = [], [], []
    for x, y, off, valid in loader:
        logits, pred_off = model(normalize_batch(x, device))
        ps.append(logits.argmax(1).cpu().numpy())
        ys.append(y.numpy())
        preds.append(pred_off.cpu().numpy())
        gts.append(off.numpy())
        valids.append(valid.numpy())
    y = np.concatenate(ys)
    p = np.concatenate(ps)
    acc = float((y == p).mean())
    f1s = []
    per = {}
    for k, c in enumerate(CLASSES):
        tp = int(((p == k) & (y == k)).sum())
        fp = int(((p == k) & (y != k)).sum())
        fn = int(((p != k) & (y == k)).sum())
        prec = tp / (tp + fp) if tp + fp else 0.0
        rec = tp / (tp + fn) if tp + fn else 0.0
        f1 = 2 * prec * rec / (prec + rec) if prec + rec else 0.0
        f1s.append(f1)
        per[c] = {"tp": tp, "fp": fp, "fn": fn, "precision": prec,
                  "recall": rec, "f1": f1, "support": int((y == k).sum())}

    pred = np.concatenate(preds)
    gt = np.concatenate(gts)
    mask = np.concatenate(valids) > 0.5
    if mask.any():
        err = np.abs(pred[mask] - gt[mask])
        corr = {}
        for k, axis in enumerate(("x", "y")):
            if pred[mask][:, k].std() > 1e-6 and gt[mask][:, k].std() > 1e-6:
                corr[axis] = float(np.corrcoef(pred[mask][:, k], gt[mask][:, k])[0, 1])
            else:
                corr[axis] = None
        offset = {"frames": int(mask.sum()),
                  "mae_px": float(err.mean()),
                  "mae_x_px": float(err[:, 0].mean()),
                  "mae_y_px": float(err[:, 1].mean()),
                  "zero_baseline_px": float(np.abs(gt[mask]).mean()),
                  "pred_std": [float(pred[mask][:, 0].std()),
                               float(pred[mask][:, 1].std())],
                  "corr": corr,
                  "p90_px": float(np.percentile(err, 90))}
    else:
        offset = {"frames": 0, "mae_px": None, "mae_x_px": None,
                  "mae_y_px": None, "p90_px": None}
    return {"accuracy": acc, "macro_f1": float(np.mean(f1s)),
            "macro_f1_5": float(np.mean(f1s[:5])), "per_class": per,
            "offset": offset}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--epochs", type=int, default=45)
    ap.add_argument("--batch", type=int, default=32)
    ap.add_argument("--lr", type=float, default=5e-4)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--translate-prob", type=float, default=0.5)
    ap.add_argument("--offset-tap", choices=["8", "16", "32"], default="8")
    ap.add_argument("--offset-target", choices=["record_median", "frame"],
                    default="record_median")
    ap.add_argument("--offsets", type=Path, default=DATA / "hud_offsets.json")
    ap.add_argument("--out", type=Path, default=MODELS / "context_mnv3s_512.pt")
    args = ap.parse_args()

    seed_all(args.seed)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    if device.type == "cuda":
        torch.backends.cudnn.benchmark = True
    train_rows = load_manifest("train")
    val_rows = load_manifest("val")
    if not train_rows:
        raise SystemExit("no train rows; run build_context_dataset.py first")
    if not args.offsets.exists():
        raise SystemExit(f"missing {args.offsets}; run label_hud_offsets.py first")
    offsets = load_offsets(args.offsets)
    print(f"train {len(train_rows)} val {len(val_rows)} device {device} "
          f"offset labels {len(offsets)}")

    counts = np.zeros(len(CLASSES), int)
    for r in train_rows:
        counts[CLS_TO_IDX[r["cls"]]] += 1
    weights = 1.0 / np.maximum(counts, 1) ** 0.5
    sample_w = [float(weights[CLS_TO_IDX[r["cls"]]]) for r in train_rows]
    sampler = WeightedRandomSampler(sample_w, num_samples=len(train_rows),
                                    replacement=True)

    if args.offset_target == "record_median":
        train_targets = record_median_targets(train_rows, offsets)
    else:
        train_targets = None
    train_ds = ContextOffsetData(train_rows, train=True, offsets=offsets,
                                 seed=args.seed,
                                 translate_prob=args.translate_prob,
                                 targets=train_targets)
    val_ds = ContextOffsetData(val_rows, train=False, offsets=offsets)
    train_loader = DataLoader(train_ds, batch_size=args.batch, sampler=sampler,
                              num_workers=args.workers, drop_last=True,
                              pin_memory=device.type == "cuda",
                              persistent_workers=args.workers > 0)
    val_loader = DataLoader(val_ds, batch_size=args.batch, shuffle=False,
                            num_workers=args.workers,
                            pin_memory=device.type == "cuda",
                            persistent_workers=args.workers > 0)

    model = MultiTaskMobileNetV3Small(pretrained=True, offset_tap=args.offset_tap).to(device)
    print(f"offset tap {args.offset_tap}  params "
          f"{sum(p.numel() for p in model.parameters()) / 1e6:.2f}M")
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=args.epochs)
    ce = nn.CrossEntropyLoss(label_smoothing=0.05)
    smooth = nn.SmoothL1Loss(reduction="mean")
    scale = torch.tensor(OFFSET_SCALE, device=device)

    best_f1 = -1.0
    best_mae = float("inf")
    history = []
    args.out.parent.mkdir(parents=True, exist_ok=True)
    for epoch in range(args.epochs):
        t_epoch = time.perf_counter()
        model.train()
        total, correct, loss_sum, ce_sum = 0, 0, 0.0, 0.0
        valid_count = 0
        train_off_abs = 0.0
        for x, y, off, valid in train_loader:
            x = normalize_batch(x, device)
            y = y.to(device)
            off, valid = off.to(device), valid.to(device)
            opt.zero_grad(set_to_none=True)
            logits, pred_off = model(x)
            cls_loss = ce(logits, y)
            loss = cls_loss
            mask = valid > 0.5
            if mask.any():
                off_loss = smooth(pred_off[mask] / scale, off[mask] / scale)
                loss = loss + off_loss
                valid_count += int(mask.sum())
                train_off_abs += float((pred_off[mask] - off[mask]).abs().sum())
            loss.backward()
            opt.step()
            loss_sum += float(loss.item()) * len(y)
            ce_sum += float(cls_loss.item()) * len(y)
            correct += int((logits.argmax(1) == y).sum())
            total += len(y)
        sched.step()

        val = evaluate(model, val_loader, device) if val_rows else {
            "accuracy": 0.0, "macro_f1": 0.0, "macro_f1_5": 0.0,
            "offset": {"frames": 0, "mae_px": None}}
        val_mae = val["offset"]["mae_px"]
        row = {"epoch": epoch + 1, "loss": loss_sum / max(1, total),
               "ce_loss": ce_sum / max(1, total),
               "offset_draws": valid_count,
               "train_offset_mae_px": (train_off_abs / (2 * valid_count)
                                       if valid_count else None),
               "train_acc": correct / max(1, total), "val_acc": val["accuracy"],
               "val_macro_f1_5": val["macro_f1_5"],
               "val_macro_f1_all6": val["macro_f1"],
               "val_offset_mae_px": val_mae,
               "val_offset_zero_baseline_px": val["offset"].get("zero_baseline_px"),
               "val_offset_corr": val["offset"].get("corr"),
               "val_offset_frames": val["offset"]["frames"],
               "seconds": round(time.perf_counter() - t_epoch, 2)}
        history.append(row)
        print(json.dumps(row))

        # Classification saturates within a few epochs; keep the best joint
        # checkpoint instead of freezing on the first epoch that hits peak F1.
        f1_ok = val["macro_f1_5"] >= best_f1 - 0.005
        mae_better = val_mae is not None and val_mae < best_mae - 1e-3
        if (val["macro_f1_5"] > best_f1 + 1e-6 and not mae_better) or (f1_ok and mae_better):
            best_f1 = max(best_f1, val["macro_f1_5"])
            if val_mae is not None:
                best_mae = val_mae
            torch.save({"model": model.state_dict(), "classes": CLASSES,
                        "size": SIZE, "offset_scale": list(OFFSET_SCALE),
                        "arch": model.arch(),
                        "epoch": epoch + 1, "val": val,
                        "val_offset_mae_px": val_mae}, args.out)

    try:
        ckpt_display = str(args.out.relative_to(ROOT.parent.parent)).replace("\\", "/")
    except ValueError:
        ckpt_display = str(args.out)
    payload = {"train_frames": len(train_rows), "val_frames": len(val_rows),
               "offset_labels": len(offsets),
               "arch": model.arch(),
               "class_counts": {c: int(counts[i]) for i, c in enumerate(CLASSES)},
               "best_val_macro_f1_5": best_f1,
               "best_val_offset_mae_px": best_mae,
               "history": history,
               "checkpoint": ckpt_display}
    (MODELS / "context_small_train.json").write_text(
        json.dumps(payload, indent=2), encoding="utf-8")
    print("best f1", best_f1, "offset mae", best_mae, "->", args.out)


if __name__ == "__main__":
    main()
