# Event-level evaluation

Frame accuracy is not the product metric. A kill is one event, one card, one
overlay row. This harness matches predicted events to truth with a small time
tolerance and also compares the final per-match counts.

## Hard gates before training / publishing metrics

Three executable contracts protect visual-model work from silently grading
itself:

| gate                  | module                | command                                  |
| --------------------- | --------------------- | ---------------------------------------- |
| recording leakage     | `train_audit_gate.ts` | `deno task audit:train --manifest …`     |
| truth-source boundary | `truth_schema.ts`     | unit tests / typed imports               |
| report completeness   | `eval_report.ts`      | `deno task audit:eval-report --report …` |

### Recording-level leakage gate

The unit of leakage is a **recording**, not a frame. `train_audit_gate.ts`
derives one `video_id` per dataset entry (content hash first, then explicit
`video_id`, then a path-derived recording name) and fails when any recording
appears in more than one split.

```json
{
  "splits": {
    "train": [{ "video_id": "m1129", "frame": "frames/m1129/0001.jpg" }],
    "val": [{ "path": "recordings/m0810.mkv", "sha256": "<64-hex>" }],
    "test": [{ "path": "recordings/m0304/frame_0001.jpg" }]
  }
}
```

- `train` must share **zero** `video_id`s with `val` / `test` / `eval`; val/test
  overlap also fails (`eval_eval`).
- Exit codes: `0` pass, `1` leakage, `2` incomplete/invalid manifest. A failing
  audit writes `verdict: "fail"` plus every conflicting id and never a pass.
- Hold-out / K-fold manifests use `videos` plus `folds`; every recording must
  appear in exactly one fold's `val` list, and an explicit fold `train` list may
  not contain its own val videos.

```sh
deno task audit:train --manifest video-analyzer/detect/data/meta.json
deno task audit:train --manifest meta.json --out artifacts/train-audit.json
```

### Model artifact manifest (`emit-manifest` / `verify-manifest`)

The contract is `video-analyzer/schemas/model_manifest.schema.json`; `task` is
`assist-marker` (the exported class name `assist_marker` is normalised by the
loader, anything else is refused), and the Python exporter helper
`video-analyzer/schemas/model_manifest.py` builds and validates against the same
file. `live_next/model_manifest_schema.test.ts` fails if the TypeScript loader
and the schema disagree on a required field, an enum or a bound.

`train_audit_gate.ts` also signs the runtime admission contract. It writes
`<model>.manifest.json` beside the `.onnx` only when the audit report passed
with **zero** recording leakage, the evaluation report is complete/admissible,
hold-out precision clears `--min-precision` (default 0.8), and the finite-value
smoke artifact contains no NaN/Infinity. The emitted manifest pins the ONNX
bytes with SHA-256 and declares the real input geometry (e.g. 960x576) so the
runtime never hard-codes 640x360 again.

```sh
deno task audit:train emit-manifest \
  --audit artifacts/train-audit.json \
  --report artifacts/eval-report.json \
  --smoke artifacts/finite-smoke.json \
  --onnx models/assist-yolo.onnx \
  --model-id assist-yolo-v8 \
  --input-width 960 --input-height 576 \
  --classes 1 --min-confidence 0.45

deno task audit:train verify-manifest \
  --manifest models/assist-yolo.manifest.json
```

`--classes` defaults to `2` (legacy `direct_kill_marker` + `assist_marker`);
pass `--classes 1` for the single-class SpaceTB YOLO v8 `assist_marker` export.
The runtime derives the attribute count as `4 + classes`, so `[1, 5, N]` and
`[1, 6, N]` both decode.

Exit codes: `0` signed/verified, `1` admission failure (leak, incomplete report,
low precision, NaN smoke, hash mismatch), `2` invalid CLI input. The signer
re-reads the result through `loadVerifiedModelManifest()` so a manifest the
runtime would reject can never be written successfully.

### Truth-source boundary

`truth_schema.ts` makes the two truth sources structurally different:

- `splatnet_truth`: independent pure `kills`, `assists`, `deaths`.
- `scoreboard_truth`: only `k_plus_a` (the result screen's combined splats and
  assists) and `deaths`. Pure `kills`/`assists` fields are rejected by the type
  (`never`) and by the runtime parser.

