# Held-out count-level evaluation (first LOMO check)

Status: **not ready for live replacement.** This is the first held-out check of
the new OCR + context + temporal path on matches other than m1129. It measures
final personal K/D counts only; the truth files for these matches have result
totals but no event rows, so event P/R/F1 is not reported.

## Protocol

For each recording:

```powershell
python video-analyzer/eval/ocr_temporal_adapter.py `
  --video "recordings/<match>.mkv" --match <id> --fps 5 `
  --out "$env:TEMP/<id>.lomo.observations.jsonl"

cd video-analyzer
python -m temporal predict --model temporal/models/hmm.json `
  --observations "$env:TEMP/<id>.lomo.observations.jsonl" `
  --out "$env:TEMP/<id>.lomo.pred.json"

cd ..
python video-analyzer/eval/from_temporal.py `
  --prediction "$env:TEMP/<id>.lomo.pred.json" `
  --out "$env:TEMP/<id>.lomo.events.jsonl"

python video-analyzer/eval/events.py `
  --pred "$env:TEMP/<id>.lomo.events.jsonl" `
  --truth video-analyzer/eval/truth/<date>.json --match-id <id> `
  --kill-tolerance 3.0 --death-tolerance 1.0
```

The adapter uses the final context model, the OCR module, the 5 fps grid and a
2.5 Hz feed sample. The temporal HMM was fitted on m1129 only, so all three
matches below are held-out for the HMM. The context model's training split is
m1129 / m1127 / m0810 / m0643; m0536 is not in the context set, so it is the
cleanest held-out case. m0810 and m0643 are in-sample for the context model.

Truth is the final personal K/D from `validate.ts` / SplatNet or the result
panel. Empty `events` means **not event-labelled**, not "zero events"; the
updated evaluator reports counts and leaves event P/R/F1 empty.

## Results

| match | context  | truth K/D |   pred K/D | kill error | death error | sessions | note                   |
| ----- | -------- | --------: | ---------: | ---------: | ----------: | -------: | ---------------------- |
| m0536 | held-out |    10 / 7 | **10 / 7** |      **0** |       **0** |        1 | cleanest; exact counts |
| m0810 | train    |     9 / 8 |      8 / 8 |         -1 |           0 |        1 | one kill missed        |
| m0643 | train    |     9 / 9 |     0 / 12 |     **-9** |      **+3** |   **11** | failed                 |

Raw reports are in `video-analyzer/eval/reports/lomo/`.

## Deno replay (2026-12-05, consolidated 5-model stack + `--auto-layout`)

Consolidated 5-ONNX stack (~25.3 MB total, down from 9 ONNX / 49.7 MB):
`context_mnv3s_512.onnx` (context + top-HUD `(dx, dy)` offset),
`ch_PP-OCRv5_rec_mobile_infer.onnx` (single multilingual OCR head),
`timer_digits.onnx`, `icon3_v2.onnx` (dual-scale distilled icon classifier), and
`maprow.onnx`.

Evaluated with `video-analyzer/live_next/eval_lomo.ts --auto-layout` (10 Hz,
8-slot team ledger enabled, no roster) plus the blind live Clam Blitz recording
`2026-12-05 14-16-36.mkv`:

| match                 | role                                | primary session | span (s)    |   pred K/D | truth K/D |  pred TK/TD | truth TK/TD |         Δ K/D/TK/TD | offset |    fps |
| --------------------- | ----------------------------------- | --------------- | ----------- | ---------: | --------: | ----------: | ----------: | ------------------: | ------ | -----: |
| `m1129`               | in-sample                           | `#1`            | 63.9–378.0  | **12 / 7** |    12 / 7 |     37 / 35 |           – |   **0 / 0** / – / – | `0,0`  | 14.22† |
| `m0536`               | **held-out** (ctx+HMM)              | `#1`            | 8.3–318.3   | **10 / 7** |    10 / 7 |     33 / 24 |           – |   **0 / 0** / – / – | `0,0`  | 11.30† |
| `m0810`               | held-out HMM                        | `#1`            | 61.9–381.9  |  **9 / 8** |     9 / 8 | **29 / 22** |     28 / 22 |  **0 / 0 / +1 / 0** | `0,0`  | 13.55† |
| `m0643`               | held-out HMM                        | `#3`            | 240.3–541.0 |  **6 / 9** |     9 / 9 | **28 / 35** |     27 / 35 | -3 / **0 / +1 / 0** | `0,0`  | 21.36† |
| `2026-12-05 14-16-36` | **blind live** (Clam Blitz 5:20 OT) | `#1`            | 0.0–327.5   | **10 / 7** |    10 / 7 | **33 / 26** |     34 / 26 |  **0 / 0 / -1 / 0** | `0,0`  |  14.0+ |

