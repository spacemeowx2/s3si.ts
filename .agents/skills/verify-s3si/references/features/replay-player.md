# Replay player and media serving

`/player` (alias `/replay`) recording playback with the live overlay stacked on
top, `/media` streaming/remuxing, and the GUI's embedded Recording Replay tab.

## Sub-features

- player-page: `/player` and `/replay` serve `replay.html`. Each viewer uses a
  single `/ws?role=player` connection to update the badge and 1920x1080 HUD on
  the 16:9 video. Pausing holds the HUD at that viewer's media time. Resuming
  plays queued updates in order. Manual seeks and pauses disable automatic
  skips. When analysis is slow, playback follows its measured speed. A stall can
  hold a frame for up to five seconds. Scores older than two seconds remain
  hidden. After a longer outage, the video slows down when analysis resumes so
  the HUD can catch up without rewinding.
- media-stream: `/media` serves the recording — mp4/m4v/webm with byte ranges
  (206); mkv/mov/ts/avi probed once with ffmpeg; H.264/VP8/VP9/AV1 remuxed to
  fragmented MP4 (`-c:v copy -c:a aac`), HEVC/other browser-unsupported codecs
  transcoded to H.264; `?video=h264` forces transcode; child process killed when
  client disconnects.
- server-file-mode:
  `server.ts --file <path> [--start s] [--duration s]
  [--loop] [--no-realtime]`
  feeds frames to the pipeline; `/healthz` exposes replay_url/media
  codec/duration; `--loop` repeats file; realtime is native 1x (legacy
  `realtime=false` settings normalize away).
- gui-replay-tab: Recording Replay tab picks a local recording, prepares
  environment/models, starts file-mode server, embeds `/player` in a 16:9
  WebView while running, shows missing-env/error/notice states, offers **Open
  player in browser**, and keeps the same player until replay stops.
- gui-preview: the player only appears while replay is running. The GUI starts a
  separate process on a temporary loopback port, keeps the configured OBS port
  free for live capture and preserves the saved live source. Replay uses a
  dedicated layout edited via **录像布局**, even when playback is stopped.
  `--replay-layout-file` points to `replay-layout.json`. Its HTTP endpoint stays
  read-only. Playback never creates live match records.

## How to get to it (user POV)

Start `server.ts` with `--file "<recording>.mkv"` (or use GUI Live → Recording
Replay → choose recording → **Analyze & play**). Open the `/player` URL printed
on startup to watch the recording with the HUD. Use the controls for playback,
mute and overlay visibility. **对齐分析** jumps to the analyzer's current
position when the media supports seeking.

## Driving it with verify-s3si

```bash
# backend file replay smoke on a free port (use a short slice, no LLM)
deno run -A video-analyzer/live_next/server.ts \
  --file "/Volumes/SSD/s3si-golden-media/2026-11-29 07-04-37.mkv" \
  --start 60 --duration 20 --no-llm --port 18766
curl -s http://127.0.0.1:18766/healthz | jq '{mode, replay_url, media, state}'
curl -sI -H 'Range: bytes=0-99' http://127.0.0.1:18766/media

# analyzer media/player tests
deno test --allow-read --allow-write --allow-run --allow-net=127.0.0.1 --allow-ffi --allow-env \
  video-analyzer/live_next/media.test.ts video-analyzer/live_next/replay_sync.test.ts

# Chromium at sub-realtime analysis speed, a stall, pause and 512px controls
deno run -A verify/replay-sync-journey.ts

# Real models and two Chromium viewers with a short recording excerpt
deno run -A --config video-analyzer/deno.json verify/replay-journey.ts "$S3SI_GOLDEN_MEDIA_ROOT"

# GUI replay tests
cd gui && go test -run 'TestNativeReplay|TestNativeFileReplay|TestFileReplay|TestStartKindFile|TestNativeLiveTabs|TestReplayPortExcludes|TestOnlyLiveOBSClients|TestLegacyReplay|TestLiveAndReplayProcesses|TestLiveStatusClearsDisconnected' ./...
```

- Verify `/media` supports range (206), content type, and forced H.264 fallback
  (`?video=h264`); MKV path uses ffmpeg. Missing ffmpeg or recording is an
  explicit unreachable path; cover unit tests/native UI state instead.
- The two-viewer probe writes `artifacts/replay-journey/result.json`. One viewer
  pauses in a battle and resumes without a jump after the other viewer reaches
  the results screen. It also checks socket roles and layout isolation.
- The Go process test starts two local fixture servers through the desktop
  service. Stopping, restarting or crashing one must preserve the other process,
  its port and its K/D. No camera or video is required for this test.
- In GUI, use `ui.Tester`: file replay running shows the embedded WebView card;
  stopped replay hides it; starting replay must not mutate persisted
  `sourceKind`.

## Gotchas

- Live capture and file replay can run together. Start and stop both in either
  order. Check that the OBS URL, live K/D, and LAN companion stay independent.
- Remux/transcode is CPU/IO heavy; use a short `--start/--duration` slice and
  clean up ffmpeg child processes. `doctor` can confirm no leftover port.
- `--no-realtime` is for fast analysis; full 1x replay timing is not preserved
  in no-realtime mode.
- `/media` remuxing requires ffmpeg on PATH or configured path; absence is a
  missing-dependency path, not a blank player bug.
- The standalone replay HUD is `/overlay.html?replay=1`. The player drives its
  own iframe, so it counts as one replay viewer. An old live URL or bare `/ws`
  connection must fail on the replay server.
- GUI WebView processes are torn down on leaving Live page/stopping; tests must
  account for async creation/cleanup and stale callbacks.
- License/clean-room: replay/overlay borrows ideas from ikuto32/s3-analyzer; no
  code/assets from that project are included.
