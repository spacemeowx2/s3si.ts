# s3si GUI

A desktop shell for [s3si.ts](../README.md), built with
[MyGo](https://mygo.run/) and its native UI. It keeps several Nintendo profiles signed in at
once, uploads on a per-profile interval, and opens SplatNet 3 ("鱿鱼圈") for
each account in its own window.

The shell and the uploader update independently:

| Release tag     | Contents                                              | Updated by                  |
| --------------- | ----------------------------------------------------- | --------------------------- |
| `shell-v*`      | `s3si.exe` / `.dmg` / `.AppImage` / installer          | Signed in-app update        |
| `s3si-bundle-*` | `s3si.js`, `login-daemon.js`, `manifest.json`          | The app, in place           |

The shell uses MyGo's signed in-app updater (`shell-v*` releases); the
installer is still there for the first install. The installer ships one
bundle so the first run works offline. The app looks
for newer `s3si-bundle-*` releases in the repository configured under
**设置与更新** (default `spacemeowx2/s3si.ts`) and verifies every download
against the SHA-256 in `manifest.json`.

### NixOS

The Nix package pins the `.deb` that the release publishes. The release PR
prebuilds that exact `.deb`, pins its SHA-256 in `nix/s3si-gui.nix`, and the tag
workflow reuses the same bytes instead of rebuilding, so the flake and the
published installer always match:

```sh
# run without installing
nix run github:spacemeowx2/s3si.ts

# install into the user profile
nix profile install github:spacemeowx2/s3si.ts

# or, from a flake, add `inputs.s3si.url = "github:spacemeowx2/s3si.ts"` and
# use `nixpkgs.overlays = [ inputs.s3si.overlays.default ];`
```

The wrapper supplies GTK 4, WebKitGTK 6.0, `glib-networking`, Deno, ffmpeg and
`xdg-utils`, and patches the bundled Go binary with `autoPatchelfHook`. On
NixOS live capture lists `/dev/video*` (V4L2 capture cards and OBS Virtual
Camera) plus the X11 display when the selected ffmpeg has `x11grab`;
recording replay works everywhere.

## How it works

- **Deno is bundled.** `resources/<goos>-<goarch>/bin/deno(.exe)` is the
  runtime MyGo copies into the installed app. s3si.ts never uses Deno's
  installer, updater or the user's `PATH`.
- **Live overlay.** The sidebar's **实时识别 / Live overlay** page runs
  `video-analyzer/live_next/server.ts` with the bundled Deno and serves an OBS
  browser source at `http://127.0.0.1:8765/`. The ~0.35 MB script tree ships in
  the installer; the ~24 MB ONNX models download on first use into
  `<user data>/runtime/live/` and are verified against the release manifest.
  Live capture uses ffmpeg + DirectShow (Windows), V4L2 or X11 (Linux) and
  AVFoundation (macOS); every platform can also use the recording replay mode.
  On macOS the app declares a camera usage description and checks the Camera
  grant before Start, guiding a denied user to System Settings → Privacy &
  Security → Camera. ffmpeg's screen-capture pseudo-device is filtered out, so
  the app never asks for a Screen Recording grant it does not need. ffmpeg is
  not bundled: the live page can download the pinned `ffmpeg-static` b6.0 GPL
  build into `<user data>/runtime/ffmpeg/` or use an installed binary.
  `onnxruntime-node` is fetched into `video-analyzer/node_modules` on first
  start. The setup button prepares FFmpeg when needed, the models and the
  server dependency cache together. Updating shared components requires both
  analyzers to be idle.
- **Checking a blank source.** The dashboard reports incoming frames, match
  entry and OBS browser connections separately. **查看输入画面** shows a
  single frame with the clock region outlined. The preview stays in memory
  for up to 30 seconds and never enters the support log. Outside a match,
  **测试 OBS 显示** asks before showing a five-second marker on connected OBS
  sources. Viewers can see it. Check the source order if the marker is hidden.
- **Recording replay.** **录像回放 / Recording replay** starts another
  analyzer on its own temporary loopback port. It scans the file once as
  fast as possible. The highlighted part of the timeline is available for
  seeking as analysis advances. Click the analysis time to jump to the latest
  analyzed frame, or select a kill, death or assist marker. The event list
  on the right also includes battle boundaries, specials and wipeouts.
  Open **事件列表** to show it in a narrow window. Each player has
  its own clock, so pausing, seeking or looping never restarts analysis.
  Choosing another file replaces the recording only after selection. Capture,
  its OBS layout, LAN companion and battle history stay independent. The two analyzers share
  installed files and have separate language, frame rate, team counts,
  translation preferences and logs.
- **Name translation.** Each workspace has its own optional image-capable
  gateway and model. A remote endpoint requires approval in that workspace.
  Changing the endpoint or model invalidates that approval. The connection
  test sends a generated image. Failures leave original names visible.
- **LAN companion.** The live page's **局域网副屏 / LAN companion** card is
  opt-in. It binds the server to `0.0.0.0` and shares only the read-only
  `/companion` page and its WebSocket; layout writes, `/ws`, `/media`,
  `/healthz` and the OBS overlay keep rejecting non-loopback peers. The card
  mints a short token, lists private IPv4 addresses (virtual adapters, loopback,
  link-local and 100.64/10 filtered), and renders a QR locally for phones and
  tablets on the same Wi-Fi.
- **Overlay layout.** The live page's **悬浮层布局** card runs the overlay
  locally in edit mode, so panels can be dragged, scaled, hidden, compacted or
  reset even while the live server is stopped. Layouts live in
  `<user data>/overlay-layout.json`; an attached OBS browser source polls them,
  so changes apply without refreshing OBS.
- **One process per profile per run.** Each upload is
  `deno run -A --cached-only s3si.js -p <profile>/profile.json -e …`.
  A profile is never uploaded by two processes at once.
- **Profiles.** Credentials live in `<user data>/profiles/<id>/profile.json`
  (owned by s3si.ts); GUI metadata lives in `gui.json` next to it. The user
  data folder is `%APPDATA%\s3si` on Windows, `~/Library/Application
  Support/s3si` on macOS and `~/.config/s3si` on Linux.
- **Login.** macOS uses the default browser by default; after signing in,
  paste the `npf71…://auth#session_token_code=…` link back into the login
  dialog. Windows and Linux use the embedded window. The choice is an app-wide
  preference under **设置与更新 → Nintendo 登录**, not a per-profile setting.
  The `npf71b963c1b7b6d119://auth` callback is caught with `OnWillNavigate`
  (and by a preload script as a fallback) when the embedded window is used;
  either way the session token is written to `profile.json` before
  `--login-only` refreshes the SplatNet tokens.
- **Interface language.** Simplified Chinese, Japanese and English live in
  `i18n/{zh-CN,ja,en}.json`. The app-wide choice is under
  **设置与更新 → 界面语言**; **跟随系统** picks the first supported system
  language, falling back to English. It is separate from each profile's
  SplatNet `userLang` data language.
- **SplatNet.** Each profile gets a persistent cookie jar and a window
  showing `https://api.lp1.av5ja.srv.nintendo.net/?lang=…`, signed in by the
  profile's `gToken`.
- **Close to tray.** Closing the window hides it; quit from the tray menu.

## Development

Requirements: Go 1.27.3+, Node 22.6+ (or Bun) and Deno 2.x (only to build
the bundles).

On Linux the app needs GTK 4.14 or later and WebKitGTK 6.0 at run time
(Ubuntu 24.04+, Debian 13+, Fedora 40+). MyGo 1.0 replaced the GTK 3 and
WebKitGTK 4.1 backend with GTK 4 and WebKitGTK 6.0; the Debian, RPM and
PKGBUILD packages declare the new dependencies.

```sh
npm install
npm run fetch:deno     # downloads runtime for this machine into resources/
npm run bundle:s3si    # bundles s3si.ts + src/daemon.ts into resources/bundle/
npm run bundle:live    # copies live_next scripts into resources/live/
npm run dev            # mygo dev: rebuild and relaunch on Go changes
```

The window is native UI drawn by MyGo from Go, so there is no Vite server,
frontend build or webview for the main window. Run the view tests with
`go test ./...`; they render the profiles, battles and live pages, switch tabs,
open every dialog and fuzz the views in `ui.Tester` without opening a window.
`npm run generate:game-data` refreshes `game-data.json` from the public
SplatNet locale files when the game adds stages or weapons.

For an end-to-end check from the repository root, use
`deno task verify:parallel-journey <media-dir>` with the local golden media
mirror and pinned models. It runs two real analyzers, a camera adapter, a
Chromium page simulating the OBS host and two replay players. Use
`deno task verify:live-journey <media-dir>` to check marker expiry separately.
These short probes do not exercise a physical camera, an installed desktop
upgrade or a user's OBS scene.

## Building installers

```sh
npm run fetch:deno -- --all   # every platform's Deno, for a matrix build
npm run bundle:s3si
npm run bundle:live
npm run build                 # mygo build for the current platform
```

`npm run build` first checks that `resources/<goos>-<goarch>/bin/deno`
exists. MyGo 1.0 signs that helper with `deno.entitlements` and fails the
macOS build when it is missing, so run `npm run fetch:deno` after a fresh
clone or whenever the check names it.

Outputs are under `build/<goos>-<goarch>/`. MyGo produces a Windows installer
(NSIS), a macOS `.app`/`.dmg` and Linux packages. On macOS the bundled Deno is
signed with `deno.entitlements` so V8 can JIT under the hardened runtime; set
`macos.signingIdentity` / notarization in `mygo.config.ts` for distribution.

Releases are built by `.github/workflows/gui.yaml`:

- Open one release PR with the code and `CHANGELOG.md` changes.
- Run the **Prepare release** workflow on that branch:

  ```sh
  gh workflow run prepare-release.yaml -f version=0.9.0 --ref <branch>
  ```

- Download the prepared `.deb`, pin its hash, and record the artifact in the
  same PR:

  ```sh
  cd gui
  npm run prepare:release -- --version 0.9.0 --run-id <run-id>
  git add ../nix/s3si-gui.nix ../nix/release-artifact.json
  git commit -m "chore(gui): release shell-v0.9.0"
  ```

  The Nix check builds that exact `.deb`; no separate Nix PR is opened.
- Merge the PR and push the `shell-v*` tag. The tag workflow builds the other
  platforms and reuses the prepared `.deb` (verifying its SHA-256). Before
  publishing, it runs `deno task verify:support` against the actual Windows
  installer and tag commit. Open cases stay in the workflow summary. Record
  player recovery only after publication and confirmation on that version.
- Push an `s3si-bundle-*` tag to bundle and publish the uploader only.

### Writing user-facing `gui/CHANGELOG.md` entries

`gui/CHANGELOG.md` is shown **verbatim to Splatoon 3 players** in the in-app
update popup (and on GitHub Releases). Write every bullet from the player's
point of view, **never** like an engineering commit message or PR description.

Rules (enforced automatically by `CHANGELOG-USER-FACING` in `deno task verify:static`
from `0.11.3` onward):

1. **Describe the visible player benefit**, not how it was coded: what became
   smoother, more accurate, easier to read, or newly supported.
2. **Keep each bullet short** (1–2 plain sentences, `<= 220` characters).
3. **Never mention internal implementation details**: no source/model filenames
   (`*.ts`, `*.go`, `*.onnx`, `*.json`), no class/function/field names
   (`BattleClockEstimator`, `raw.result.kill`, `map_open`), no CLI flags
   (`--no-team`), and no ML/runtime/benchmark jargon (`ONNX`, `YOLO`, `OCR`,
   `Web Worker`, `DirectShow`, `Spatial-ROI`, `SHA-256`, `golden A/B`, `PR #180`).
4. **Use natural, plain language** (concise Simplified Chinese is preferred for
   the desktop app's primary player audience, or equally plain English).

Concrete examples:

- **Scene recognition fix**
  - ❌ Bad: *Upgrade `context_mnv3s_512.onnx` to Spatial-ROI MobileNetV3-Small on `video-models-v3` (7.17 MB, SHA-256 verified), fixing `map_open` (`27/27` holdout) with zero golden A/B regression.*
  - ✅ Good: *修复直播画面有悬浮层遮挡时，打开地图偶尔误判对局状态的问题，实时识别更稳。*
- **Live performance / stutter fix**
  - ❌ Bad: *Move live `assist-yolo.onnx` preprocessing and `session.run()` into a Deno Web Worker to avoid blocking ffmpeg pipe draining and DirectShow capture drops.*
  - ✅ Good: *优化实时识别流畅度，降低激烈对战时的画面卡顿与采集丢帧。*
- **Kill count alignment fix**
  - ❌ Bad: *Fix battle history truth alignment to use `raw.result.kill - raw.result.assist` instead of `kill_or_assist` and self-heal `live-matches.json`.*
  - ✅ Good: *修复对局记录中击杀数把助攻算在一起的问题，并自动修正之前保存的历史记录。*
- **Timeline / chart fix**
  - ❌ Bad: *Reject implausible intro timer OCR outliers in `BattleClockEstimator` by validating countdown decrements against `dt`.*
  - ✅ Good: *修复开局倒计时偶尔识别异常导致整局曲线时间轴错位的问题。*
- **Duplicate kill / buzzer-beater death fix**
  - ❌ Bad: *Anchor `feed_cards.ts` vertical fingerprint to `textInkCenterY` and run `#enemyReader` at 10 Hz for `#detectedPlayerSlot` recovery.*
  - ✅ Good: *修复连杀或画面偏暗时击杀播报偶尔重复计数的问题，并补全对局最后一秒阵亡时的死亡统计。*

## Project layout

```
gui/
  main.go            app lifecycle, tray, single instance
  core.go            profiles, scheduler, events
  profile.go         profile.json + gui.json handling
  runner.go          one Deno process per upload, streaming logs
  login.go           Nintendo login web view + JSON-RPC client
  splatnet.go        per-profile SplatNet window and cookies
  runtime.go         bundled Deno/s3si resolution
  live.go            live overlay process, models, ffmpeg and health polling
  lan.go             private LAN IPv4 discovery, companion token and bind host
  service.go         the app actions the native UI calls
  types.go           payloads shared with TypeScript
  resources/         icon, tray icon, bundled Deno, s3si and live scripts
  scripts/           fetch-deno.ts, build-s3si.ts, build-live.ts
  ui_app.go          native window shell, sidebar, events, shortcuts and toasts
  ui_profiles.go     profile header, status console, settings and quick setup
  ui_battles.go      battle history, localization and battle detail dialog
  ui_diagnostics.go  diagnostics dialog and issue filtering
  ui_live.go         live overlay workspace, layout editor and replay
  game-data.json     localized stages, rules, weapons and bosses
  ui_dialogs.go      create, consent, login, delete and update dialogs
  ui_theme.go        cards, stat tiles, status dots and spacing
  ui_i18n.go         embedded dictionaries and backend message translation
  i18n/              zh-CN, en and ja interface dictionaries
```