`computeKillRecall` / `computeAssistRecall` accept only `SplatnetTruth`;
scoreboard rows can feed only `computeCombinedKillAssistRecall` and
`computeDeathRecall`. The result-screen counter is never treated as pure `A` (or
pure `K`) in a recall metric.

### Report completeness contract

A visual evaluation report that claims a pass must include:

- `metrics.precision` and `metrics.recall` in `[0, 1]`,
- `confidence_jitter` with `mean_abs_delta` / `p95_abs_delta` / `max_abs_delta`
  / `stddev`, or at least two raw per-frame samples,
- `frame_samples.hits` and `frame_samples.missed_enemy_death_window` non-empty
  image paths. The CLI checks that the files exist.

```sh
deno task audit:eval-report --report artifacts/yolo-eval/report.json
```

Missing evidence exits `1`; `--no-check-files` only skips the on-disk image
check (useful for schema-only CI fixtures).

All three contracts run in `deno task verify:self`, `deno task check` typechecks
their modules, and `verify:static` proves the clean fixture passes, the leaky
fixture fails with its `video_id`, and an incomplete report is rejected. The
result is zero UI change and no new runtime dependency.

## Truth schema

```json
{
  "match_id": "2026-11-29_07-04-37",
  "result": {
    "outcome": "LOSE",
    "turf_p": 1360,
    "splats_and_assists": 16,
    "deaths": 7,
    "specials": 4
  },
  "events": [
    { "event": "kill", "t": 154.3, "victim": "..." },
    { "event": "death", "t": 156.3 }
  ]
}
```

`result` is read from the game's personal result screen (the first counter
combines splats and assists, so it is named `splats_and_assists`). `events` are
manually verified onset rows: `kill` rows come from the feed's `击倒了<name>!`
message, `death` rows from a frame showing either the centre `因…而阵亡` banner
or the bottom-right `离复活还剩0X秒` countdown. Events may be empty when only
the final totals are known; the event metrics then stay empty while the count
checks still run.

## Prediction schema

JSONL, one event per line:

```jsonl
{"event":"kill","t":154.3,"victim":"...","kills":4,"deaths":1}
{"event":"death","t":156.3,"kills":4,"deaths":2}
```

Only `event` (`kill`/`death`), `t` and `victim` are used here.

## Commands

```sh
# one pair
python video-analyzer/eval/events.py \
  --pred out/2026-11-29_07-04-37.jsonl \
  --truth video-analyzer/eval/truth/2026-11-29_07-04-37.json \
  --match-id 2026-11-29_07-04-37

# leave-one-match-out: pred/<match_id>.jsonl + truth/<match_id>.json
python video-analyzer/eval/events.py \
  --pred-dir out/pred \
  --truth-dir video-analyzer/eval/truth

# machine-readable
python video-analyzer/eval/events.py ... --out out/report.json
```

## Metrics

- Event TP/FP/FN with one-to-one matching within `--tolerance` seconds.
- Precision / recall / F1 per kill and death.
- `pred_count - truth_count` and `exact_count`.
- Per-match table plus aggregate TP/FP/FN.

The tolerance is an evaluation parameter, not a recognition threshold. It must
not be used to tune the pipeline against the same matches. Kill matching is
victim-aware; a kill row that stays on screen for several seconds is one event
(the feed tracker emits its onset).

## OCR + HUD + context in the loop

`ocr_temporal_adapter.py` builds temporal observations from real `SplatoonOCR`
fields, the HUD detector and the screen-context classifier
(`video-analyzer/detect/models/context_mnv3l_512.onnx`). The annotation is no
longer in the signal path; death, respawn and kill-feed OCR run over the whole
battle and are **not** gated by truth windows.

```sh
python video-analyzer/eval/ocr_temporal_adapter.py \
  --video "recordings/2026-11-29 07-04-37.mkv" \
  --hud-jsonl "$env:TEMP/hud-m1129.jsonl" \
  --out "$env:TEMP/m1129.ocr.observations.jsonl"

cd video-analyzer
python -m temporal predict --model temporal/models/hmm.json \
  --observations "$env:TEMP/m1129.ocr.observations.jsonl" \
  --out "$env:TEMP/m1129.ocr.pred.json"

cd ..
python video-analyzer/eval/from_temporal.py \
  --prediction "$env:TEMP/m1129.ocr.pred.json" \
  --out "$env:TEMP/m1129.ocr.pred.jsonl"

python video-analyzer/eval/events.py \
  --pred "$env:TEMP/m1129.ocr.pred.jsonl" \
  --truth video-analyzer/eval/truth/2026-11-29_07-04-37.json \
  --match-id 2026-11-29_07-04-37 \
  --kill-tolerance 3.0 --death-tolerance 1.0
```

