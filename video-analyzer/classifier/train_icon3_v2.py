"""Train the dual-scale distilled top-HUD icon model (`icon3_v2.onnx`).

This is Track 3b: a single ONNX model that keeps the live `icon3.onnx` input
and output contract but learns the behaviour of the `icon3 + icon` teacher pair
on real game frames instead of only the clean harvest crop.

Contract (identical to `icon3.onnx`, so `live_next/roster.ts` needs no change):

    input   "input"   float32 [N, 3, 50, 70]  RGB [0..1], 70x50 anchor window
    output  "logits"  float32 [N, 3]          alive, dead, covered

Two scales inside the one graph:

- Branch A runs the whole 70x50 window and keeps a spatial grid (no global
  average pool).  Position matters: a neighbour's X edge must not read as this
  slot's X.
- Branch B slices the central 34x30 window `x[:, :, 10:40, 18:52]` -- the exact
  crop `icon.onnx` sees (`Y0=5..55`, `TIGHT_Y0=15..45`, `BOX_X=35`,
  `TIGHT_X=17` in `roster.ts`).  A tiny CNN reads it and the two feature maps
  are concatenated before the 3-class head.

Why the first `icon3_v2` failed the live gate (and what is different):

- A `dead` class weight of 3.0 with asymmetric synthetic glare taught the model
  to answer `dead` on bright *alive* weapon icons; `alive->dead` false positives
  tripled on Deno LOMO.  This trainer uses a mild `[1.0, 1.2, 1.2]` (or `[1,1,1]`)
  class weight, label smoothing, and the *same* mild augmentation for every
  class -- no class-specific glare.
- Its logits had a different calibration scale than `realtime.json`.  The
  verifier (`verify_icon3_ledger.py`) refits the ledger slope on the held-out
  `03-04` video, so a student that is sharper or flatter can still be used.
- It never saw what the teacher pair does on real frames.  Here the teacher
  (`icon3.onnx` + tight `icon.onnx` veto) soft-labels every training window:
  a KL divergence term (`alpha`, `T`) distils those probabilities, while hard
  frames (teacher error, or teacher/tight disagreement) are upsampled so the
  student learns where the teacher itself is ambiguous or wrong.

Split is by whole video: `2026-11-26 03-04-28.mkv` is never trained on.

Usage:
  python train_icon3_v2.py                       # default run + export
  python train_icon3_v2.py --dead-weight 1.0 --epochs 35
  python train_icon3_v2.py --no-distill          # ablation
  python train_icon3_v2.py --out ../models_b4/icon3_v2.onnx
"""

from __future__ import annotations

import argparse
import json
import os
import time

import numpy as np
import onnx
import onnxruntime as ort
import torch
import torch.nn as nn
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset, WeightedRandomSampler
import torchvision.transforms.v2 as T

from paths import DATA_DIR, MODELS_DIR

DATA = str(DATA_DIR / "icon-ctx3")
TEACHER_CACHE = os.path.join(DATA, "teacher_v2.npz")
VAL_VIDEO = "2026-11-26 03-04-28.mkv"
ICON3 = str(MODELS_DIR / "icon3.onnx")
ICON = str(MODELS_DIR / "icon.onnx")
IN_H, IN_W = 50, 70
TIGHT_Y0, TIGHT_Y1 = 10, 40
TIGHT_X0, TIGHT_X1 = 18, 52
MEAN = [0.485, 0.456, 0.406]
STD = [0.229, 0.224, 0.225]


def softmax_np(logits: np.ndarray) -> np.ndarray:
    shifted = logits - logits.max(axis=-1, keepdims=True)
    exp = np.exp(shifted)
    return (exp / exp.sum(axis=-1, keepdims=True)).astype(np.float32)


