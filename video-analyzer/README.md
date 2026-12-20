# s3si-video

A POV Splatoon 3 capture analyzer and live OBS/Bilibili overlay. The runtime is
TypeScript/Deno plus ONNX; Python is only used to train and evaluate models
offline.

Every visual decision is a per-frame model probability. No API kill/death count
is read at runtime, and no kill or death is decided by a pixel threshold,
connected component, prefix-x match or confirmation timer.

## What runs

The live path is `live_next/`:

- `live_next/camera.ts` — OBS Virtual Camera / recording -> stacked native crops
  (live latest-frame mailbox + monotonic clock; 5-region graph with
  `--no-team`).
- `live_next/context.ts` — multi-task screen context + top-HUD `(dx, dy)` offset
  model (`context_mnv3s_512.onnx`).
- `live_next/layout.ts` — per-battle median HUD offset aggregator
  (`HudOffsetAggregator`, zero extra inference).
- `live_next/ocr.ts` — single multilingual PP-OCRv5 mobile head
  (`ch_PP-OCRv5_rec_mobile_infer.onnx`) + `timer_digits.onnx` for timer,
  respawn, death banner, and kill feed.
- `live_next/temporal.ts` — causal 7-state HMM, bounded history, 1-to-1 feed
  tracker with slot continuity.
- `live_next/text.ts` / `live_next/names.ts` — shared text normalization and
  victim identity clustering (including kana dakuten normalization).
- `live_next/llm-name.ts` — vision LLM: padded RGB kill-card reader for
  canonical name, verb, and Chinese meaning.
- `live_next/pipeline.ts` — event-scheduled OCR, game-clock `battle_t`
  alignment, dynamic player-slot Finish recovery, observations, events, state.
- `live_next/server.ts` — local HTTP + WebSocket server (auto-reconnect + state
  hydration) for the OBS Browser Source.
- `live_next/eval_lomo.ts` — Deno single-source-of-truth LOMO evaluator across
  truth recordings.

`classifier/` and `detect/` are Python training/evaluation only; the deployed
ONNX files live in `models_b4/`, `recognition/models/`, `detect/models/` and
`temporal/models/`. `src/` is the original template/ROI baseline and is kept
only for historical comparison.

The previous scene/hudgate/kill-card live pipeline was removed; it remains in
git history before commit `020e5da`.

## Current results

Full replays of the recordings with `live_next/run_file.ts` (no roster):

| Recording                        | Personal K | Personal D | Truth                    |
| -------------------------------- | ---------: | ---------: | ------------------------ |
| `2026-12-01 08-07-44.mkv`        |          4 |          8 | SplatNet 4K+2A / 8D      |
| `2026-12-01 11-43-49.mkv`        |          5 |          3 | SplatNet 5K+1A / 3D      |
| `Replay 2026-12-01 13-08-35.mkv` |         12 |          8 | SplatNet 12K+1A / 8D     |
| `2026-11-29 07-04-37.mkv`        |         13 |          7 | annotation: 12 rows / 7D |

`07-04-37` (m1129) has a 2 Hz manual annotation of 12 feed rows, but the replay
contains a second stacked kill card at 190.9 s (`击倒了メちょこペロメ`) that the
annotation missed; the result screen's 16 splats+assists matches 13K+3A. It is
kept as 13 pending SplatNet confirmation.