`--hud-jsonl` is optional. Generate it with
`python video-analyzer/detect/infer.py`; it is used as positive evidence only
when the context classifier abstains. The context model owns `hud=false` while
the X-map is open.

The kill-feed row persists for several seconds. OCR reports its onset, while the
manual gold row is sampled later; use a 3 s identity-aware window for kills and
1 s for deaths. This is an evaluation tolerance, not a recognition threshold.

## Current truth

`truth/2026-11-29_07-04-37.json` is now **full-match** truth for the battle
(64.0-371.0 s):

- **7 deaths** (130.0, 158.0, 208.0, 267.4, 314.0, 347.0, 362.9), each confirmed
  on a frame with the banner or the countdown.
- **12 kill-feed rows** (97.5, 107.88, 110.5, 156.0, 189.0, 193.38, 219.38,
  252.88, 256.5, 303.38, 311.0, 341.0), each verified against the feed.
- The result screen at 400 s shows **16 splats+assists, 7 deaths, 4 specials,
  1360p, LOSE**. The 7 result-screen deaths match the seven verified frames
  exactly. The first counter combines splats and assists, so 16 is not directly
  comparable to the 12 direct `击倒了` rows; the remaining four are most likely
  assists.
- The old live overlay reported 9 kills / 10 deaths at 375 s and disagrees with
  the result screen. It is not truth.

## Latest result (in-sample wiring check)

> **m1129 is context-train and the HMM was fitted on m1129.** This result proves
> the OCR/context/temporal wiring, not generalization. Use the held-out
> count-level table below for the real gate.

Real OCR + HUD detector + context classifier, m1129 (no annotation in the signal
path):

| match               | kill P | kill R | kill F1 | death P | death R | death F1 |
| ------------------- | -----: | -----: | ------: | ------: | ------: | -------: |
| 2026-11-29_07-04-37 |  1.000 |  1.000 |   1.000 |   1.000 |   1.000 |    1.000 |

`kill TP/FP/FN = 12/0/0`, `death TP/FP/FN = 7/0/0`, one session (63.7-412.2 s;
the result screen stays up to the end of the capture), no false reset at 173.8
s. The context classifier's held-out m0304 result is 0.9952 accuracy / 0.9956
macro F1 at 12.61 ms p95. The exact artifacts for this run are committed in
`reports/` (`m1129.ocr.observations.jsonl`, `m1129.ocr.pred.json`,
`m1129.ocr.events.jsonl`, `m1129.ocr.eval.json`).

Caveats: this is one match; leave-one-match-out and the live ONNX/Deno path are
not done. The context model still has measured m1129 false positives (one
`finish_banner` frame at 67.0 s and pre-battle `map_open` on the loading/intro
map); the adapter's state guards handle them. Do not quote these numbers as
full-match recall on unseen captures.

## Held-out count-level check

The truth files for m0536/m0810/m0643 contain final personal K/D but no event
rows, so the evaluator reports counts and leaves event P/R/F1 empty. HMM is
held-out on all three; m0536 is also held-out for the context model, while
m0810/m0643 are context-train.

| match | truth K/D | pred K/D | kill error | death error | sessions |
| ----- | --------: | -------: | ---------: | ----------: | -------: |
| m0536 |    10 / 7 |   10 / 7 |          0 |           0 |        1 |
| m0810 |     9 / 8 |    8 / 8 |         -1 |           0 |        1 |
| m0643 |     9 / 9 |   0 / 12 |     **-9** |      **+3** |   **11** |

m0536 is a real positive; m0810 misses one kill; m0643 fails (multi-scene /
layout / adapter lifecycle). This is why the new path is **not replacing the
live overlay yet**. See [`docs/lomo-eval.md`](../../docs/lomo-eval.md) and the
reports in `reports/lomo/`.

## Five-clip smoke gate (before the 13-clip AB run)

