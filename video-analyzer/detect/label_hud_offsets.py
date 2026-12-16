"""Teacher pseudo-labelling for the top-HUD translation offset (Track 1).

The live path calibrates the top-HUD geometry once with the YOLO11n detector
(``models/hud11n_960.onnx``) run on a confirmed HUD frame.  This script replays
that exact calibration over every ``cls == "hud"`` frame in
``data_context/manifest.jsonl`` and stores the resulting translation in nominal
1920x1080 pixels.  Those labels supervise the ``offset`` head of the new
multi-task MobileNetV3-Small, so the detector can be dropped at runtime.

Geometry mirrors ``live_next/layout.ts`` / ``s3hud`` conventions:

* nominal icon centres ``[580, 674, 754, 838, 1084, 1172, 1264, 1344]`` at
  ``y = 60`` in 1920x1080 space,
* greedy one-to-one matching by smallest Euclidean distance (left icons only
  match left slots, right icons only right),
* median per axis, snapped to 0 within +/-2 px, clamped to +/-80 / +/-60 px.

The stored dataset images are already 512x288, so detection centres are scaled
uniformly by ``1920/512 == 1080/288`` into nominal space before matching.  A
frame is kept only when at least ``MIN_MATCHED`` (6) icons agree, which is
stricter than the live 4-icon gate and avoids noisy labels.

Usage::

    python label_hud_offsets.py            # writes data_context/hud_offsets.json
    python label_hud_offsets.py --force    # recompute even if the file exists
"""
from __future__ import annotations

import argparse
import json
import time
from collections import Counter
from pathlib import Path

import cv2
import numpy as np

from golden_guard import assert_not_golden
from s3hud.inference import HudDetector

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data_context"
MODELS = ROOT / "models"
DEFAULT_MODEL = MODELS / "hud11n_960.onnx"
DEFAULT_OUT = DATA / "hud_offsets.json"

NOMINAL_ICON_XS = [580, 674, 754, 838, 1084, 1172, 1264, 1344]
NOMINAL_ICON_Y = 60
HUD_BAND_TOP = 0
HUD_BAND_BOTTOM = 200
MIN_CONF = 0.35
MAX_DX = 80
MAX_DY = 60
MIN_MATCHED = 6


def _median(values: list[float]) -> float:
    return float(np.median(np.asarray(values, np.float64)))


def _snap(value: float) -> int:
    return 0 if abs(value) <= 2 else int(round(value))


def estimate_offset(detections: list, width: int, height: int) -> dict | None:
    """Estimate the top-HUD translation from one detector reading.

    ``detections`` are ``s3hud.inference.Detection`` rows whose centres are in
    the source image's pixel space (``width`` x ``height``).  Centres are mapped
    onto nominal 1920x1080 space before matching against the nominal slots.
    Returns ``None`` until at least ``MIN_MATCHED`` icons agree.
    """
    if not detections:
        return None
    sx = 1920.0 / float(width)
    sy = 1080.0 / float(height)

    # Greedy candidates: every detection x every geometrically valid slot.
    candidates: list[tuple[float, int, int, float, float, float]] = []
    for di, det in enumerate(detections):
        cx = float(det.cx) * sx
        cy = float(det.cy) * sy
        if not (HUD_BAND_TOP <= cy <= HUD_BAND_BOTTOM):
            continue
        if float(det.score) < MIN_CONF:
            continue
        for slot, nx in enumerate(NOMINAL_ICON_XS):
            # A left icon can only own a left slot and vice versa (centre timer).
            if slot < 4 and cx >= 960:
                continue
            if slot >= 4 and cx < 960:
                continue
            dx = cx - nx
            dy = cy - NOMINAL_ICON_Y
            if abs(dx) > MAX_DX or abs(dy) > MAX_DY:
                continue
            candidates.append((dx * dx + dy * dy, di, slot, dx, dy,
                               float(det.score)))
    candidates.sort(key=lambda item: item[0])

    used_det: set[int] = set()
    used_slot: set[int] = set()
    matched: list[tuple[float, float, float]] = []
    for _dist, di, slot, dx, dy, conf in candidates:
        if di in used_det or slot in used_slot:
            continue
        used_det.add(di)
        used_slot.add(slot)
        matched.append((dx, dy, conf))

    if len(matched) < MIN_MATCHED:
        return None

    dx = max(-MAX_DX, min(MAX_DX, _snap(_median([m[0] for m in matched]))))
    dy = max(-MAX_DY, min(MAX_DY, _snap(_median([m[1] for m in matched]))))
    return {
        "dx": int(dx),
        "dy": int(dy),
        "matched": len(matched),
        "confidence": round(float(np.mean([m[2] for m in matched])), 4),
    }


