# OBS overlay browser source

The transparent 1920x1080 OBS Browser Source served by
`video-analyzer/live_next/server.ts` (`/` and `/overlay.html`), fed by WebSocket
and layout/health HTTP endpoints.

## Sub-features

- page: `overlay.html` renders K/D (`#kbox b`, `#dbox b`), alive counts
  (`#alive-self`, `#alive-enemy`), victim list (`#victim-list`), team status,
  objective counters/lead (`#objective-line`), post-match linger, multi-kill
  banner, and timeline (`#chart-panel` / `#chart`).
- websocket-state: `/ws` streams state/events; reconnect uses hydrate
  (`objectivePoints` timeline, recent `hydrate.events` including tactical
  events) so a Browser Source reload keeps history. Disconnect clears the HUD,
  scores, victims and banner before reconnecting.
- health: `/healthz` is the single pipeline verdict with fields status (`smooth`
  / `waiting` / `lagging` / `dropping`), reason, lag/process/fps/
  queue/capture-drop counters, ui_lang, mode, replay_url and current state.
  `clients` totals `obs_clients`, `preview_clients` and `replay_clients`. Only
  the OBS browser source reports `role=obs` via the OBS browser API. A plain
  browser, the editor and legacy live `/ws` clients count as previews.
- An authenticated desktop request can briefly show an OBS test marker outside a
  match after explicit confirmation. Only current OBS sockets receive the
  marker. It disappears after five seconds, at match entry or on disconnect. It
  never generates scores, battle events or replays.
- layout: `/layout.json` GET/POST (loopback) stores modules offsets/scales/
  visibility, `postMatchLingerSec`, `chartStyle`; overlay polls it (~1.5 s) so
  layout edits apply without OBS refresh; `?edit=1` turns the real overlay into
  a drag/scale/visibility editor with Compact/Reset and layout messages.
- chart-styles: `advantage` (zero-axis team-kill-diff area with personal K-D
  line, default) and `classic` (two-scale K/D lines); missing/unknown falls back
  to `advantage`; `#chart-panel[data-chart-style]` reflects mode.
- tactical-and-objective: fixed-HUD special markers (`special_ready`,
  `special_used`, `death_with_special`, `wipeout`) drawn on the timeline; ranked
  objective counters/penalties/lead from `state.objective`; Turf War and
  unreadable HUD stay null.
- In file mode, `/player` and `/replay` use `/ws?role=player` for the
  [recording timeline](replay-player.md) and `/media` for the video. They embed
  no HUD. The legacy standalone HUD remains available at
  `/overlay.html?replay=1` with `/ws?role=replay`.
- i18n: `--ui-lang auto|zh-Hans|zh-Hant|ja|en` chooses UI language; `/healthz`
  reports resolved `ui_lang`.

## How to get to it (user POV)

Start live capture and add `http://127.0.0.1:8765/` (or configured port) as an
OBS Browser Source at 1920x1080. The overlay appears transparent over the game;
in OBS it reconnects after restarts. Use `?edit=1` in a browser (or the GUI
Overlay Layout card) to arrange modules. Server CLI: `deno task live` or
`deno run -A video-analyzer/live_next/server.ts --source "OBS Virtual Camera"`.

## Driving it with verify-s3si

```bash
# CDP runtime check: overlay.html with fixture WS, zero console errors, screenshot
deno task verify:runtime --out artifacts/e2e-runtime

# fixed-viewport visual scenarios (overlay HUD, objective, classic chart)
deno task verify:ui

# Standalone recording HUD on a separate port (needs ffmpeg)
deno run -A video-analyzer/live_next/server.ts \
  --file "/Volumes/SSD/s3si-golden-media/2026-11-29 07-04-37.mkv" \
  --start 60 --duration 20 --port 18765 --no-llm --no-realtime
curl -s http://127.0.0.1:18765/healthz
# inspect http://127.0.0.1:18765/overlay.html?replay=1 in Chromium or CDP
```

- Verify selectors `#hud`, `#kbox b`, `#dbox b`, `#alive-self`, `#alive-enemy`,
  `#victim-list`, `#chart`, `#objective-line`,
  `#chart-panel[data-chart-style='classic']` and no console/page errors.
- For layout changes, POST `/layout.json` on the live server and assert the
  overlay's module style/visibility and `data-chart-style` update without
  reload. Restart and assert persistence via the layout file. In file mode, GET
  returns a read-only snapshot for the standalone HUD. POST and PUT must
  return 405. The timeline player has no layout controls.
- For health changes, drive `server.ts` with synthetic/delayed frames or inspect
  `/healthz` fields; do not rely on a fixed sleep. Evidence = `/healthz` JSON +
  UI pill state.
- `verify:runtime` currently drives overlay CDP with a fixture WebSocket; it
  skips with a warning if no Chromium binary is found (set `CHROME_BIN`). Quote
  that skip reason if real browser verification is blocked.