- `†` All 4 LOMO matches ran 4-way parallel sharing CPU (+67% throughput over
  the 9-model stack; live single-stream `process_ms ≈ 8 ms` on i5-950).
- On the unseen blind Clam Blitz overtime match (`2026-12-05 14-16-36.mkv`,
  SplatNet `10K+2A / 7D`, team `34/26`), 7 of 8 individual player death counts
  matched SplatNet exactly (`26/26` ally, `33/34` enemy, 59/60 total), and
  dynamic player-slot correlation recovered the 7th personal death cut off 1.0 s
  before `Finish!`.

## Deno replay (2026-12-04, `eval_lomo.ts` + `--auto-layout`)

Single-source-of-truth Deno evaluation with
`video-analyzer/live_next/eval_lomo.ts --auto-layout` (10 Hz, 8-slot team ledger
enabled, no roster):

| match   | role                   | primary session | span (s)    |   pred K/D | truth K/D |  pred TK/TD | truth TK/TD |        Δ K/D/TK/TD | sessions | offset |   fps |
| ------- | ---------------------- | --------------- | ----------- | ---------: | --------: | ----------: | ----------: | -----------------: | -------: | ------ | ----: |
| `m1129` | in-sample              | `#1`            | 63.7–378.0  | **13 / 7** |   12* / 7 |     37 / 35 |           – |    +1* / 0 / – / – |        1 | `0,0`  | 8.54† |
| `m0536` | **held-out** (ctx+HMM) | `#1`            | 8.3–318.3   | **10 / 7** |    10 / 7 |     31 / 30 |           – |  **0 / 0** / – / – |        1 | `4,0`  | 11.50 |
| `m0810` | held-out HMM           | `#1`            | 61.9–381.9  |  **9 / 8** |     9 / 8 | **28 / 22** |     28 / 22 |  **0 / 0 / 0 / 0** |        1 | `0,0`  | 8.11† |
| `m0643` | held-out HMM           | `#3`            | 240.2–541.0 |  **6 / 9** |     9 / 9 | **27 / 35** |     27 / 35 | -3 / **0 / 0 / 0** |        5 | `-5,0` | 18.67 |

- `*` `m1129` includes the stacked kill card at 190.9 s (`击倒了メちょこペロメ`)
  missed by the 2 Hz manual annotation; 13K+3A matches the 16 splats+assists
  result panel.
- `†` `m1129` and `m0810` ran 4-way parallel sharing CPU; solo/2-way throughput
  on `m0536` and `m0643` is 11.5–18.7 fps (>10 fps real-time budget with team
  ledger enabled).
- **`m0810` improved from `8/8` to exact `9/8/28/22` (`Δ 0/0/0/0`)** after
  switching `FeedTracker` to same-frame one-to-one matching with a `>= 3` glyph
  guard on substring merges.
- **`m0643`** auto-calibrated `dx=-5, dy=0` (8/8 icons matched), keeping
  personal deaths (`9/9`) and team K/D (`27/35`) exact while personal kills
  dropped from 11 to 6 (`-3`, no over-counts; mid-run `--auto-layout` shifts
  `RosterTracker` windows immediately but cannot retroactively shift the
  already-spawned ffmpeg feed crop, whereas `--offset "-5,0"` shifts all crops
  from frame 0).

Reproduce:

