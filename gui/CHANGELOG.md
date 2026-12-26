# s3si GUI

## 0.12.0

- 录像回放可以边分析边看。时间轴会显示已分析的范围，点击击杀、阵亡或助攻图标，或点右侧事件列表，就能跳到对应画面。
- 录像有了独立的播放器，暂停、拖动和循环播放都不影响分析。直播仍用原来的叠层布局。
- 修复快速转动视角时同一次助攻可能被重复计算、两次助攻挨得很近时可能漏算的问题。
- 修复对局结束前阵亡偶尔没计入战绩，以及画面突然变暗时误报带大招阵亡的问题。
- 修复部分搭载 Apple 芯片的 Mac 打开 MKV 录像时可能意外退出的问题。

## 0.11.9

- 本机模型首次加载时会多等一会儿。直播和录像共用本机翻译服务时会排队翻译，减少超时。
- 翻译失败时仍显示原名。现在可以看到模型未加载、上下文不足或只返回思考内容等具体原因和处理建议。

## 0.11.8

- 首次启动时，欢迎提示和「新建 Profile」「导入配置」按钮会在右侧内容区居中显示，调整窗口大小后也能保持居中。

## 0.11.7

- 新增翻译服务接入指引：可直接填写兼容接口和 API key，测试失败时仍保留原名。

## 0.11.6

- 击杀名单与总击杀数完全一致：修复部分对手名称被截断拆成多行或超出 4 人后漏算击杀的问题，完整保留所有击杀记录，并在合并出完整名称后自动归并计数。
- 更准的实时助攻统计：修复打开或关闭大地图时面板滑动误触发敌方阵亡导致的多算助攻问题。
- 录像回放分析提速约 35%–40%：大幅降低录像分析的帧处理耗时，本地复盘更快、更顺畅。

## 0.11.5

- 修复悬浮层「全部重置」与「紧凑模式」异常：点击后所有悬浮层模块会保持正常勾选与显示，不再意外隐藏。
- 设置新增「关闭主窗口时」选项：可在「最小化到托盘」与「退出 s3si」之间自由切换。
- 优化浏览器预览提示：未开始对局时浏览器预览会显示「等待对局开始」提示，不再一片空白，同时保持 OBS 透明源纯净不受影响。
- 优化局域网副屏提示：直播运行中关闭局域网副屏开关时，也会明确提示需重启直播后生效。

## 0.11.4

- 修复队伍状态与优势曲线偶尔不动的问题：解决部分机器首次启动后队伍识别和自动校准被意外关闭的问题，升级后会自动恢复正常，无需重新配置。
- 直播面板与录像回放状态完全独立：看完录像或回放过程中切回「直播面板」时，不再显示录像文件名、回放进度或误触发转圈，也不会影响开机自动启动直播。

## 0.11.3

- 全新界面体验：统一了页面标签页与侧边栏结构，账号导出设置改为勾选后才展开对应密钥，左下角新增一键「上传日志」入口，并移除容易引起误解的内核更新提示。
- 更准的实时击杀与阵亡统计：消除击杀提示条滚动引起的重复计杀，不再把日文队友的「やられた！」误算成自己阵亡，并支持中、日、英三语打开地图时的复活倒计时识别。
- 录像回放更流畅：修复 macOS 上 MKV 录像无法播放与画面一卡一卡的问题，回放统一按原速平滑同步，并大幅减少回放时的画面卡顿。
- 解决 Windows 权限与模型下载问题：修复修改悬浮层布局时界面卡死或提示拒绝访问的问题，优化模型下载速度、自动重试与系统代理兼容，并在设置里新增一键「修复权限」按钮。
- 上传到 stat.ink 时会区分桌面端与命令行来源，方便统计。

## 0.11.2

- Upgrade the bundled live scene classifier (`context_mnv3s_512.onnx`) to the
  Spatial-ROI MobileNetV3-Small model on `video-models-v3` (`7.17 MB`, SHA-256
  verified). Adding a stride-16 4-ROI spatial branch alongside global average
  pooling and rebuilding the training set without dirty bridged `map_open`
  labels fixes overlay-covered X-map recognition (`27/27` on the previously
  failing streamer holdout window, `0` bad full-VOD windows) while maintaining
  100% zero regression on the 13-clip multilingual golden A/B (`94K/30A/83D`,
  `13/13` single-session matches) and latency parity.
- Fix battle history and live-match truth alignment to use pure kills
  (`raw.result.kill - raw.result.assist`) instead of SplatNet's combined
  `kill_or_assist` counter, matching `stat.ink` and live kill-feed recognition.
  Previously aligned entries in `live-matches.json` self-heal automatically on
  first launch after upgrading so matches with assists no longer show false
  `K -A` discrepancies.