The full Golden AB run evaluates 13 recordings and can burn ~30 minutes before
it reports an obvious failure. `smoke_5clip.ts` is the Trust Pyramid tier 3
preflight: five fixed, high-signal recordings run **strictly sequentially**
(concurrent Deno/ONNX/ffmpeg processes have produced rare `SIGILL` exits) and
must satisfy four hard invariants:

1. `D === truth deaths` (`D_err === 0`),
2. every event has `duration >= 0`,
3. the same kill card never repeats at an equal or earlier timestamp,
4. `sessions === 1`.

The fixed set is aliased and stable: `jp1`, `08-14`, `12-06`, `11-43`, `en1`. It
resolves through `$MEDIA_ROOT/golden_clips.json` and `$MEDIA_ROOT/truth/*.json`,
falling back to a timestamp-derived filename when the manifest is absent.

```sh
# full media root, default 10 fps (the live path's native rate)
deno task eval:smoke-5clip --media-root /Volumes/SSD/s3si-golden-media

# explicit manifest and output directory
deno task eval:smoke-5clip \
  --media-root /Volumes/SSD/s3si-golden-media \
  --manifest /Volumes/SSD/s3si-golden-media/golden_clips.json \
  --out artifacts/smoke-5clip

# run it as the fast-fail stage of a release/PR check
deno task eval:smoke-5clip --require-media
```

The command prints and writes `smoke_5clip.md` / `smoke_5clip.json` with the
comparison table:

```
| clip | K/truth | D/truth | sessions | anomalies | ms/frame |
```

Any violation exits `1` and names the exact event timestamp, for example
`kill_time_reversal at 101.5s — kill card id:3 at 101.5s after 101.5s`.

The runner retries a clip once after a native `SIGILL` (exit `-4` / `132`);
retries stay strictly sequential. `--fps` defaults to 10 because the current HMM
misses short death episodes at 2–5 fps; use a lower value only for explicit
debugging, not as a green gate.

When no Golden recording is reachable (GitHub Actions, a fresh clone) the gate
prints `missing_local_media` and exits `0`; it is a skip, never a fabricated
pass. `--require-media` turns that skip into exit `1` for a machine that is
supposed to have the media. A root with only some of the five recordings is a
real failure, not a skip.

## Golden clip AB gate

`golden_clips.json` holds 13 clips across zh-Hans/zh-Hant/ja/en and the four
ranked modes. Media resolves from env var -> local path -> a persistent local
media dir -> the `SpaceI5-950` LAN mount (`S3SI_LAN_ROOT`). A missing file is
reported as `missing_local_media`; a missing truth file as `missing_truth`;
neither is a pass.

Persistent local media and a local manifest take precedence when present:

- `S3SI_GOLDEN_MEDIA_DIR` (new) or `S3SI_GOLDEN_MEDIA_ROOT` (legacy) points at a
  directory of recordings; `$DIR/truth/*.json` is used for truth.
- `S3SI_GOLDEN_MANIFEST` or `--manifest` selects a manifest explicitly.
- Otherwise `$S3SI_GOLDEN_MEDIA_DIR/golden_clips.json` is used if it exists,
  then the repo `video-analyzer/eval/golden_clips.json`.
- Defaults probed automatically: `/Volumes/SSD/s3si-golden-media` and
  `~/s3si-golden-media`.

`golden_gate.ts` looks for the summary line anywhere in the runner's stdout and
falls back from `ms_per_frame` to `state.process_ms`, so older PR heads still
report a real frame time.

Run the five-clip smoke gate first. It is a strict subset in spirit and fails on
the same K/D/session class of regression, so a broken head never consumes the
13-clip budget:

```sh
deno task eval:smoke-5clip --media-root /Volumes/SSD/s3si-golden-media
deno task golden --main-dir .accept/golden-main
```

```sh
# one command: current checkout vs a main worktree, JSON + Markdown
git worktree add .accept/golden-main main
deno task golden --main-dir .accept/golden-main

# current checkout only; exit 1 if coverage/truth/media is incomplete
deno task golden --no-main --strict

# explicit persistent media and local manifest
S3SI_GOLDEN_MEDIA_DIR=/Volumes/SSD/s3si-golden-media \
  deno task golden --manifest /Volumes/SSD/s3si-golden-media/golden_clips.json
```

The report carries per-clip K/A/D, exact-match status, four-mode coverage and
median ms/frame with an absolute and a main-relative redline.