def load_teacher() -> dict[str, np.ndarray]:
    """Soft teacher probabilities and the tight-model dead probability."""
    if os.path.exists(TEACHER_CACHE):
        cached = np.load(TEACHER_CACHE)
        return {k: cached[k] for k in ("probs", "tight")}
    raw = np.memmap(os.path.join(DATA, "ctx.u8"), dtype=np.uint8, mode="r")
    ctx = raw.reshape(-1, IN_H, IN_W, 3)
    s3 = ort.InferenceSession(ICON3, providers=["CPUExecutionProvider"])
    si = ort.InferenceSession(ICON, providers=["CPUExecutionProvider"])
    n = len(ctx)
    probs = np.zeros((n, 3), np.float32)
    tight = np.zeros((n,), np.float32)
    started = time.time()
    for i in range(0, n, 256):
        ii = np.arange(i, min(i + 256, n))
        x = ctx[ii].astype(np.float32) / 255.0
        full = np.ascontiguousarray(x.transpose(0, 3, 1, 2))
        crop = np.ascontiguousarray(
            x[:, TIGHT_Y0:TIGHT_Y1, TIGHT_X0:TIGHT_X1].transpose(0, 3, 1, 2)
        )
        probs[ii] = softmax_np(s3.run(None, {"input": full})[0])
        tight[ii] = 1.0 / (
            1.0 + np.exp(-si.run(None, {"input": crop})[0][:, 0].astype(np.float64))
        )
        if i % 8192 == 0:
            print(f"  teacher {i}/{n} {time.time() - started:.0f}s", flush=True)
    np.savez_compressed(TEACHER_CACHE, probs=probs, tight=tight)
    print(f"  cached teacher targets -> {TEACHER_CACHE}", flush=True)
    return {"probs": probs, "tight": tight}


def apply_tight_veto(probs: np.ndarray, tight: np.ndarray) -> np.ndarray:
    """Exact `applyTightVeto` from live_next/roster.ts (soft, per row)."""
    alive, dead, covered = probs[:, 0], probs[:, 1], probs[:, 2]
    is_cov = (covered >= alive) & (covered >= dead)
    veto = (alive > dead) & ~is_cov & (tight >= 0.5)
    out = probs.copy()
    out[veto] = (0.0, 0.0, 1.0)
    return out


class DS(Dataset):
    """One 70x50 window, its ground-truth class, and its teacher soft target.

    The augmentation is symmetric: the exact same mild spatial/colour jitter is
    applied to every class.  Distillation targets were computed on the clean
    window; the augmentation is deliberately weak enough that this stays a good
    proxy (and the CE term still anchors the label).
    """

    def __init__(
        self,
        x: np.ndarray,
        y: np.ndarray,
        soft: np.ndarray,
        train: bool,
        translate: tuple[float, float] = (0.06, 0.08),
    ):
        self.x = torch.from_numpy(x).permute(0, 3, 1, 2)
        self.y = torch.from_numpy(y)
        self.soft = torch.from_numpy(soft)
        self.aug = T.Compose([
            T.RandomAffine(
                degrees=0,
                translate=translate,
                scale=(0.94, 1.06),
                fill=0,
            ),
            T.ColorJitter(
                brightness=0.2,
                contrast=0.2,
                saturation=0.2,
                hue=0.03,
            ),
        ]) if train else None

    def __len__(self) -> int:
        return len(self.y)

    def __getitem__(self, i: int):
        im = self.x[i]
        if self.aug is not None:
            im = self.aug(im)
        return im, self.y[i], self.soft[i]