```powershell
deno run --allow-read --allow-run --allow-ffi --allow-env `
  video-analyzer/live_next/eval_lomo.ts --auto-layout
```

## Deno replay (2026-12-01)

Count-level results from the full Deno path:

| match | context  | truth K/D |                             Deno K/D | kill error | death error | sessions |
| ----- | -------- | --------: | -----------------------------------: | ---------: | ----------: | -------: |
| m0536 | held-out |    10 / 7 |                           **10 / 7** |      **0** |       **0** |        1 |
| m0810 | train    |     9 / 8 |                                8 / 8 |         -1 |           0 |        1 |
| m0643 | train    |     9 / 9 | 14 / 11 total; likely session 11 / 9 |  ambiguous |   ambiguous |        5 |

m0536 and m0810 reproduce the Python adapter counts exactly, including the one
missed kill on m0810. The 8-slot icon/map ledger at 10 Hz matched team truth
exactly on both matches that have it: m0810 **28/22** and m0643's truth session
**27/35**. Team K/D is therefore enabled by default in the server. Raw event
files were scored with `video-analyzer/eval/events.py`; summaries are
`m0536.deno.summary.json`, `m0810.deno.summary.json` and
`m0643.deno.summary.json`.

The same recordings can now be replayed through the Deno path. m1129 is the
in-sample wiring check (1 session, 7/7 deaths, 12/12 kills, P/R/F1 1.0).

m0643 through the latch-free Deno path:

- 5 sessions, 14 kills / 11 deaths for the whole 909 s recording.
- The likely truth match is session 3 (240.0-577.5 s): **11 kills / 9 deaths**
  against truth 9/9. Death count is exact; kills are +2.
- Sessions 1, 2 and 4 contain zero events (recording tail / replay or menu
  screens that the context model still labels `hud`). They are phantom sessions,
  not additional matches.
- The old adapter on the same recording produced **0 kills / 12 deaths / 11
  sessions**. Removing the `battle_done` latch fixed the feed blindness, but
  replay/menu segmentation and the shifted-layout OCR are still unsolved.

Because the truth file has no event rows and the recording mixes replays/menus
with two real matches, there is no single-session event P/R/F1 for m0643 yet. Do
not treat the 9-death coincidence as a pass.

## What this proves

- The new path can produce exact final counts on a clean held-out match (m0536)
  in both Python and Deno. That is a real signal, not the in-sample m1129 run.
- It is **not** general enough yet: m0810 misses one kill, and m0643 still opens
  zero-event phantom sessions and over-counts kills in the likely truth match.
  The old live overlay would not be replaced by this.
- The m1129 1.0 is in-sample: m1129 is in the context train split and the HMM
  was fitted on m1129. It proves the wiring, not generalization.

## Likely causes to fix, in order

1. **Session segmentation.** The adapter latches are gone and fusion/HMM owns
   sessions, but m0643 still opens phantom sessions on replay/menu screens. The
   context model sees those screens as `hud`; a session needs an explicit
   replay/menu signal, not a post-hoc count filter.
2. **m0643 layout.** The old live README notes that 06-43 shifts the top-HUD
   rows. The OCR module still assumes a fixed 1920×1080 UI geometry; the feed
   and timer may be offset. The context model is anchor-free and is not the only
   issue.
3. **Eight-slot team ledger.** The new schema has no `slots` observation and no
   team K/D ledger. The old live server still supplies team Kills/Deaths and
   alive counts. Without this, the new path cannot replace the overlay even if
   personal events are correct.
4. **Full-chain budget.** 5 fps with every-frame death/respawn is a prototype
   schedule; the 10 fps path is over 100 ms. Add trigger scheduling before a
   live 10 fps claim.
5. **Event labels.** Add blind event rows for at least m0536/m0810 (kill feed
   and death UI) so event P/R/F1, not only counts, is measured. Do not label
   with model predictions visible.

## Non-goals

- This is not a SplatNet LOMO: the truth is the result totals already captured
  in `validate.ts` / the result panel.
- This is not a claim that OCR generalizes across layouts; m0643 shows it does
  not yet.
