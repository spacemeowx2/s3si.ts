# GUI live capture and recording review

## Sub-features

- **Live overlay** and **Recording Replay** have separate sidebar entries. Each
  owns its analyzer process, lifecycle, port, status, log and controls. Both can
  run at once. Switching workspaces preserves the player's position.
- The live guide prepares dependencies, selects a source and shows the OBS
  browser address. Setup progress and errors appear in either workspace.
  Repairing shared files requires idle analyzers.
- DirectShow accepts section-based device lists and newer per-device labels.
  Windows requires a listed video name. Linux uses V4L2 or X11. macOS uses
  AVFoundation camera devices and checks camera permission.
- Capture health distinguishes missing frames, waiting for the game HUD,
  unreadable timer, confirmation and active play. The OBS client count excludes
  previews and replay viewers. A one-shot local image shows the timer crop. The
  app clears it after 30 seconds or on leaving the view.
- **测试 OBS 显示** asks for confirmation outside a match. The marker appears on
  connected OBS sources for up to five seconds. Stream viewers can see it. A
  disconnected source, ordinary preview or replay cannot trigger the marker.
- An all-hidden layout can be made visible without resetting module positions,
  scale or style. Undo restores hidden modules. See
  [layout](gui-live-layout.md).
- Each mode has its own language, FPS, team counts, translation switch,
  endpoint, model and consent. Remote translation requires explicit approval
  bound to that destination and model. The connection test uses generated
  pixels. A failure leaves the original names visible. The translation guide
  explains the supported OpenAI-compatible request shape and gives provider
  setup paths for OpenAI, OpenRouter, Ollama and Magpie. An optional API key is
  stored locally and sent as a Bearer header, never in the URL or support
  report.
- Live, replay and the test button share one in-flight request per local gateway
  port. Other ports run independently. For loopback Qwen3.5 the client requests
  non-thinking mode. The GUI distinguishes model lookup, context exhaustion, and
  reasoning-only replies. Use `TestLiveTranslationSharedLocalModel` to exercise
  actual Deno processes.
- Live owns the OBS layout, offsets, startup and restart preferences,
  [LAN companion](lan-companion.md) and [match history](gui-match-feedback.md).
  The [replay player](replay-player.md) uses an ephemeral loopback address and
  has its own playback clock and saved layout. **录像布局** opens its editor
  without stopping playback or changing OBS.

## How to get to it (user POV)

Open **实时识别** in the sidebar, prepare the environment, start a capture
device and select its full name. For OBS Virtual Camera select the game source
alone. Put the browser source above the game at 1920×1080. If the HUD stays
blank during a match, use **查看输入画面** to check the clock and framing. Open
**录像回放** in the sidebar and choose a recording. Use the **More** menu in
each workspace to inspect the corresponding settings and log.

## Driving it with verify-s3si

Run the following from the repository root. The short video probes require local
models and `S3SI_GOLDEN_MEDIA_ROOT` pointing to the media mirror.

```bash
deno task doctor
(cd gui && go test -race -count=1 ./...)
deno task verify:live-entry
deno task verify:live-journey
deno task verify:replay-journey
deno task verify:parallel-journey
deno task verify:runtime --out artifacts/e2e-runtime
deno task verify:ui
```

- `TestLiveAndReplayProcessesRunIndependently` launches two test executables and
  checks both directions of stop, failure and restart.
- `TestLiveSettingsNeverOverwriteExperienceOptOut` checks persistence after an
  unrelated save and reload. `TestLiveTranslationReplayIsolation` checks that
  recording review cannot inherit live gateway approval.
- The short live probe substitutes only the camera and the OBS host marker. It
  passes actual frames through the analyzer, protected preview endpoint and
  browser HUD. The replay probe uses two real browser players.

## Gotchas

- Keep full video A/B runs on S8845Box. A simulated camera cannot establish the
  framing, permissions or performance of a player's real OBS scene.
- Keep existing user sessions running. Only stop processes started by a test.
- A readable timer with borders does not imply that every other crop is aligned.
  Check the team slots and kill feed as well as match entry.
- GUI setup uses shared local binaries and model files. An in-progress download
  has a cancel action and does not count as live capture.
- A web layout editor is temporary. A running replay keeps its own player until
  the replay stops. Neither starting nor navigating writes the old persisted
  `sourceKind` preference.