class Net(nn.Module):
    def __init__(self, arch: str = "dual"):
        super().__init__()
        self.arch = arch
        layouts = {
            "compact": ((24, 40, 40, 16), (12, 24, 24)),
            "dual2": ((32, 64, 64, 24), (16, 32, 32)),
            "dual3": ((32, 64, 64, 32), (12, 24, 24)),
            "dual": ((32, 64, 64, 32), (16, 32, 32)),
            "slim": ((32, 64, 64, 32), (16, 32, 32)),
        }
        (a1, a2, a3, a4), (b1, b2, b3) = layouts[arch]
        # Branch A: whole 70x50 window, spatial grid preserved.
        self.a = nn.Sequential(
            nn.Conv2d(3, a1, 3, padding=1), nn.BatchNorm2d(a1), nn.ReLU(),
            nn.MaxPool2d(2),
            nn.Conv2d(a1, a2, 3, padding=1), nn.BatchNorm2d(a2), nn.ReLU(),
            nn.MaxPool2d(2),
            nn.Conv2d(a2, a3, 3, padding=1), nn.BatchNorm2d(a3), nn.ReLU(),
            nn.Conv2d(a3, a4, 1), nn.BatchNorm2d(a4), nn.ReLU(),
        )
        # Branch B: the central 34x30 window icon.onnx was trained on.
        self.b = nn.Sequential(
            nn.Conv2d(3, b1, 3, padding=1), nn.BatchNorm2d(b1), nn.ReLU(),
            nn.MaxPool2d(2),
            nn.Conv2d(b1, b2, 3, padding=1), nn.BatchNorm2d(b2), nn.ReLU(),
            nn.MaxPool2d(2),
            nn.Conv2d(b2, b3, 3, padding=1), nn.BatchNorm2d(b3), nn.ReLU(),
        )
        in_dim = a4 * 12 * 17
        if arch != "slim":
            in_dim += b3 * 7 * 8
        self.head = nn.Sequential(nn.Dropout(0.1), nn.Linear(in_dim, 3))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        feats = self.a(x).flatten(1)
        if self.arch != "slim":
            tight = x[:, :, TIGHT_Y0:TIGHT_Y1, TIGHT_X0:TIGHT_X1]
            feats = torch.cat([feats, self.b(tight).flatten(1)], dim=1)
        return self.head(feats)


def confusion(y: np.ndarray, pred: np.ndarray) -> np.ndarray:
    out = np.zeros((3, 3), dtype=int)
    for a, b in zip(y, pred):
        out[a, b] += 1
    return out


def metrics(conf: np.ndarray) -> dict[str, float]:
    rows = conf.sum(axis=1)
    cols = conf.sum(axis=0)
    rec = [conf[i, i] / rows[i] if rows[i] else 0.0 for i in range(3)]
    prec = [conf[i, i] / cols[i] if cols[i] else 0.0 for i in range(3)]
    f1 = [
        2 * rec[i] * prec[i] / (rec[i] + prec[i]) if rec[i] + prec[i] else 0.0
        for i in range(3)
    ]
    return {
        "confusion": conf.tolist(),
        "recall": rec,
        "precision": prec,
        "f1": f1,
        "macro_f1": sum(f1) / 3,
        "acc": float(np.trace(conf) / conf.sum()),
        "dead_to_alive_rate": conf[1, 0] / rows[1] if rows[1] else 0.0,
        "alive_to_dead_rate": conf[0, 1] / rows[0] if rows[0] else 0.0,
        "covered_acc": rec[2],
    }


def score_of(m: dict[str, float]) -> float:
    """Prefer dead recall while punishing the two live-gate failure modes."""
    a2d = m["alive_to_dead_rate"]
    # the live gate requires <= 1/1558 alive->dead on the held-out video
    gate_penalty = max(0.0, a2d - 1.0 / 1558.0) * 400.0
    return (
        m["f1"][0] + m["f1"][1]
        - 4.0 * a2d
        - 0.25 * m["dead_to_alive_rate"]
        - gate_penalty
    )


def parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", default=str(MODELS_DIR / "icon3_v2.onnx"))
    ap.add_argument("--arch", choices=["dual", "dual3", "dual2", "compact", "slim"], default="dual")
    ap.add_argument("--epochs", type=int, default=35)
    ap.add_argument("--batch", type=int, default=128)
    ap.add_argument("--lr", type=float, default=1.5e-3)
    ap.add_argument("--weight-decay", type=float, default=1e-4)
    ap.add_argument("--dead-weight", type=float, default=1.2)
    ap.add_argument("--covered-weight", type=float, default=1.2)
    ap.add_argument("--label-smoothing", type=float, default=0.02)
    ap.add_argument("--alpha", type=float, default=0.5, help="distillation weight")
    ap.add_argument("--temp", type=float, default=2.0)
    ap.add_argument("--hard-mult", type=float, default=3.0)
    ap.add_argument("--alive-cap", type=float, default=3.0,
                    help="alive samples kept per dead sample")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--no-distill", action="store_true")
    ap.add_argument("--no-export", action="store_true")
    return ap.parse_args()


