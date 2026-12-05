# `video-analyzer/detect` — anchor-free 4v4 top HUD detection

This directory replaces the fixed `560×60` top-HUD windows with a detector plus
a small tracker. It is self-contained and does not import the old `icon3`/`icon`
models or write to the live path.

## What is here

| path                                      | purpose                                                                                                |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `layouts.json`                            | hand-measured per-match geometry used **only** to propose labels for review. Inference never reads it. |
| `s3hud/dataset.py`                        | frame sampling, proposal generation, YOLO label writing, review sheets                                 |
| `s3hud/inference.py`                      | Torch/ONNX detector with letterbox + class-aware NMS                                                   |
| `s3hud/tracker.py`                        | eight-slot tracker learned from detections (4 ally + 4 enemy), X evidence, coasting                    |
| `s3hud/pipeline.py`                       | detector + tracker streaming pipeline                                                                  |
| `build_dataset.py`                        | rebuilds `data/` from the 1 fps frame cache                                                            |
| `make_review_sheets.py`, `slot_review.py` | visual review sheets used to inspect every label                                                       |
| `train.py`                                | YOLO11n training                                                                                       |
| `evaluate.py`                             | held-out box mAP, per-slot state accuracy, failure HTML                                                |
| `export_onnx.py`                          | ONNX export and CPU/GPU latency                                                                        |
| `infer.py`                                | video -> JSONL CLI                                                                                     |

## Dataset

`data/meta.jsonl` is the source of truth. The dataset is built from three
matches and evaluated on a fourth:

| match                 | role              | frames | team colours              |
| --------------------- | ----------------- | ------ | ------------------------- |
| `2026-11-29 07-04-37` | train             | 68     | left blue / right orange  |
| `2026-11-27 05-36-09` | train             | 64     | left blue / right orange  |
| `2026-11-26 08-10-18` | val               | 50     | left orange / right blue  |
| `2026-11-26 03-04-28` | **held-out test** | 52     | left green / right purple |

234 frames, 1,792 boxes (1,302 alive, 245 dead, 325 covered slots; covered slots
contribute no box). Frames are stored at 1280×720; boxes are normalised.

### How the labels were made (no old-model labels)

1. One calibration frame per match was measured by hand; the resulting eight x
   centres are listed in `layouts.json`.
2. For each sampled frame, a proposal marks a slot `alive` if enough pixels in
   the icon patch match the match's team hue, `dead` if a synthetic multi-scale
   X template correlates strongly enough, otherwise `covered`.
3. Every sampled frame and every proposed `dead`/`covered` slot was rendered to
   a contact sheet and inspected. Corrections are in `data/corrections.jsonl`
   (33 entries, 31 applied): pale team colours, X marks under banners, and
   chat-wheel/menu frames that must be all-covered.
4. Negative frames (spawn, result, menu) are forced to eight covered slots.
5. No label comes from `icon3`, `icon`, or the old live reader.

The four matches have different icon pitches (roughly 80–100 px at 1080p) and
three different team-colour pairs, and the held-out match was never used for
training or model selection.

## Results (held-out `2026-11-26 03-04-28`)

|                            |    1280 model | 960 model (recommended) |
| -------------------------- | ------------: | ----------------------: |
| box mAP50                  |         0.953 |               **0.969** |
| box mAP50-95               |         0.537 |                   0.518 |
| operating-point P / R      | 0.895 / 0.906 |           0.895 / 0.927 |
| image-level slot state acc |         0.914 |                   0.938 |
| 10 fps tracking state acc  |         0.958 |                   0.958 |
| slot identity IoU50        |   0.977–1.000 |             0.977–1.000 |
| ONNX CPU p50 / p95         |  110 / 125 ms |          **61 / 76 ms** |
| Torch CUDA p50 / p95       |    13 / 20 ms |                       — |

The 960 ONNX model meets the 10 fps live budget on CPU; the 1280 model does not.
Full numbers, stress tests and failure analysis are in `docs/detect-eval.md` and
`reports/failures.html`.

## Train

```powershell
& 'python' train.py `
  --epochs 100 --imgsz 1280 --batch 8 --name hud11n_v2
```

YOLO11n, from the COCO checkpoint, 1280 input. Horizontal flip is disabled
(ally/enemy is a left/right property of the HUD); hue/saturation jitter is
strong because team colours change between matches.

## Evaluate

```powershell
& 'python' evaluate.py `
  --weights models/hud11n.pt `
  --video 'recordings\2026-11-26 03-04-28.mkv'
```

Outputs `models/metrics.json`, `reports/failures.html` and annotated frames in
`reports/frames/`.

## Export + latency

```powershell
& 'python' export_onnx.py `
  --weights runs/hud11n_v2/weights/best.pt
```

Writes `models/hud11n.pt`, `models/hud11n.onnx` and `models/latency.json`. For
the faster live model:

```powershell
& 'python' export_onnx.py `
  --weights runs/hud11n_v2/weights/best.pt `
  --imgsz 960 --out-name hud11n_960.onnx --latency-name latency_960.json
```