- Reject implausible intro timer OCR outliers in the live battle-clock estimator
  (`BattleClockEstimator`) by validating countdown decrements against elapsed
  wall time (`dt`) and guarding the initial fallback anchor, preventing a single
  pre-match OCR misread from offsetting `battle_t` for an entire match.

## 0.11.1

- Move live `assist-yolo.onnx` preprocessing, ONNX inference and decoding into a
  dedicated Deno Web Worker (`mode=worker`) with single-flight latest-frame
  scheduling, cached bilinear lookup tables and single-pass RGB crop extraction.
  `onnxruntime-node`'s `session.run()` previously blocked the main JS thread
  synchronously (~200–250 ms on mid-range CPUs) whenever an enemy death opened
  the L2 assist window, starving ffmpeg pipe draining and triggering DirectShow
  capture drops. Offline file replay stays synchronous and deterministic,
  `--no-assist` disables assist inference when needed, and startup logs now
  report the active assist model and worker mode.
- Fix tactical markers and chart timeline resets in both the LAN companion
  (`/companion`) and OBS overlay (`/overlay.html`): `special_used` diamonds and
  `death_with_special` rings now sit in a dedicated two-lane top gutter (`self`
  over `enemy`) above the `+max` gridline with deterministic overlap spreading
  and a compact shape legend instead of piling on top of the `+4` line.
  Backdated kill/death events no longer trigger mid-battle chart wipes or draw a
  fake `0:00` diagonal ramp, true clock resets clear tactical and objective
  markers together, and the x-axis range includes all tactical marker
  timestamps.

## 0.11.0

- Add a “send logs” button to the Live log card, the live error card and the
  per-profile diagnostics dialog. It uploads the app/runtime versions, the
  capture settings that matter for capture failures (source name, fps, port,
  toggles), and the tail of the live + profile logs to the share receiver
  (`POST /v1/logs`), then shows a report id the user can quote. Credentials
  (`iksm_session`, `gtoken`, bearer tokens, the LAN companion token) and the
  home directory are redacted before upload, the body is capped at 900 KB by
  dropping the oldest lines (the receiver accepts up to 1 MB), and the
  in-memory log ring keeps 2000 lines instead of 600 so a long ffmpeg failure is
  still in the bundle, and nothing is sent unless the user clicks the button.
- Replace the React + Vite web frontend with MyGo's native UI. The main window,
  profiles workspace, battle history, live overlay controls and every dialog are
  now Go views drawn by MyGo: no React, no webview for the app shell, no Vite
  build and no generated `S3SI` TypeScript client. The overlay layout editor
  keeps a web view only for the real `overlay.html` preview, whose edits go
  through one small Go bridge.
- Keep 0.8's player-facing surfaces in the native shell: the status console and
  overflow profile menu, the Battles tab with localized game data and VS/Salmon
  Run detail, the diagnostics dialog, the ⌘K palette and shortcut sheet,
  restored workspace/tab/profile navigation, and the macOS camera permission
  note.
- Native UI tests render the profiles, battles and live pages, switch tabs, open
  every dialog, follow a status update and fuzz the views without opening a
  window.
- Port 0.9's player-facing additions to the native shell too: the LAN companion
  card generates its QR offline from the selected private IPv4, the status
  console shows the upload phase, counters and progress strip (also in the
  sidebar), and the layout editor exposes the post-match hold seconds.
- Refresh the bundled live overlay: `video-models-v2` adds the single-class
  YOLO v8 assist-marker detector, enemy deaths now require 0.5 s of confidently
  alive evidence to close and a slot cannot re-die within 2 s, so an X-map
  status view no longer double-counts team kills. The model cache verifies the
  pinned SHA-256 digest instead of byte size, so same-size weight updates are
  downloaded and “models ready” only reports a verified cache.

## 0.10.1

- Bundle s3si core 0.6.2, which aligns the stat.ink v3 battle export with the
  current SplatNet 3 payload. The uploader now sends fields it used to drop:
  `series_weapon_power_after` from Anarchy Series `bankaraMatch.weaponPower`
  (Splatoon 3 v10.0.0+) with `series_weapon_power_before` chained from the
  previous battle of the same series when it used the same weapon, the paired
  `bankara_power_before` for Anarchy Open, and `conch_clash` (`1x` / `10x` /
  `33x`) for Conch Clash (ホラガイ争奪戦 / 海螺争夺战) Splatfest battles. Values
  that SplatNet 3 does not expose, such as `level_before/after` and
  `cash_before/after`, stay unset instead of being guessed.
- Fix the Splashcat export for Conch Clash: those battles are no longer
  mislabelled as a Dragon (10x/100x/333x) clout multiplier, and the multiplier
  is left unset for that mode.
