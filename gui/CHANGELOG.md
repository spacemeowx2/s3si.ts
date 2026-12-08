# s3si GUI

## 0.4.0

- Add a live overlay layout editor. Drag, wheel-scale, hide or reset the K/D,
  team, victims, timeline and multi-kill panels from the Live workspace; a
  compact preset hides the timeline and shrinks the remaining panels. Layouts
  persist in `overlay-layout.json` and reach an attached OBS browser source
  without refreshing it.

## 0.3.0

- Upgrade the desktop shell to MyGo 1.0 (`v1.0.0-beta.2`). The framework's
  native-UI rewrite does not change the GUI's web frontend, its Go bindings
  or its signed update manifests, so installed apps update in place.
- Linux now requires GTK 4.14 or later and WebKitGTK 6.0 (Ubuntu 24.04+,
  Debian 13+, Fedora 40+). MyGo 1.0 replaced the GTK 3 and WebKitGTK 4.1
  backend; the Debian, RPM and PKGBUILD packages declare the new
  dependencies.
- The Linux tray icon now uses D-Bus StatusNotifierItem instead of
  AppIndicator.
- `npm run build` checks for the bundled Deno runtime first and names the
  `fetch:deno` command when it is missing.

## 0.2.2

- Detect OBS processes separately from overlay WebSocket clients and distinguish
  "OBS running, overlay not attached" from "OBS not detected" with clear
  refresh guidance.
- Fix switching to recording replay mode while a live session is running, and
  make the replay card an interactive picker/player with progress and error
  states.
- Probe video codecs once in `/media`, remux H.264/VP8/VP9/AV1 MKV files to
  fragmented MP4, transcode HEVC/unsupported codecs to H.264 with automatic
  loading/retry UI, and answer `HEAD` requests without spawning ffmpeg.

## 0.2.1

- Improve live overlay pipeline buffering, OCR latency, death-screen detection,
  and player name matching so transient CPU spikes no longer drop kills/deaths
  or merge teammates sharing a clan tag.
- Add an integrated video + overlay replay player (`/player` and `/media`)
  embedded directly in the GUI's recording replay mode.
- Fix hung uploads by adding 30s request timeouts, transient retries, Windows
  WinINET system proxy pass-through, upload watchdogs, and a Cancel Upload
  action; allow editing and saving profile settings while an upload is running.
- Streamline onboarding with a 3-step Profile Quick Setup card, a simplified
  Live Workspace with collapsible diagnostics/logs, and updated zh-CN/en/ja
  translations.

## 0.2.0

- Add the live recognition page: start/stop the OCR/context/temporal overlay,
  copy the OBS browser source, watch battle K/D and latency, and stream logs.
- Ship the live scripts only; the ~24 MB ONNX models download on first use and
  are verified against the release manifest.
- Offer a one-click ffmpeg download (pinned ffmpeg-static b6.0, SHA-256
  verified) when no system ffmpeg is available.
- Add recording replay as a cross-platform fallback.

## 0.1.4

- Enable signed in-app updates for the GUI.
- Fix the first SplatNet window load on WebView2.
- Ship uploader 0.6.1 and keep raw build files out of releases.