## Consume

```powershell
& 'python' infer.py `
  --video 'recordings\2026-11-29 07-04-37.mkv' `
  --weights models/hud11n.onnx --fps 10 --out out.jsonl
```

Each JSONL row:

```json
{"t": 88.0, "frame": 5280,
 "slots": [{"team": "ally", "slot": 0, "state": "alive",
            "box": [342.3, 8.0, 411.5, 74.8], "score": 0.94, "misses": 0}, ...],
 "detections": [{"cls": 0, "score": 0.94, "box": [342.3, 8.0, 411.5, 74.8]}, ...]}
```

States are `alive`, `dead`, `covered`. `covered` is absence/occlusion, not a
distinct object class: the tracker coasts a slot and reports covered when no
icon has been associated for `max_coast` frames.

The tracker learns the eight slot columns from the first ~3 s of detections (no
hard-coded anchors). The detector's `ally_icon`/`enemy_icon` class is advisory;
the tracker enforces team identity by the left/right split of the row, so a
colour-swapped match cannot flip teams.

## Screen context (X-map / Finish! / result / menu / HUD)

`context_mnv3l_512` classifies the whole 16:9 frame into six classes (`hud`,
`map_open`, `finish_banner`, `result_screen`, `menu`, `other`) and maps them to
the five schema-v1 signals. `other` is a training sink for intro/black/fade
frames and is never emitted; low confidence becomes `unknown`, not a confident
`false`.

| item                         | value                                                        |
| ---------------------------- | ------------------------------------------------------------ |
| model                        | `models/context_mnv3l_512.onnx`                              |
| held-out test                | `m0304` (green/purple), 633 dense frames (613 known)         |
| accuracy / 5-signal macro F1 | **0.9952 / 0.9956**                                          |
| per-class F1                 | hud 1.000, map 1.000, finish 1.000, result 0.992, menu 0.986 |
| CPU p50 / p95                | **9.44 / 12.61 ms** (preprocess + ONNX)                      |
| failure review               | `reports/context_failures.html`                              |

```powershell
python build_context_dataset.py          # verified train/val/test frames
python build_context_dataset.py --eval   # dense held-out eval frames
python train_context.py --epochs 35 --batch 32
python export_context_onnx.py
python evaluate_context.py
python context_infer.py --video "..\..\recordings\2026-11-29 07-04-37.mkv" `
  --out context.jsonl --fps 10
```

Labels are manually verified intervals in `context_intervals.json`; no label
comes from the old scene/hudgate/mapgate models. The dataset is documented in
[`docs/detect-context.md`](../../docs/detect-context.md), including the exact
`ocr_temporal_adapter.py` merge patch and the `unknown` contract.

### Interactive dataset review

`make_context_review.py` builds a local HTML reviewer (no server, no copies of
the 3k frames):

```powershell
# repo copy: reports/context_review/index.html (reads ../../data_context)
python make_context_review.py

# preview inside data_context/ (all image paths stay below the page)
python make_context_review.py --out-dir data_context --preview
```

Open `reports/context_review/index.html` in a normal browser, or
`data_context/index.html` when the desktop preview blocks parent paths. The
default filter is **重点** (model error / unknown / boundary, not yet reviewed).
Click a card for the full frame, probabilities and class buttons. `C` confirms,
`S` skips, `1`–`6` change the label, `←/→` moves. Corrections live in
`localStorage`; **导出修正** downloads a JSON you can hand back for merging. The
page never writes the dataset.

### Cluster review

`make_cluster_review.py` embeds all frames with MobileNetV3-Large features and
does spherical k-means (k=100). The 3,080 frames collapse to 100 clusters; the
final model has 15 **重点** (label impurity or model disagreement; the first
round had 99/21). One cluster card shows the representative, six samples,
label/prediction distributions and the class buttons; a cluster label applies to
every frame in the group, while the 61 per-frame corrections stay authoritative.

```powershell
python make_cluster_review.py `
  --corrections reports/context_review/corrections-2026-11-30.json
```

Outputs `reports/context_review/clusters.html` (normal browser) and
`data_context/clusters.html` (preview/LAN). Export is
`s3-cluster-labels-<date>.json`; it includes the cluster labels and the existing
per-frame corrections.

## Known limitations

- The exported HUD ONNX metadata was stripped of the absolute `data.yaml` path
  (2026-12-01), but it still carries Ultralytics' `license=AGPL-3.0`; this repo
  is GPL-3.0. Resolve the license/metadata question before publishing binaries.
- The held-out match is a single 95 s battle segment; the test set is small (413
  boxes) and the per-slot state numbers are noisy.
- `x_mark` under heavy ink or a broadcast banner can be missed; the tracker then
  keeps the slot alive.
- Covered is inferred; there is no separate covered detector class.
- The model was trained on 1080p OBS captures only. A synthetic
  shift/scale/letterbox stress test is reported in `docs/detect-eval.md`.
