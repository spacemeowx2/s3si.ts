"""Train the map-screen models.

Three models, all trained from harvested pixels, split by whole video:

  mapgate.onnx   [N,3,92,128]  panel       -> 2  not-map / map
  mapbadge.onnx  [N,3,24,96]   ally badge  -> 3  alive / dead / covered
  maprow.onnx    [N,3,42,192]  enemy row   -> 2  alive / dead

Gate and badge labels come from the first bootstrap pass over the old detector
(kept only as a data tool). Row labels are exact: the top-HUD icon model reads
the four enemy slots e0..e3, the map rows are in the same order, so a row is
labelled from the HUD state just before and just after the map window. Rows are
only used when those two states agree; a death or respawn inside the window is
ignored instead of guessed.
"""

import copy
import json
import os
from collections import Counter, defaultdict

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset

from paths import DATA_DIR, MODELS_DIR

DATA_OLD = os.environ.get(
    "MAP_DATA_OLD",
    str(DATA_DIR / "map-data2"),
)
DATA_ROWS = os.environ.get(
    "MAP_DATA_ROWS",
    str(DATA_DIR / "map-data3"),
)
OUT = str(MODELS_DIR)
TRAIN_VIDEOS = {
    "2026-11-27 05-36-09.mkv",
    "2026-11-26 08-10-18.mkv",
}
VAL_VIDEO = "2026-11-26 06-43-18.mkv"
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"

PANEL_W, PANEL_H = 128, 92
BADGE_W, BADGE_H = 96, 24
ROW_SRC_W, ROW_SRC_H = 340, 74
ROW_W, ROW_H = 192, 42

BADGE_DEAD, BADGE_ALIVE = 60, 40


def load_jsonl(path):
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def badge_label(overlap):
    if overlap >= BADGE_DEAD:
        return 1
    if overlap <= BADGE_ALIVE:
        return 0
    return 2


class DS(Dataset):
    """RGB uint8 HWC samples -> normalised CHW tensors.

    Rows keep the full harvested crop and take a random sub-window before the
    resize, which teaches the model to tolerate the few pixels the panel moves
    while the map slides in.
    """

    def __init__(self, x, y, mask, size, train, shift=0):
        self.x = x
        self.y = torch.from_numpy(y)
        self.mask = torch.from_numpy(mask)
        self.size = size
        self.train = train
        self.shift = shift

    def __len__(self):
        return len(self.y)

    def __getitem__(self, i):
        img = self.x[i]
        h, w = img.shape[:2]
        if self.train and self.shift > 0:
            dx = np.random.randint(-self.shift, self.shift + 1)
            dy = np.random.randint(-self.shift, self.shift + 1)
            x0, y0 = max(0, dx), max(0, dy)
            x1, y1 = min(w, w + dx), min(h, h + dy)
            img = img[y0:y1, x0:x1]
        t = torch.from_numpy(np.ascontiguousarray(img)).permute(2, 0, 1).float() / 255.0
        t = F.interpolate(
            t.unsqueeze(0),
            size=self.size,
            mode="bilinear",
            align_corners=False,
        ).squeeze(0)
        if self.train:
            gain = float(np.random.uniform(0.85, 1.15))
            tint = torch.from_numpy(np.random.uniform(0.95, 1.05, 3).astype(np.float32))
            t = (t * gain * tint.view(3, 1, 1)).clamp(0, 1)
        return t, self.y[i], self.mask[i]


def make_net(classes, width):
    return nn.Sequential(
        nn.Conv2d(3, width, 3, padding=1), nn.BatchNorm2d(width), nn.ReLU(),
        nn.MaxPool2d(2),
        nn.Conv2d(width, width * 2, 3, padding=1), nn.BatchNorm2d(width * 2), nn.ReLU(),
        nn.MaxPool2d(2),
        nn.Conv2d(width * 2, width * 4, 3, padding=1), nn.BatchNorm2d(width * 4), nn.ReLU(),
        nn.AdaptiveAvgPool2d(1),
        nn.Flatten(),
        nn.Linear(width * 4, classes),
    )


def metrics(conf):
    """Accuracy and per-class recall; the score used to choose a checkpoint."""
    total = conf.sum()
    acc = float(np.trace(conf) / total) if total else 0.0
    recalls = []
    for c in range(conf.shape[0]):
        row = conf[c].sum()
        if row:
            recalls.append(float(conf[c, c] / row))
    return acc, float(np.mean(recalls)) if recalls else 0.0


