# s3si GUI

## 0.9.0

- Stop dropping kills when a match changes stage or the game swaps screens.
  Feed cards are now read from their own region of the frame instead of one
  stitched OCR pass, so a stage wipe, a menu sweep or a sudden layout change no
  longer loses the rows that were scrolling at that moment.
- Track each feed row as an instance instead of matching text: a kill card that
  survives the transition is counted once, rows that were cut in half by the
  change are merged, and deaths without a visible killer no longer widen the
  dedupe window enough to swallow real kills.
- Use a phone or tablet as a live companion screen. Turn on the LAN companion
  in the Live page, pick the private IPv4 the phone can reach, and scan the
  locally generated QR code: a dark, high-contrast K/D screen with match state,
  fullscreen and screen-wake-lock follows along on the same Wi-Fi. The token is
  minted locally and only enforced off loopback, and the OBS overlay server
  stays loopback-only — LAN peers get 403 on layout, WebSocket, media and
  overlay.
- Add a zero-axis team advantage chart to the live overlay: signed team K/D
  momentum over the match, drawn around a dashed zero baseline with the fill
  colour switching exactly where the line crosses, so a comeback or a collapse
  reads at a glance.
- Read Japanese and English footage. Kill feed, death line and victim names now
  parse for ja and en next to zh-Hans/zh-Hant, with `--ui-lang
  zh-Hans|zh-Hant|ja|en|auto` (auto locks on the first readable feed verb) and
  the detected language reported in the run result and `/healthz`.
- Hold the final panel after a match instead of hiding it with the result
  screen: the last K/D and team panel stay for a configurable 15 seconds by
  default (0–60 s in the live layout card, 0 restores the old behaviour), and a
  new battle clears the hold immediately so stale stats never carry over.
- Replace the React + Vite web frontend with MyGo's native UI. The main
  window, profiles workspace, battle history, live overlay controls and every
  dialog are now Go views drawn by MyGo: no React, no webview for the app
  shell, no Vite build and no generated `S3SI` TypeScript client. The overlay
  layout editor keeps a web view only for the real `overlay.html` preview,
  whose edits go through one small Go bridge.
- Keep 0.8's player-facing surfaces in the native shell: the status console
  and overflow profile menu, the Battles tab with localized game data and
  VS/Salmon Run detail, the diagnostics dialog, the ⌘K palette and shortcut
  sheet, restored workspace/tab/profile navigation, and the macOS camera
  permission note.
- Native UI tests render the profiles, battles and live pages, switch tabs,
  open every dialog, follow a status update and fuzz the views without
  opening a window.
- Port 0.9's player-facing additions to the native shell too: the LAN
  companion card generates its QR offline from the selected private IPv4, the
  status console shows the upload phase, counters and progress strip (also in
  the sidebar), and the layout editor exposes the post-match hold seconds.

## 0.8.0

- Rework the profile workspace around outcomes instead of raw logs: one status
  console (health, next run, last result, interval), one primary upload action,
  and a quiet overflow menu for SplatNet, the profile folder and deletion. The
  separate Logs tab is gone; raw output, issue filtering, copy-technical-info,
  open-file and clear now live in a diagnostics dialog reachable from the
  profile menu, error card, Settings → Advanced and ⌘K.
- Add a Battles tab backed by the local file exporter: win rate, recent K/D,
  day-grouped rows (result, rule, stage, mode, duration, K/D, weapon) and a tab
  count. New and imported profiles enable the file exporter by default; older
  profiles get a one-click enable. The home surface shows the latest three
  battles.
- Click a battle for the full record: VS scoreboard for both teams with K/D/A,
  specials, paint, weapons and awards; Salmon Run members, waves, eggs, boss,
  hazard level and job score.
- Localize stages, rules, weapons and bosses from stable SplatNet IDs, so an
  English export still shows Chinese/Japanese names. A generated game-data
  table covers 40 stages, 5 rules, 5 bosses and 185 weapons; `npm run
  generate:game-data` refreshes it.
- Add a context-aware ⌘K command palette (recent commands, intent search),
  ⌘N/⌘1–3/⌘L/⌘↵, a `?` shortcut sheet and ↑↓ profile navigation. Pause/resume
  is optimistic with rollback and an inline Undo; clearing logs is deferred and
  undoable. The shell restores the last workspace, tab, profile and scroll
  position, and shows skeletons instead of empty flashes.
- Visual cleanup: neutral selected-profile cards, no partial accent strokes on
  rounded corners, flatter cards, one solid primary button.

## 0.7.0

- Live capture now works on macOS. AVFoundation lists cameras, capture cards
  and OBS Virtual Camera, and ffmpeg's desktop pseudo-device is filtered out,
  so the app asks only for the Camera privacy grant it actually needs. Before
  Start it checks that grant (the app owns it, not the ffmpeg child), requests
  it when undecided, and a denied grant shows a one-click
  System Settings → Privacy & Security → Camera button. The source picker
  starts empty instead of pointing at an opaque index, and the app declares
  `NSCameraUsageDescription` plus Continuity Camera enumeration.
- A capture that produces no frames for 20 s now fails with an actionable
  message instead of showing a running-but-frozen overlay.

## 0.6.0

- Live capture now works outside Windows: Linux lists V4L2 capture devices
  (`/dev/video*`, including OBS Virtual Camera) and an X11 display when the
  selected ffmpeg has `x11grab`; macOS lists AVFoundation devices. DirectShow
  behaviour on Windows is unchanged, and recording replay still works on every
  platform.
- Ship a Nix flake and `s3si-gui` derivation built from the released `.deb`.
  The release workflow pins the new version and hash and verifies the package
  with `nix build` before committing it.

## 0.5.1

- Fix the live overlay layout editor: module toggles, compact and reset now sit
  on the card instead of inside the preview canvas, and layouts can be edited
  while the live server is stopped. The GUI writes `overlay-layout.json`
  directly and an attached OBS browser source picks up changes without a
  refresh.

## 0.5.0

- Replace every native select and the capture-source datalist with Radix-based
  dropdowns: Radix Select for the fixed choices (live fps, SplatNet language,
  update login mode and update language), and Popover + cmdk for the searchable
  capture picker. One implementation now renders the same panel in WebView2 and
  WKWebView, with keyboard navigation, collision handling and a shared style.
- The capture picker opens with an empty search and lists every enumerated
  DirectShow device. Chromium filtered the old datalist by the text already in
  the field, so a prefilled value hid every other device and "refresh devices"
  appeared to do nothing. A device name that was not enumerated can still be
  applied from the "use ..." row.
- Stop using `OBS Virtual Camera` as the capture-source placeholder; an empty
  field looked like an already selected OBS device.
- Note Veyra virtual cameras on the Live page: Veyra switches its virtual
  camera off after playback or a source change, freezing the picture while the
  session still reports running.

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