For a **real OBS host** check, launch a disposable portable OBS 31 or 33
instance offline with a private profile, an authenticated obs-websocket v5
listener and a new scene collection. Set `S3SI_OBS_QA` to the collection name
(`s3si-qa-` followed by 16–64 random hex digits), `S3SI_OBS_PORT` and
`S3SI_OBS_PASSWORD` in the test process. Use distinct loopback ports for OBS,
live (`S3SI_LIVE_PORT`) and replay (`S3SI_REPLAY_PORT`). The verifier refuses
ports 4455 and 8765, unauthenticated sockets, a different collection and active
recording or streaming.

Prepare one enabled Media Source (`ffmpeg_source`) in the current 1920×1080
scene. Feed only that source into the analyzer, excluding the HUD from the
camera input. Keep the default layout with `postMatchLingerSec` set to zero.
Drive the stages below in order using the same private output directory. The
launcher owns media playback, analyzer processes, OBS and any virtual camera.

```bash
deno task verify:obs-host <stage> <private-output-dir>
```

1. Start live capture on a looping result screen. Run `attach` to add the
   Browser Source on the live URL, then `idle` to prove transparency.
2. Play battle footage and run `battle`. Start replay on its own port and open
   its player. Run `parallel` to verify that each service keeps receiving new
   frames, with the player attached to replay and OBS attached to live. Stop
   replay, then run `after-replay` while the same battle runs.
3. Play the result screen for `after-battle`, a second battle for `next-battle`,
   then the result screen for `end`. Each visual stage waits up to 12 seconds
   for fresh live frames and compares the Browser Source, program and Media
   Source PNGs. During a result screen the Browser Source must be transparent.
   Check for score digits added to the game image since the game itself can
   contain both score colours. The Media Source reference stays in memory.
4. Run `cleanup` in a finally block to remove the test HUD by UUID. Stop the
   launcher's processes and discard its portable profile.

The launcher can import `runStage(stage, outDir)` and
`withOBS(async (request, sceneName) => ...)` from `verify/obs-host.ts`. Keep the
stage JSON and paired PNGs private. The score checks require matching orange and
blue glyph pixels over game footage. They test visibility and isolation.
Validate actual score accuracy separately against annotated clips.

### Windows upgrade and live match regression

For `win-live-entry-0116` on S8845Box, install 0.11.6 in an isolated profile.
Retain its file replay preference, OBS Virtual Camera selection, existing FFmpeg
and empty model cache across the upgrade. In the upgraded window select live
capture, click **一键准备**, wait for the nine models and the Windows runtime to
verify, then click **启动**. A click on a disabled button provides no evidence
of capture.

Use portable OBS 33.0.3 with the media source above. Play the complete
`2026-12-01 08-07-44.mkv` as the first match (4 kills, 8 deaths, 2 assists). Run
the parallel replay steps during play. Sample live health once a second through
results. Check the score glyph changes in the program after a kill in each
match. Restart with the 58-second sample starting at 90% scale. Use the local
test translation gateway for success, then HTTP 503.

Audit one private run with the original NSIS report, the stage files and
launcher summary in the proof directory, and the installer alongside its
build-time `installer-digests.json`.

```bash
deno task verify:windows-journey <native-result.json> <proof-directory> <installer.exe>
```

The audit reads existing evidence. Preserve failed launches and keep any
fallback copy in a separate directory. Record released builds and player
confirmation separately as described in `multi-surface-journeys.md`.

## Gotchas

- `overlay.html` is a real Web page, but the main GUI window is native Go; only
  the overlay/companion/player/preview pages are CDP-drivable.
- `/healthz.health.status` is the source of truth for the GUI's "running
  smoothly" pill: fresh server = `waiting`, upstream ffmpeg/dshow drops =
  `dropping`, stale analysis = `lagging`, healthy frames = `smooth`. Do not
  infer health from process existence or overlay pixels.
- Layout polling updates attached overlays; if you edit only a local preview and
  expect OBS to change, check `/layout.json` server-side persistence.
- `?edit=1` is for manual editing; OBS itself loads the plain URL. Don't ship
  capture with edit-mode UI visible.
- File replay without `--no-realtime` may run at 1x; for fast checks pass
  `--no-realtime` or `--start/--duration`. Keep tests short.
- Missing media/truth or missing models is an unreachable path for real
  inference; the fixture CDP check still proves rendering/wiring but not OCR
  accuracy.
- A browser with an injected OBS marker and the simulated WebSocket in
  `verify/obs-host.test.ts` only test their respective paths. Require the actual
  OBS run for host acceptance and a separate player confirmation for recovery.
- Do not leave `server.ts`/ffmpeg processes running; `doctor` reports whether
  port 8765 is occupied by a live server.
