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
- file-mode: `/player` / `/replay` serve the recording plus overlay (see
  `replay-player`); `/media` serves/remuxes recordings.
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
  reload; restart and assert persistence via the layout file. Replay uses its
  own default layout and returns 405 on writes.
- For health changes, drive `server.ts` with synthetic/delayed frames or inspect
  `/healthz` fields; do not rely on a fixed sleep. Evidence = `/healthz` JSON +
  UI pill state.
- `verify:runtime` currently drives overlay CDP with a fixture WebSocket; it
  skips with a warning if no Chromium binary is found (set `CHROME_BIN`). Quote
  that skip reason if real browser verification is blocked.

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
- Do not leave `server.ts`/ffmpeg processes running; `doctor` reports whether
  port 8765 is occupied by a live server.