def train_one(name, x, y, mask, videos, train_videos, val_video, size, classes,
              width, weights, epochs, out_name, shift=0, choose="macro"):
    train_mask = np.isin(videos, list(train_videos))
    val_mask = videos == val_video
    print(f"\n{name}: all {len(y)} {dict(Counter(y[mask].tolist()))}")
    print(f"  train {train_mask.sum()} {dict(Counter(y[train_mask & mask].tolist()))}")
    print(f"  val   {val_mask.sum()} {dict(Counter(y[val_mask & mask].tolist()))}")
    if train_mask.sum() == 0 or val_mask.sum() == 0:
        raise SystemExit(f"{name}: empty split")

    tr = DS(x[train_mask], y[train_mask], mask[train_mask], size, True, shift)
    va = DS(x[val_mask], y[val_mask], mask[val_mask], size, False, 0)
    trl = DataLoader(tr, batch_size=96, shuffle=True)
    val = DataLoader(va, batch_size=256)

    model = make_net(classes, width).to(DEVICE)
    opt = torch.optim.AdamW(model.parameters(), lr=1e-3, weight_decay=1e-4)
    lossf = nn.CrossEntropyLoss(
        weight=torch.tensor(weights, dtype=torch.float32, device=DEVICE),
        ignore_index=-100,
    )
    best = -1.0
    best_state = copy.deepcopy(model.state_dict())
    best_conf = None
    for epoch in range(epochs):
        model.train()
        for xb, yb, mb in trl:
            xb, yb = xb.to(DEVICE), yb.to(DEVICE)
            mb = mb.to(DEVICE)
            opt.zero_grad()
            loss = lossf(model(xb), yb.where(mb, torch.full_like(yb, -100)))
            loss.backward()
            opt.step()
        model.eval()
        conf = np.zeros((classes, classes), dtype=int)
        with torch.no_grad():
            for xb, yb, mb in val:
                xb = xb.to(DEVICE)
                p = model(xb).argmax(1).cpu()
                for a, b, m in zip(yb.numpy(), p.numpy(), mb.numpy()):
                    if m:
                        conf[a, b] += 1
        acc, macro = metrics(conf)
        score = macro if choose == "macro" else acc
        print(
            f"  epoch {epoch + 1:2d} acc {acc:.4f} macro {macro:.4f}"
            f"{' *' if score > best else ''}",
        )
        if score > best:
            best = score
            best_conf = conf.tolist()
            best_state = copy.deepcopy(model.state_dict())
        if (epoch + 1) % 5 == 0 or epoch == epochs - 1:
            print("    conf rows=true cols=pred", conf.tolist())

    model.load_state_dict(best_state)
    model.eval()
    model.cpu()
    dummy = torch.zeros(2, 3, size[0], size[1])
    path = os.path.join(OUT, out_name)
    torch.onnx.export(
        model, dummy, path,
        input_names=["input"], output_names=["logits"],
        dynamic_axes={"input": {0: "batch"}, "logits": {0: "batch"}},
        opset_version=17,
        dynamo=False,
    )
    print(f"  wrote {path} score {best:.4f} conf {best_conf}")
    return best, best_conf


def load_panel():
    meta = load_jsonl(os.path.join(DATA_OLD, "panel.jsonl"))
    raw = np.fromfile(os.path.join(DATA_OLD, "panel.u8"), np.uint8)
    n = raw.size // (PANEL_H * PANEL_W * 3)
    assert n == len(meta), (n, len(meta))
    x = raw.reshape(n, PANEL_H, PANEL_W, 3)
    y = np.array([m["label"] for m in meta], np.int64)
    videos = np.array([m["video"] for m in meta])
    mask = np.ones(len(y), bool)
    return x, y, mask, videos


def load_badges():
    meta = load_jsonl(os.path.join(DATA_OLD, "slots.jsonl"))
    raw = np.fromfile(os.path.join(DATA_OLD, "slots.u8"), np.uint8)
    per = 8 * BADGE_H * BADGE_W * 3
    n = raw.size // per
    assert n == len(meta), (n, len(meta))
    x = raw.reshape(n, 8, BADGE_H, BADGE_W, 3)[:, :4]
    x = x.reshape(n * 4, BADGE_H, BADGE_W, 3)
    y = np.array(
        [badge_label(m["overlaps"][s]) for m in meta for s in range(4)],
        np.int64,
    )
    videos = np.repeat(np.array([m["video"] for m in meta]), 4)
    mask = np.ones(len(y), bool)
    return x, y, mask, videos


