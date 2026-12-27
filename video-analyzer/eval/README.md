# Event-level evaluation

Frame accuracy is not the product metric. A kill is one event, one card, one
overlay row. This harness matches predicted events to truth with a small time
tolerance and also compares the final per-match counts.

## Hard gates before training / publishing metrics

Two executable contracts protect visual-model work from silently grading itself:

| gate                  | module            | command                    |
| --------------------- | ----------------- | -------------------------- |
| truth-source boundary | `truth_schema.ts` | unit tests / typed imports |
| report completeness   | `eval_report.ts`  | unit tests                 |

### Model artifact manifest

The contract is `video-analyzer/schemas/model_manifest.schema.json`; `task` is
`assist-marker` (the exported class name `assist_marker` is normalised by the
loader, anything else is refused), and the Python exporter helper
`video-analyzer/schemas/model_manifest.py` builds and validates against the same
file. `live_next/model_manifest_schema.test.ts` fails if the TypeScript loader
and the schema disagree on a required field, an enum or a bound.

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

All contracts run in `deno task verify:self`, `deno task check` typechecks their
modules, and `verify:static` proves an incomplete report is rejected. The result
is zero UI change and no new runtime dependency.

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

## Golden clip AB gate

Use the private media mirror on S8845Box. Set `S3SI_GOLDEN_MEDIA_ROOT` to its
root, `BASE` to the separate baseline checkout, and `OUT` to an empty output
directory. Run from the candidate checkout. The repository manifest is a
development example. Release identities are frozen in `release_suite.json`.

```sh
deno task golden --release --main-dir "$BASE" --out "$OUT/low"
deno task golden --release --main-dir "$BASE" --out "$OUT/desktop" --fps 10 --team --validation-manifest "$S3SI_GOLDEN_MEDIA_ROOT/val_2026-12-15.json"
```

Both passes check 12 complete games against independent K/D/A labels and one
recording starting 117 seconds late against the baseline segment. The desktop
pass also checks four held-out games for any increase in absolute error per
field. Both sides record observations in the desktop pass. Use separate
directories for the event files and observations.

The report keeps two absolute metrics separate instead of a vague accuracy
score:

- `match_detected_rate` — clips where exactly one battle session was detected
  (`match_detected`). Detecting one session does not mean the counts are right.
- `exact_kad_rate` — clips with independent truth labels where every labelled K,
  A and D field matches exactly (`exact_kad`). The mid-match partial clip has no
  observable full-match counts, so it is excluded from this denominator.

Relative `delta == 0` parity is not enough. `golden_quality.ts` fails any
truth-labelled clip with an exact K/A/D mismatch or missing single session
unless it is explicitly registered in `golden_known_failures.json` with a
numbered id (`KF-001`, …) and a reason, and it enforces absolute floors
(`--min-exact-kad-rate`, default 0.90; `--min-match-detected-rate`, default
1.00). A registered failure does not hide a version below the floor. Use
`--known-failures <path>` or `S3SI_GOLDEN_KNOWN_FAILURES` to select another
allowlist; malformed or duplicate allowlist entries fail closed.

The gate alternates the first checkout by clip and runs one process at a time.
Both the median complete-match time per frame and the total elapsed time per
frame must stay within 15% of baseline and at most 140 ms. The last live
smoothing sample is unsuitable for timing an entire recording. Missing files,
repeated identities, incomplete coverage, missing counters, inconsistent event
totals or different frame counts block the release.