def load_hud_rows() -> list[dict]:
    rows = []
    for line in (DATA / "manifest.jsonl").read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if row.get("cls") == "hud":
            rows.append(row)
    return rows


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", type=Path, default=DEFAULT_MODEL)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()

    if args.out.exists() and not args.force:
        payload = json.loads(args.out.read_text(encoding="utf-8"))
        print(f"{args.out} already exists with {len(payload.get('frames', {}))} "
              f"frames; use --force to recompute")
        return

    rows = load_hud_rows()
    assert_not_golden(
        [DATA / "manifest.jsonl", *rows,
         *(DATA / r["path"] for r in rows if r.get("path"))]
    )
    if not rows:
        raise SystemExit("no cls=='hud' rows in manifest.jsonl")
    print(f"labelling {len(rows)} HUD frames with {args.model.name}")

    detector = HudDetector(args.model, conf=0.25)
    frames: dict[str, dict] = {}
    invalid = 0
    t0 = time.perf_counter()
    for i, row in enumerate(rows, 1):
        img = cv2.imread(str(DATA / row["path"]))
        if img is None:
            invalid += 1
            continue
        est = estimate_offset(detector.detect(img), img.shape[1], img.shape[0])
        if est is None:
            invalid += 1
        else:
            frames[row["id"]] = {
                **est,
                "split": row.get("split"),
                "match": row.get("match"),
                "t": row.get("t"),
            }
        if i % 100 == 0 or i == len(rows):
            rate = i / max(1e-9, time.perf_counter() - t0)
            print(f"  {i}/{len(rows)}  ({rate:.1f} fps, valid {len(frames)}, "
                  f"skipped {invalid})")

    by_split = Counter(f["split"] for f in frames.values())
    match_stats: dict[str, dict] = {}
    by_match: dict[str, list[dict]] = {}
    for f in frames.values():
        by_match.setdefault(str(f["match"]), []).append(f)
    for match, items in sorted(by_match.items()):
        dxs = [it["dx"] for it in items]
        dys = [it["dy"] for it in items]
        match_stats[match] = {
            "frames": len(items),
            "dx_median": _median(dxs),
            "dy_median": _median(dys),
            "dx_min": int(min(dxs)), "dx_max": int(max(dxs)),
            "dy_min": int(min(dys)), "dy_max": int(max(dys)),
        }

    payload = {
        "model": str(args.model.relative_to(ROOT.parent.parent)).replace("\\", "/"),
        "source": "data_context/manifest.jsonl (cls == 'hud')",
        "space": "nominal 1920x1080 pixels",
        "nominal_icon_xs": NOMINAL_ICON_XS,
        "nominal_icon_y": NOMINAL_ICON_Y,
        "max_dx": MAX_DX,
        "max_dy": MAX_DY,
        "min_matched": MIN_MATCHED,
        "min_confidence": MIN_CONF,
        "hud_frames_seen": len(rows),
        "valid_frames": len(frames),
        "skipped_frames": invalid,
        "valid_by_split": dict(sorted(by_split.items())),
        "per_match": match_stats,
        "frames": frames,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(json.dumps({k: payload[k] for k in
                      ("hud_frames_seen", "valid_frames", "skipped_frames",
                       "valid_by_split", "per_match")}, indent=2))
    print(f"wrote {args.out} ({args.out.stat().st_size / 1e6:.2f} MB)")


if __name__ == "__main__":
    main()