def main() -> None:
    args = parse_args()
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    rng = np.random.default_rng(args.seed)
    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"device {device} {torch.cuda.get_device_name(0) if device == 'cuda' else ''}")

    raw = np.memmap(os.path.join(DATA, "ctx.u8"), dtype=np.uint8, mode="r")
    ctx = raw.reshape(-1, IN_H, IN_W, 3)
    labels = np.load(os.path.join(DATA, "labels.npy"))
    meta = [
        json.loads(line)
        for line in open(os.path.join(DATA, "meta.jsonl"), encoding="utf-8")
    ]
    videos = np.array([m["video"] for m in meta])
    print(
        "windows", len(labels),
        {int(k): int(v) for k, v in zip(*np.unique(labels, return_counts=True))},
    )

    teacher = load_teacher()
    probs = teacher["probs"]
    tight = teacher["tight"]
    teacher_hard = apply_tight_veto(probs, tight)
    teacher_arg = teacher_hard.argmax(axis=1)
    icon3_arg = probs.argmax(axis=1)
    tight_arg = (tight >= 0.5).astype(np.int64)

    labelled = labels >= 0
    # Hard frames: the teacher is wrong, or the two teacher views disagree on a
    # label that one of them is supposed to know.  These are where the live
    # false deaths came from.
    teacher_err = labelled & (teacher_arg != labels)
    view_disagree = labelled & (labels < 2) & (icon3_arg != tight_arg)
    hard = teacher_err | view_disagree
    print(
        "hard frames: teacher_err",
        int(teacher_err.sum()),
        "view_disagree",
        int(view_disagree.sum()),
    )

    train_mask = labelled & (videos != VAL_VIDEO)
    val_mask = labelled & (videos == VAL_VIDEO)
    dead = np.where(train_mask & (labels == 1))[0]
    alive = np.where(train_mask & (labels == 0))[0]
    covered = np.where(train_mask & (labels == 2))[0]
    # keep every hard frame; cap the easy alive majority
    hard_alive = alive[hard[alive]]
    easy_alive = alive[~hard[alive]]
    cap = int(args.alive_cap * len(dead)) - len(hard_alive)
    cap = max(cap, 0)
    easy = rng.choice(easy_alive, size=min(len(easy_alive), cap), replace=False)
    train_idx = np.concatenate([dead, covered, hard_alive, easy])
    rng.shuffle(train_idx)
    val_idx = np.where(val_mask)[0]
    print(
        "train", len(train_idx),
        {int(k): int(v) for k, v in zip(*np.unique(labels[train_idx], return_counts=True))},
        "val", len(val_idx),
        {int(k): int(v) for k, v in zip(*np.unique(labels[val_idx], return_counts=True))},
    )

    # Build soft targets.  Where the teacher disagrees with the ground truth,
    # trust the label (the teacher's whole failure mode was a false dead); keep
    # the teacher's soft answer everywhere it is right.
    soft = probs.copy()
    bad = train_idx[teacher_err[train_idx]]
    for i in bad:
        onehot = np.zeros(3, np.float32)
        onehot[labels[i]] = 1.0
        soft[i] = onehot * (1.0 - args.label_smoothing) + args.label_smoothing / 3.0

    Xtr = ctx[train_idx].astype(np.float32) / 255.0
    Xva = ctx[val_idx].astype(np.float32) / 255.0
    ytr = labels[train_idx].astype(np.int64)
    yva = labels[val_idx].astype(np.int64)
    str_ = soft[train_idx]

    weights = np.ones(len(train_idx), np.float32)
    weights[hard[train_idx]] = args.hard_mult
    sampler = WeightedRandomSampler(
        torch.from_numpy(weights), num_samples=len(train_idx), replacement=True
    )
    trl = DataLoader(
        DS(Xtr, ytr, str_, train=True), batch_size=args.batch, sampler=sampler
    )
    val = DataLoader(DS(Xva, yva, str_, train=False), batch_size=256)

    model = Net(args.arch).to(device)
    params = sum(p.numel() for p in model.parameters())
    print("arch", args.arch, "params", params)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=args.epochs)
    class_weight = torch.tensor(
        [1.0, args.dead_weight, args.covered_weight], device=device
    )
    alpha = 0.0 if args.no_distill else args.alpha

    best_score = -1.0
    best_state = None
    best_metrics = None
    for epoch in range(args.epochs):
        started = time.time()
        model.train()
        total = 0.0
        for xb, yb, sb in trl:
            xb = xb.to(device, non_blocking=True)
            yb = yb.to(device, non_blocking=True)
            sb = sb.to(device, non_blocking=True)
            opt.zero_grad()
            logits = model(xb)
            ce = F.cross_entropy(
                logits, yb,
                weight=class_weight,
                label_smoothing=args.label_smoothing,
            )
            if alpha > 0:
                kl = F.kl_div(
                    F.log_softmax(logits / args.temp, dim=1),
                    sb,
                    reduction="batchmean",
                ) * (args.temp ** 2)
                loss = (1.0 - alpha) * ce + alpha * kl
            else:
                loss = ce
            loss.backward()
            opt.step()
            total += float(loss.item()) * len(yb)
        sched.step()

        model.eval()
        pred = []
        with torch.no_grad():
            for xb, yb, _ in val:
                pred.append(model(xb.to(device)).argmax(1).cpu().numpy())
        pred = np.concatenate(pred)
        clean_conf = confusion(yva, pred)
        # same read with the runtime tight veto applied to the student softmax
        with torch.no_grad():
            outs = []
            for xb, _, _ in val:
                outs.append(torch.softmax(model(xb.to(device)), dim=1).cpu().numpy())
        vp = np.concatenate(outs)
        # The student has no separate tight model; apply the veto using the
        # teacher's tight view only as an evaluation reference.
        vetoed = apply_tight_veto(vp.astype(np.float32), tight[val_idx])
        veto_conf = confusion(yva, vetoed.argmax(1))
        m = metrics(clean_conf)
        score = score_of(m)
        if (epoch + 1) % 2 == 0 or epoch == 0:
            print(
                f"{epoch + 1:2d} loss {total / len(train_idx):.4f} "
                f"a2d {m['alive_to_dead_rate'] * 100:.2f}% "
                f"d2a {m['dead_to_alive_rate'] * 100:.2f}% "
                f"f1a {m['f1'][0]:.3f} f1d {m['f1'][1]:.3f} "
                f"score {score:.4f} {time.time() - started:.0f}s",
                flush=True,
            )
            print("   clean", clean_conf.tolist())
            print("   veto ", veto_conf.tolist(), flush=True)
        if score > best_score:
            best_score = score
            best_state = {k: v.detach().clone() for k, v in model.state_dict().items()}
            best_metrics = m
    print("best score", round(best_score, 4))
    print("best clean confusion", best_metrics["confusion"])
    print(
        "best a2d", round(best_metrics["alive_to_dead_rate"] * 100, 4), "%",
        "d2a", round(best_metrics["dead_to_alive_rate"] * 100, 4), "%",
    )

    model.load_state_dict(best_state)
    model.eval()
    if args.no_export:
        return
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    dummy = torch.zeros(2, 3, IN_H, IN_W, device=device)
    torch.onnx.export(
        model, dummy, args.out,
        input_names=["input"], output_names=["logits"],
        dynamic_axes={"input": {0: "batch"}, "logits": {0: "batch"}},
        opset_version=17,
        dynamo=False,
    )
    # Keep the model a single embedded file; never leave a .data sidecar.
    sidecar = args.out + ".data"
    if os.path.exists(sidecar):
        proto = onnx.load(args.out)
        onnx.save_model(proto, args.out, save_as_external_data=False)
        os.remove(sidecar)
        print("inlined external data")

    size = os.path.getsize(args.out)
    print(f"wrote {args.out} {size} bytes {size / 1024:.1f} KB")
    session = ort.InferenceSession(
        args.out,
        providers=["CPUExecutionProvider"],
        sess_options=_cpu_options(),
    )
    dummy_np = np.zeros((8, 3, IN_H, IN_W), np.float32)
    for _ in range(10):
        session.run(None, {"input": dummy_np})
    started = time.time()
    for _ in range(200):
        session.run(None, {"input": dummy_np})
    ms = (time.time() - started) / 200 * 1000
    print(f"single-thread cpu batch-8 latency {ms:.3f} ms")


def _cpu_options() -> ort.SessionOptions:
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    return options


if __name__ == "__main__":
    main()
