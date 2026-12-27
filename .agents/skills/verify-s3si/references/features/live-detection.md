# Live recognition pipeline (L1/L2)

`video-analyzer/live_next/` — frame capture, ONNX context/assist models, OCR,
fixed-HUD readers, temporal FSM, roster/special/objective trackers and the
two-stage L1/L2 activation gate feeding the server and file runner.

## Sub-features

- capture: `camera.ts` one ffmpeg process with stacked native crops + 512x288
  context, bounded FIFO buffer (`--max-buffer-sec`, default 8 s), monotonic
  clock; Windows DirectShow, Linux V4L2/X11, macOS AVFoundation sources;
  `video-analyzer/live_next/camera_check.ts` synthetic ffmpeg check. Per-frame
  read/wait latency is tracked by `CaptureReadMonitor` (`health.ts`): a read
  > = 500 ms (or an in-flight wait >= 500 ms) sets `health.status = dropping`,
  > `reason = capture_blocked`, `capture_warning` and the `capture_read_ms` /
  > `capture_blocked_*` telemetry for 10 s; the GUI label warns that match
  > counts may be missing, and `/healthz`, `live.log` and the support bundle
  > carry the fields. Normal reads (< 50 ms) never warn.
- context-and-layout: `context.ts` MobileNetV3 screen state
  (`hud`/`map`/`finish`/`result`/`menu`), `entry_timer.ts` pre-session clock
  recovery for centred letterboxed input with auto layout, and `layout.ts`
  in-game icon offset. Check `entry_state`, `entry_suppressed`, `timer_source`,
  `timer_box`, `timer_confidence` and `timer_valid` under `/healthz.state`. A
  manual capture offset takes priority.
- ocr-and-temporal: `ocr.ts` timer/respawn/death banner/kill feed, multilingual
  feed grammars (`zh-Hans`/`zh-Hant`/`ja`/`en`/`auto`), death evidence per
  language; `temporal.ts` deterministic screen FSM + battle sessions.
- kill-feed-and-names: `kill_feed.ts` physical feed-card tracks, OCR label
  enrichment, double-kill stack decoding; `names.ts`/`text.ts` spelling
  clustering and optional vision LLM cleanup (`llm-name.ts`, disabled with
  `--no-llm` or unavailable gateway). `NameTranslationQueue` keeps eight pending
  rows at most, reuses confirmed identical names within a battle, and cancels
  prior-battle requests. `llm timing` reports queue and HTTP milliseconds
  separately. Translation never gates kill counts.
- roster-and-specials: `team.ts` 8-slot roster ledger (team K/D, alive, re-death
  floor): self/ally slots fold top-HUD icon evidence plus X-map badge evidence,
  while enemy slots 4..7 are advanced only by the top HUD; X-map enemy loadout
  rows are read for `deadEnemy`/logs but never write enemy slots (the assist
  gate requires a pure top-HUD enemy alive->dead transition, so sliding X-map
  rows cannot fabricate phantom kills or deaths). `special_hud.ts` fixed-HUD
  special-ready/cast/death-with-special/wipeout events; `special_hud_check.ts`
  pixel/cost forensics.
- objective: `objective_score.ts` ranked remaining counters/penalties/lead,
  monotonic confirmation contract, mode hint latch from pre-battle rule banner
  (`mode_hint.ts`), Turf War/unreadable stay null; `objective_check.ts` CLI.
- two-stage-gate: `two_stage_gate.ts` runs L1 HUD/FSM/enemy-death gate every
  frame and only runs assist YOLO at L2 inside enemy-death/kill-feed activation
  windows or a 410 ms early icon probe. The probe never produces a death. A fast
  pan can carry a marker across an edge. Each detection gets one track and each
  track gets one vote per frame. A moving badge can cross two missed samples
  when one axis still agrees with its predicted motion. A new strong edge badge
  gets one extra confirmation if a frame is available before the next regular
  read. The icon-only reader samples at up to 5 Hz. A finish recovery requires
  two distinct player-slot correlations, a fresh transition and the normal
  minimum interval between deaths. Confirmed living icons override dark tiles.
  `PipelineState.assist_l2` exposes evaluated ratio; NaN/Inf output throws
  structured error.
- assist-clock: `domain_types.ts` branded `WallTimeSec`/`PlayfieldTimeSec`/
  `NormX`/`NormY`/`Px`; `playfield_clock.ts` single monotonic clock pausing on
  map/death cam; `assist_episodes.ts`/`assist_events.ts` event machine ticks
  every frame (even empty detections), dedupes flicker, static-HUD threshold 6
  s.
- model-admission: every ONNX requires sibling `.manifest.json` verified by
  `model_manifest.ts` (SHA-256, input geometry, `zero_leakage`, `audit_passed`,
  `finite_smoke_passed`, canonical task `assist-marker`); schema shared with
  `video-analyzer/schemas/model_manifest.py`; dev-only
  `S3SI_ALLOW_UNVERIFIED_MODEL=1` bypass must never ship.
- runner-pipeline: `pipeline.ts` event-scheduled OCR/observations/events/state;
  `run_file.ts` offline analyzer (`--file`, `--start`, `--duration`, `--fps`,
  `--team`, `--no-assist`, `--auto-layout`, `--ui-lang`, `--trace`,
  `--record-observations`, `--obs-out`).