def window_of(t, windows):
    for ws, we in windows:
        if ws - 0.15 <= t <= we + 0.15:
            return ws, we
    return None


def mode_state(reads):
    vals = [r for r in reads if r in ("D", ".")]
    if len(vals) < 5:
        return None
    counts = Counter(vals)
    mode, n = counts.most_common(1)[0]
    if n / len(vals) < 0.8:
        return None
    return mode


def load_rows():
    meta = load_jsonl(os.path.join(DATA_ROWS, "rows.jsonl"))
    frames = load_jsonl(os.path.join(DATA_ROWS, "frames.jsonl"))
    raw = np.fromfile(os.path.join(DATA_ROWS, "rows.u8"), np.uint8)
    per = ROW_SRC_H * ROW_SRC_W * 3
    n = raw.size // per
    assert n == len(meta), (n, len(meta), "rows.u8 incomplete?")
    x = raw.reshape(n, ROW_SRC_H, ROW_SRC_W, 3)

    by_video = defaultdict(list)
    for f in frames:
        by_video[f["v"]].append(f)
    for v in by_video:
        by_video[v].sort(key=lambda f: f["t"])

    labels = np.full(n, -100, np.int64)
    mask = np.zeros(n, bool)
    videos = np.empty(n, dtype=object)
    stats = Counter()
    for video, fs in by_video.items():
        windows = []
        cur = None
        for f in fs:
            if f["g"] > 0.5:
                if cur is None:
                    cur = [f["t"], f["t"]]
                else:
                    cur[1] = f["t"]
            elif cur is not None and f["t"] - cur[1] > 0.3:
                windows.append(tuple(cur))
                cur = None
        if cur is not None:
            windows.append(tuple(cur))

        for k, m in enumerate(meta):
            if m["v"] != video:
                continue
            videos[k] = video
            win = window_of(m["t"], windows)
            if win is None:
                stats["no-window"] += 1
                continue
            ws, we = win
            if we - ws > 4.0:
                # A long death screen can contain a full death+respawn cycle,
                # so pre and post agreeing does not prove the middle frames.
                stats["long-window"] += 1
                continue
            i = m["i"]
            pre = [
                f["r"][4 + i] for f in fs
                if ws - 1.1 <= f["t"] <= ws - 0.15 and f["r"]
            ]
            post = [
                f["r"][4 + i] for f in fs
                if we + 0.15 <= f["t"] <= we + 1.1 and f["r"]
            ]
            state = None
            if mode_state(pre) and mode_state(post):
                if mode_state(pre) == mode_state(post):
                    state = mode_state(pre)
            if state is None:
                stats["uncertain"] += 1
                continue
            labels[k] = 1 if state == "D" else 0
            mask[k] = True
            stats["labelled"] += 1
            stats["dead" if state == "D" else "alive"] += 1
    print("  rows:", dict(stats))
    return x, labels, mask, videos


def main():
    os.makedirs(OUT, exist_ok=True)
    px, py, pm, pv = load_panel()
    bx, by, bm, bv = load_badges()
    rx, ry, rm, rv = load_rows()

    gate_score, gate_conf = train_one(
        "gate", px, py, pm, pv, TRAIN_VIDEOS, VAL_VIDEO,
        (PANEL_H, PANEL_W), 2, 16, [1.0, 2.0], 20, "mapgate.onnx",
        choose="accuracy",
    )
    badge_score, badge_conf = train_one(
        "badge", bx, by, bm, bv, TRAIN_VIDEOS, VAL_VIDEO,
        (BADGE_H, BADGE_W), 3, 24, [1.0, 3.0, 2.0], 25, "mapbadge.onnx",
        choose="macro",
    )
    row_score, row_conf = train_one(
        "row", rx, ry, rm, rv, TRAIN_VIDEOS, VAL_VIDEO,
        (ROW_H, ROW_W), 2, 24, [1.0, 3.0], 25, "maprow.onnx",
        shift=5, choose="macro",
    )

    with open(os.path.join(OUT, "map.metrics.json"), "w", encoding="utf-8") as f:
        json.dump({
            "val_video": VAL_VIDEO,
            "gate": {"score": gate_score, "conf": gate_conf},
            "badge": {"score": badge_score, "conf": badge_conf},
            "row": {"score": row_score, "conf": row_conf},
            "row_source": [ROW_SRC_W, ROW_SRC_H],
            "row_input": [ROW_W, ROW_H],
        }, f, indent=2)


if __name__ == "__main__":
    main()


