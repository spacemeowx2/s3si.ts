"""Train the tiny timer/respawn digit classifier and export it to ONNX.

Usage:
  python video-analyzer/recognition/tools/train_digits.py
"""

from __future__ import annotations

import json
import random
from pathlib import Path

import cv2
import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

HERE = Path(__file__).resolve().parent.parent
GOLD = HERE / "gold" / "digits"
MODEL_OUT = HERE / "models" / "timer_digits.onnx"


class DigitNet(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.features = nn.Sequential(
            nn.Conv2d(1, 16, 3, padding=1), nn.ReLU(inplace=True),
            nn.Conv2d(16, 32, 3, padding=1), nn.ReLU(inplace=True),
            nn.MaxPool2d(2),
            nn.Conv2d(32, 48, 3, padding=1), nn.ReLU(inplace=True),
            nn.MaxPool2d(2),
        )
        self.head = nn.Sequential(
            nn.Flatten(), nn.Linear(48 * 8 * 8, 96), nn.ReLU(inplace=True),
            nn.Dropout(0.1), nn.Linear(96, 10),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.head(self.features(x))


def load_samples() -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    meta = json.loads((GOLD / "glyphs.json").read_text(encoding="utf-8"))
    xs, ys, matches = [], [], []
    for m in meta:
        img = cv2.imread(str(GOLD / "glyph" / m["path"]), cv2.IMREAD_GRAYSCALE)
        if img is None:
            continue
        xs.append(img.astype(np.float32) / 255.0)
        ys.append(m["label"])
        matches.append(m["match"])
    return np.stack(xs)[:, None], np.array(ys), np.array(matches)


def augment(batch: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    out = []
    for img in batch:
        g = img[0]
        # random shift
        dx, dy = rng.integers(-2, 3, size=2)
        m = np.float32([[1, 0, dx], [0, 1, dy]])
        g = cv2.warpAffine(g, m, (32, 32), borderValue=0)
        # random small rotation/scale
        angle = rng.uniform(-5, 5)
        scale = rng.uniform(0.92, 1.08)
        m = cv2.getRotationMatrix2D((16, 16), angle, scale)
        g = cv2.warpAffine(g, m, (32, 32), borderValue=0)
        # brightness/noise
        g = np.clip(g * rng.uniform(0.85, 1.15) + rng.normal(0, 0.03, g.shape), 0, 1)
        out.append(g[None])
    return np.stack(out).astype(np.float32)


def train_fold(x: np.ndarray, y: np.ndarray, epochs: int = 30, seed: int = 0) -> DigitNet:
    torch.manual_seed(seed)
    rng = np.random.default_rng(seed)
    net = DigitNet()
    opt = torch.optim.AdamW(net.parameters(), lr=2e-3, weight_decay=1e-4)
    xb = torch.from_numpy(x)
    yb = torch.from_numpy(y)
    n = len(xb)
    for epoch in range(epochs):
        perm = torch.randperm(n)
        net.train()
        for i in range(0, n, 64):
            idx = perm[i : i + 64].numpy()
            xa = torch.from_numpy(augment(xb[idx].numpy(), rng))
            logits = net(xa)
            loss = F.cross_entropy(logits, yb[idx])
            opt.zero_grad()
            loss.backward()
            opt.step()
    net.eval()
    return net


@torch.no_grad()
def accuracy(net: DigitNet, x: np.ndarray, y: np.ndarray) -> tuple[float, list[int]]:
    logits = net(torch.from_numpy(x))
    pred = logits.argmax(dim=1).numpy()
    wrong = [int(v) for v in np.flatnonzero(pred != y)]
    return float((pred == y).mean()), wrong


def main() -> None:
    x, y, matches = load_samples()
    print(f"glyphs={len(x)} matches={sorted(set(matches))} class counts={np.bincount(y).tolist()}")
    all_correct = 0
    all_total = 0
    for held in sorted(set(matches)):
        tr = matches != held
        te = ~tr
        net = train_fold(x[tr], y[tr], seed=hash(held) % 1000)
        acc, wrong = accuracy(net, x[te], y[te])
        all_correct += int(round(acc * te.sum()))
        all_total += int(te.sum())
        print(f"  LOMO {held}: glyph acc {acc*100:.2f}% ({te.sum()} glyphs), wrong={len(wrong)}")
    print(f"  pooled LOMO glyph accuracy {all_correct/all_total*100:.2f}%")

    net = train_fold(x, y, epochs=40, seed=7)
    MODEL_OUT.parent.mkdir(parents=True, exist_ok=True)
    dummy = torch.zeros(1, 1, 32, 32)
    torch.onnx.export(
        net, dummy, str(MODEL_OUT),
        input_names=["digit"], output_names=["logits"],
        opset_version=17, dynamic_axes={"digit": {0: "n"}},
    )
    print("exported", MODEL_OUT, MODEL_OUT.stat().st_size, "bytes")


if __name__ == "__main__":
    main()
