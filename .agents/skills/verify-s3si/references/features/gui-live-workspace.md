# GUI live overlay workspace

Native Go **Live overlay / 实时识别** page: capture or replay a recording,
prepare dependencies, monitor pipeline health, share a LAN companion link and
launch embedded WebView surfaces (layout preview, replay player).

## Sub-features

- tabs: Live Dashboard, Matches (Recent Matches card), Overlay Layout, Recording
  Replay; tab switches are pure navigation and never overwrite the persisted
  `sourceKind`.
- setup-wizard: 3-step guide (environment: Deno scripts, ffmpeg, models; pick
  capture source and Start; add OBS Browser Source `http://127.0.0.1:<port>/` at
  1920x1080), per-step status and combined environment pill.
- capture-sources: platform enumeration — Windows DirectShow names, Linux V4L2
  `/dev/video*` + X11 (`x11grab`) when ffmpeg supports it, macOS AVFoundation
  devices with screen pseudo-device filtered out; canonical values
  (`v4l2:/dev/video0`, `avfoundation:1`) persisted while human labels show;
  macOS Camera permission preflight with open System Settings on denial.
- environment-prepare: Prepare / force re-download models (verified by digest,
  progress lines), download pinned ffmpeg-static build or pick an ffmpeg path,
  runtime root/log path/script version; missing-ffmpeg banner with action.
- dashboard-runtime: Start/Stop with lifecycle states (`stopped`, `preparing`,
  `starting`, `running`, `reconnecting`, `error`), running console with 4
  primary stat cards (K/D, alive, team, time) + collapsible health strip,
  stopped card, replay/start notices and auto-restart/failure handling.
- health-strip: uses `/healthz` verdict (`smooth`, `waiting`, `lagging`,
  `dropping`, reasons/lag/process/fps/queue/capture drop counters) and labels
  `OBS not connected` / `overlay not connected` / `OBS connected (N)`.
- configuration-editor: source picker, game UI language (`auto`, `zh-Hans`,
  `zh-Hant`, `ja`, `en`), OBS address/copy/open-preview, advanced dialog (port,
  fps, auto-layout, team K/D, assist, LLM gateway/model, loop, auto restart,
  start on launch, offsets, mirror URLs), changes auto-save.
- replay-tab: choose an MKV/MP4 recording, prepare environment, **Analyze &
  play**; embeds the server `/player` page in a 16:9 WebView while running,
  shows replay errors/notices, missing environment state, and opens the player
  in a browser; MKV is remuxed by ffmpeg.
- lan-card: LAN companion toggle, token/link copy, QR code (local generation),
  private IPv4 selection, Wi-Fi/firewall hints; changes take effect after a live
  restart (see `lan-companion`).
- live-logs: **More** menu opens Advanced, Live log and Refresh actions.

## How to get to it (user POV)

Click **Live overlay / 实时识别** in the sidebar (or ⌘/Ctrl+L). On Dashboard,
follow the 3-step guide: Prepare → choose source → Start, then paste the listed
OBS Browser Source URL. For recordings use **Recording Replay** tab: pick a
file, **Analyze & play**. **Overlay Layout** opens the layout editor card and
**Matches** opens Recent Matches. **More** holds Advanced and Live log.

## Driving it with verify-s3si

```bash
# native UI tests cover tabs, isolation, lifecycle, layout, LAN card, env
cd gui && go test ./...

cd gui && go test -run 'TestNativeLive|TestLive|TestStartKindFileDoesNotOverwritePersistedSourceKind|TestStatusPreparingReportsRunSourceKind|TestFileReplayUsesFallbackPortWhenConfiguredPortBusy|TestLiveCaptureBusyPortErrorPointsToAdvancedSettings|TestNativeLanCompanion|TestNativeReplay' ./...

# fixed native screenshots + runtime scenarios
deno task verify:runtime --out artifacts/e2e-runtime
deno task verify:ui

# real analyzer backend path (no GUI window), then inspect /healthz
deno run -A video-analyzer/live_next/server.ts --file \
  "/Volumes/SSD/s3si-golden-media/2026-11-29 07-04-37.mkv" --start 60 --duration 40 --no-llm --port 18765
curl -s http://127.0.0.1:18765/healthz
```

- Run `deno task doctor` first: it checks whether a previous live server still
  owns port 8765 and whether models/ffmpeg are present.
- Use `ui.Tester` with the test Core seams (`resourcesDir`, `runtimeOverride`,
  temp data dir) to verify state transitions, notices, settings persistence and
  source-kind isolation without real hardware. For real capture hardware, a path
  blocked by no camera/OBS Virtual Camera is an explicit unreachable path; cover
  file replay instead.
- For live backend behaviour, start `server.ts` on a free port with `--file` or
  a synthetic camera (`verify:runtime` uses a synthetic ffmpeg fixture) and
  assert `/healthz` + logs; stop the process afterward.
- `verify:runtime` checks model downloader SHA-256 mirror + synthetic camera +
  native views; quote its pass/fail per scenario.

## Gotchas

- Live capture and file replay are mutually exclusive; notices explain who owns
  the analyzer, and starting one stops/isolates the other. Do not expect live
  capture while replay is running.
- Tab selection does not change persisted `sourceKind`; only Start actions do.
  Tests assert this explicitly
  (`TestNativeLiveTabsSwitchWithoutMutatingSourceKind`).
- `--no-team` does not remove the fixed-HUD top strip reading (special tiles
  still need it); `--no-llm` only disables name cleanup.
- macOS live capture needs Camera permission only (screen pseudo-device is
  filtered); a denied permission path is an OS-manual path.
- Missing ffmpeg/models is a setup state, not an error crash; `doctor` reports
  absent build/runtime resources.
- Embedded WebViews exist only for layout preview and replay player; leaving the
  Live page destroys them. Don't assume a persistent WebView.
- Manual native window launch needs `npm ci` (mygo) and Go 1.27.3; use `go test`
  / `ui.Tester` for deterministic proof where possible.