- Stop sending `knockout` for Turf War and Tricolor Turf War, where stat.ink
  documents the field as meaningless and every battle previously stored `"no"`.
  Splat Zones, Tower Control, Rainmaker and Clam Blitz still send `"yes"` /
  `"no"`.
- No GUI behaviour changes: this release only refreshes the bundled uploader.

## 0.10.0

- Stop showing a green "running smoothly" pill while the capture is already
  losing frames. Upstream DirectShow drops (the `frame dropped!` lines and their
  `Last message repeated N times` summary) are now counted before the app ever
  sees a frame and reported as `capture_dropped_frames` /
  `capture_drops_recent`, so a bad capture reads "capture dropping" with reason
  `capture` instead of claiming the pipeline is healthy. Health also reports
  measured fps, total frames and last-frame age: a freshly bound server reads
  "waiting for picture" instead of green, 2 s without a frame reads "analysis
  stalled", and a measured rate under 70 % of target or a frame older than 1 s
  reads "falling behind". Capture drops and stalls outrank the warm-up
  exemption, so a degradation on the first second can no longer hide.
- Read all four ranked objective HUDs — Splat Zones, Tower Control, Rainmaker
  and Clam Blitz — and show the counters, remaining-score lead and penalties in
  the OBS overlay and the LAN companion's score bar. The rule is latched from
  the pre-battle banner (zh/ja/en), counters refuse implausible increases and
  hold through the X-map and death-cam gaps, and Turf War, the lobby, the result
  screen and unreadable frames stay blank instead of guessing.
- Draw tactical events on the top of the overlay: a special ready glow is
  confirmed over five frames against that team's quietest tile, casts appear as
  top-edge diamonds, and wipeouts as a dashed full-height line with a WIPE/WIPED
  flag. The companion flashes a white halo around the 4v4 alive dot whose
  special is ready, and each death row now carries the killer and whether that
  player held a special.
- Count kills from physical feed capsules instead of OCR text. Each row is
  tracked by a card-relative name-ink fingerprint (NCC over a 64x8 patch with a
  small translation search), kills appear at the bottom and older rows shift up
  one pitch, and OCR only votes kill/assist/death and enriches the label. A
  stage wipe, a HUD occlusion, an in-place replacement or a repeated spelling
  can no longer mint a second kill or swallow a real one; the previous
  name-string counting and recent-emit clustering are gone.
- Replace the 10-feature HMM probability tables with an explicit hysteresis
  state machine over HUD, timer, map, death and result signals. A match now
  survives 3 s of HUD occlusion instead of ending after 0.3 s, an explicit menu
  close still ends at 3 frames, and death episodes close on the respawn
  countdown, a new banner or a 7 s cap rather than a single unreadable frame.
- Re-lock the live overlay chart to two selectable styles: `advantage` (the
  zero-axis team-kill-diff area chart) or `classic` (the original two-scale K/D
  lines). The layout card has a selector, the choice is stored in the layout
  document and both styles stay in the shipped overlay.
- Default the game UI language to `auto` instead of forcing `zh-Hans`, and let
  the Live page (capture and replay) pick auto / zh-Hans / zh-Hant / ja / en.
  The choice is persisted in `live.json` and always passed through as
  `--ui-lang`.
- Admit detection models only through a signed manifest. Every assist ONNX now
  needs a sibling `<model>.manifest.json` that pins the bytes, declares the real
  input geometry and carries the zero-leakage/audit/finite-smoke verdict;
  non-finite outputs throw instead of decoding to a silent zero. The pipeline
  runs the cheap L1 HUD + enemy-death gate on every frame and the heavier L2
  detector only inside an enemy-death or kill-feed window, exposing
  `l2_frames_evaluated` / `total_frames`.
- Show what an upload is actually doing: the overview now renders the live phase
  (sign-in, fetching, checking, exporting, stat.ink battles or Salmon Run jobs),
  the destination, a determinate progress bar with counters and a short detail
  line, while the sidebar keeps a compact phase or `n/m` counter. The overview
  strip links straight to diagnostics.
- Score the live recognition against SplatNet truth. The Live page lists recent
  matches with recognized vs actual K/A/D, a diff chip and persistent local
  history; a mismatch can be reported with pre-filled reasons, a note and an
  optional Bilibili/YouTube/Twitch link plus timestamp. Match records stay on
  the computer, and the first launch or upgrade asks once before joining the
  experience program: accepting auto-reports only real mismatches, declining
  keeps single-match reports available, and no nicknames or frames are uploaded.

## 0.9.0

- Stop dropping kills when a match changes stage or the game swaps screens. Feed
  cards are now read from their own region of the frame instead of one stitched
  OCR pass, so a stage wipe, a menu sweep or a sudden layout change no longer
  loses the rows that were scrolling at that moment.