## How to get to it (user POV)

Live capture via the GUI Live page or
`deno run -A video-analyzer/live_next/server.ts --source "OBS Virtual Camera"`;
recordings via `run_file.ts` or the GUI Recording Replay / `/player`. All of
these consume the same pipeline modules and publish state/events to the overlay
and GUI health endpoint.

## Driving it with verify-s3si

```bash
# analyzer unit + trace tests (460 tests, no video/models needed)
deno task --cwd video-analyzer test
deno task verify:trace

# pipeline static guardrails (kernel boundary, assist tick/clock, pixel anchors)
deno task verify:live-lint

# runtime checks: model downloader SHA-256 mirror + synthetic ffmpeg camera
deno task verify:runtime --out artifacts/e2e-runtime

# Compare direct battle entry with entry after a result screen, at full and
# inset size. Requires the local 2026-12-01 08-07-44.mkv and pinned models.
deno run -A --config video-analyzer/deno.json verify/live-entry.ts "$S3SI_GOLDEN_MEDIA_ROOT"

# Drive the same inset clip through the live camera reader, real server and
# overlay in Chromium. Set CHROME_BIN if necessary, especially on Windows.
deno run -A --config video-analyzer/deno.json verify/live-journey.ts "$S3SI_GOLDEN_MEDIA_ROOT"

# real recording analysis on a short slice (needs models + ffmpeg)
deno run -A video-analyzer/live_next/run_file.ts \
  --file "/Volumes/SSD/s3si-golden-media/2026-11-29 07-04-37.mkv" \
  --start 60 --duration 30 --out /tmp/s3si-run.jsonl
```

- Pure tests (`entry_timer.test.ts`, `two_stage_gate.test.ts`,
  `domain_types.test.ts`, `assist_trace.test.ts`, `temporal.test.ts`,
  `feed_cards.test.ts`, `roster.test.ts`, `special_hud.test.ts`,
  `objective_score.test.ts`, `model_manifest*.test.ts`) are the deterministic
  proof for logic/schema changes. Add regression tests there.
- `assist_trace.test.ts` / `verify:trace` replays fixtures through the
  production state machine and asserts event conservation; use it for assist
  changes rather than a single video.
- Real video/model runs are heavy or require downloaded weights; without models
  `video-analyzer/models_b4/assist-yolo.onnx` inference is an unreachable path
  on this checkout — state that and rely on fixture/model-admission tests plus
  `replay:kernel` (model-free). Heavy golden A/B runs belong on the designated
  golden-eval host.

## Gotchas

- A connected browser and steady frame rate can coexist with no session.
  `verify/live-entry.ts` expects no activation on the result screen and one
  session on the ensuing battle. A replay of recorded observations starts
  downstream of this decision. The short file probe does not exercise Windows
  DirectShow, OBS source selection or overlay visibility.
- `verify/live-journey.ts` builds a Go device adapter in a temp directory and
  uses an ephemeral loopback server. It simulates the camera input and
  Chromium's OBS host marker only. The real pipeline must keep the HUD hidden on
  results, open one session, and show K/D with a recovered inset clock. The
  unauthenticated preview must return 404. The desktop request must return a
  fresh no-store frame with the recovered timer marked. Inspect
  `artifacts/live-journey/result.json` and the rendered overlay in `live.png`.
  The input frame stays in memory. Windows hardware and OBS scene composition
  require separate validation.
- Model weights are downloaded on demand and `.onnx`/`.onnx.data` are not in
  git; a missing model is not a code bug, but `assist_yolo` checks degrade to
  zero assists where allowed. Never set `S3SI_ALLOW_UNVERIFIED_MODEL=1` for
  evidence.
- No reader may close a battle on a fixed timer; only explicit timer/HUD/timer
  evidence governs sessions. The assist state machine must tick on every frame
  even without detections — `LIVE-ASSIST-TICK` guardrail names the fix.
- One `PlayfieldTimeSec` clock feeds tracker/gate/consumers; mixing wall time or
  `frame.t` is a type/lint failure. Don't "fix" it by casting.
- X-map enemy rows are diagnostics/logs only; they never move enemy slots 4..7.
  A test expecting an X-map row to open/close an enemy death is asserting the
  pre-#201 bug (`roster.test.ts` pins both the X-map read and the returning
  top-HUD alive->dead transition).
- Overlay/hydrate behavior depends on event schema; changing event fields
  requires updating server hydrate, overlay/companion renderers and their tests
  together.
- `--no-team` disables team ledger output in `run_file.ts`, but special-HUD
  top-strip reading needs the strip; don't assume it removes all top-HUD work.
- Heavy frames/CPU spikes can look like missing features; check `/healthz`
  (`lagging`/`dropping`) and FIFO buffer settings before debugging recognition.
  `dropping` + `reason: "capture_blocked"` means the capture link itself stalled
  (e.g. OBS GPU adapter error 43), not that ONNX inference is slow: kills/deaths
  may be silently missing from that window, so inspect `capture_blocked_reads` /
  `capture_blocked_total_ms` and `live.log` before trusting the match counts.