Assists are counted live from the world death marker: Splatoon 3 draws a round
ink disc for an assist and a spiky burst for the player's own splat, and the
bottom feed never carries an assist row. `live_next/assist_yolo.ts` runs a YOLO
v8 on the 640x360 `marker` crop at 5 Hz and decodes either admitted export: the
single-class `assist_marker` model (`classes: 1`, `[1, 5, N]`) or the older
two-class `direct_kill_marker` / `assist_marker` model (`classes: 2`,
`[1, 6, N]`). `live_next/enemy_death_gate.ts` makes the result causal: a marker
only counts when an unconsumed top-HUD enemy `alive -> dead` transition sits
inside its ±1.5 s window, and a feed kill spends one of those transitions too.
One badge can flicker across the tracker's association gap, so a marker
re-detected at the same place within 1.5 s of the previous one is folded into
the same event instead of spending a second death. `live_next/assist_events.ts`
owns that whole decision (episodes + enemy deaths + the ±1.5 s window) and is
ticked on every frame — including frames with no detection — on one monotonic
`PlayfieldTimeSec` clock from `live_next/playfield_clock.ts`, which freezes with
the open map / death cam and maps back to `frame.t` exactly once, when the event
is emitted. A badge that disappears on its own is an assist however long it
lived (< 6 s); only a marker that never leaves is dropped as fixed HUD.
`state.assists` is the assist count, `state.kills_total` is `kills + assists`
(the result screen's counter), and `state.assists_filtered` reports markers the
gate rejected.

The deployed model manifests are described by one schema,
`schemas/model_manifest.schema.json`, shared by `live_next/model_manifest.ts`
and the Python exporter helper `schemas/model_manifest.py`. The event path is
pinned by `live_next/fixtures/assist_trace.json` and replayed by
`live_next/assist_trace.test.ts` (`deno task verify:trace`), which asserts
end-to-end event conservation without a model or a video decode. The kill
counter itself is unchanged.

The trained weights ship with the model release: `ensureModels()` drops
`assist-yolo.onnx` plus its audit manifest into `video-analyzer/models_b4/`.
Pass `--assist-model <path>` to run a different export. A present model without
a valid manifest is a hard error; a missing file logs once and runs with assists
disabled, so the pipeline never fails to start.

These recordings are regression replays, not a blind held-out set; m1129 is also
an HMM training match. Event-level leave-one-match-out on the remaining
recordings is still pending (see `docs/recognition-goal.md`).

## Layout

```
video-analyzer/
  src/                        legacy template/ROI baseline (offline only)
  live_next/
    camera.ts                 OBS camera / file -> stacked crops
    context.ts                screen-context classifier
    ocr.ts                    timer/respawn/death/feed readers
    temporal.ts               7-state HMM + feed tracker
    names.ts                  victim identity clustering
    llm-name.ts               vision LLM name + meaning
    overlay.html              transparent OBS Browser Source
    pipeline.ts               schedule + observations + events
    server.ts                 overlay HTTP + WebSocket
    run_file.ts               offline replay runner
  classifier/                 Python training; camera harvester for model data
  detect/, recognition/, temporal/
                              training code and deployed model files
  models_b4/                  icon3/mapgate/maprow + calibration
  audio/                      death-candidate audio calibration (offline)
```

## Run the live overlay

```sh
deno task --cwd video-analyzer live
```

On first run, `live_next/models.ts` automatically downloads the 6 ONNX models
(~34.8 MB) from the `video-models-v3` GitHub Release with SHA-256 verification
and caches them locally (gitignored). You can also pre-fetch them explicitly or
point at a mirror via `S3SI_MODELS_BASE_URL`:

```sh
deno task --cwd video-analyzer models
```

Add an OBS Browser Source with URL `http://127.0.0.1:8765/`, 1920x1080,
transparent. The overlay panels stay left of x=560; the feed reader uses the
bottom-centre kill feed at x=686..1285, y=790..1068 (four stacked cards).

Optional name translation is off by default. Setting `--llm-url` sends cropped
kill rows, recognized text and known names to your vision gateway. Set
`S3SI_LLM_API_KEY` for providers that require Bearer authentication. Remote
destinations additionally require `--allow-remote-llm`. See the
[translation settings and privacy notes](live_next/README.md#optional-name-translation).

Non-Chinese game UIs use `--ui-lang zh-Hans|zh-Hant|ja|en|auto` (default `auto`:
the first readable feed verb picks the grammar) for the localized kill-feed and
death grammar.

Replay a recording through the same live path (no capture device):

```sh
deno run -A video-analyzer/live_next/server.ts \
  --file "recordings/2026-11-29 07-04-37.mkv" \
  --start 60 --duration 360 --loop
```

See [live_next/README.md](./live_next/README.md) for the event schema, the OCR
schedule and the checks.

## Models (6 ONNX, ~34.8 MB on Release `video-models-v3`)

| model                               |     size | input               | job                                                      |
| ----------------------------------- | -------: | ------------------- | -------------------------------------------------------- |
| `context_mnv3s_512.onnx`            |  7.17 MB | `[N,3,288,512]` RGB | hud / map / finish / result / menu + top-HUD `(dx, dy)`  |
| `ch_PP-OCRv5_rec_mobile_infer.onnx` | 16.63 MB | `[N,3,48,W]` RGB    | multilingual zh/ja/en OCR (respawn, death, kill feed)    |
| `timer_digits.onnx` (+`.data`)      |  1.26 MB | `[N,1,32,32]` gray  | battle timer digits                                      |
| `icon3_v2.onnx`                     |  0.39 MB | `[N,3,50,70]` RGB   | dual-scale 4v4 top-HUD alive / dead / covered classifier |
| `maprow.onnx`                       |  0.21 MB | `[N,3,42,192]` RGB  | X-map plate / row alive / dead                           |
| `assist-yolo.onnx` (+`.manifest`)   | 10.22 MB | `[1,3,576,960]` RGB | full-frame assist-marker YOLO v8 (single class)          |
| `hmm.json`                          |     2 KB | feature grid        | 7-state temporal decode                                  |

Training data and commands are documented in
[live_next/README.md](./live_next/README.md) and
[classifier/REPORT.md](./classifier/REPORT.md).