- Track each feed row as an instance instead of matching text: a kill card that
  survives the transition is counted once, rows that were cut in half by the
  change are merged, and deaths without a visible killer no longer widen the
  dedupe window enough to swallow real kills.
- Use a phone or tablet as a live companion screen. Turn on the LAN companion in
  the Live page, pick the private IPv4 the phone can reach, and scan the locally
  generated QR code: a dark, high-contrast K/D screen with match state,
  fullscreen and screen-wake-lock follows along on the same Wi-Fi. The token is
  minted locally and only enforced off loopback, and the OBS overlay server
  stays loopback-only — LAN peers get 403 on layout, WebSocket, media and
  overlay.
- Add a zero-axis team advantage chart to the live overlay: signed team K/D
  momentum over the match, drawn around a dashed zero baseline with the fill
  colour switching exactly where the line crosses, so a comeback or a collapse
  reads at a glance.
- Read Japanese and English footage. Kill feed, death line and victim names now
  parse for ja and en next to zh-Hans/zh-Hant, with
  `--ui-lang
  zh-Hans|zh-Hant|ja|en|auto` (auto locks on the first readable
  feed verb) and the detected language reported in the run result and
  `/healthz`.
- Hold the final panel after a match instead of hiding it with the result
  screen: the last K/D and team panel stay for a configurable 15 seconds by
  default (0–60 s in the live layout card, 0 restores the old behaviour), and a
  new battle clears the hold immediately so stale stats never carry over.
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
  English export still shows Chinese/Japanese names. A generated game-data table
  covers 40 stages, 5 rules, 5 bosses and 185 weapons;
  `npm run
  generate:game-data` refreshes it.
- Add a context-aware ⌘K command palette (recent commands, intent search),
  ⌘N/⌘1–3/⌘L/⌘↵, a `?` shortcut sheet and ↑↓ profile navigation. Pause/resume is
  optimistic with rollback and an inline Undo; clearing logs is deferred and
  undoable. The shell restores the last workspace, tab, profile and scroll
  position, and shows skeletons instead of empty flashes.
- Visual cleanup: neutral selected-profile cards, no partial accent strokes on
  rounded corners, flatter cards, one solid primary button.

## 0.7.0

- Live capture now works on macOS. AVFoundation lists cameras, capture cards and
  OBS Virtual Camera, and ffmpeg's desktop pseudo-device is filtered out, so the
  app asks only for the Camera privacy grant it actually needs. Before Start it
  checks that grant (the app owns it, not the ffmpeg child), requests it when
  undecided, and a denied grant shows a one-click System Settings → Privacy &
  Security → Camera button. The source picker starts empty instead of pointing
  at an opaque index, and the app declares `NSCameraUsageDescription` plus
  Continuity Camera enumeration.
- A capture that produces no frames for 20 s now fails with an actionable
  message instead of showing a running-but-frozen overlay.

## 0.6.0

- Live capture now works outside Windows: Linux lists V4L2 capture devices
  (`/dev/video*`, including OBS Virtual Camera) and an X11 display when the
  selected ffmpeg has `x11grab`; macOS lists AVFoundation devices. DirectShow
  behaviour on Windows is unchanged, and recording replay still works on every
  platform.
- Ship a Nix flake and `s3si-gui` derivation built from the released `.deb`. The
  release workflow pins the new version and hash and verifies the package with
  `nix build` before committing it.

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
- Note Veyra virtual cameras on the Live page: Veyra switches its virtual camera
  off after playback or a source change, freezing the picture while the session
  still reports running.

## 0.4.0

- Add a live overlay layout editor. Drag, wheel-scale, hide or reset the K/D,
  team, victims, timeline and multi-kill panels from the Live workspace; a
  compact preset hides the timeline and shrinks the remaining panels. Layouts
  persist in `overlay-layout.json` and reach an attached OBS browser source
  without refreshing it.

## 0.3.0

- Upgrade the desktop shell to MyGo 1.0 (`v1.0.0-beta.2`). The framework's
  native-UI rewrite does not change the GUI's web frontend, its Go bindings or
  its signed update manifests, so installed apps update in place.
- Linux now requires GTK 4.14 or later and WebKitGTK 6.0 (Ubuntu 24.04+, Debian
  13+, Fedora 40+). MyGo 1.0 replaced the GTK 3 and WebKitGTK 4.1 backend; the
  Debian, RPM and PKGBUILD packages declare the new dependencies.
- The Linux tray icon now uses D-Bus StatusNotifierItem instead of AppIndicator.
- `npm run build` checks for the bundled Deno runtime first and names the
  `fetch:deno` command when it is missing.

## 0.2.2

- Detect OBS processes separately from overlay WebSocket clients and distinguish
  "OBS running, overlay not attached" from "OBS not detected" with clear refresh
  guidance.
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
