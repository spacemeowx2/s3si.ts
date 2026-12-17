# Replay player and media serving

`/player` (alias `/replay`) recording playback with the live overlay stacked on
top, `/media` streaming/remuxing, and the GUI's embedded Recording Replay tab.

## Sub-features

- player-page: `/player` / `/replay` serve `replay.html`: 16:9 stage with
  `<video>` under the 1920x1080 overlay iframe, scaled via `ResizeObserver`;
  play/pause, mute, overlay toggle, sync badge showing video time vs analyzer
  `t` and K/D; nudges video back when drift > 1 s in file mode.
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
  player in browser**, and tears down WebView when stopping/leaving.
- gui-preview: non-running card only shows the replay card while running; file
  replay uses fallback port when configured port is busy; start kind file does
  not overwrite persisted live `sourceKind`.

## How to get to it (user POV)

Start `server.ts` with `--file "<recording>.mkv"` (or use GUI Live → Recording
Replay → choose recording → **Analyze & play**). Open
`http://127.0.0.1:<port>/player` to watch the recording with analysis overlay;
use player controls for playback, mute, overlay toggle. The GUI embeds the same
page in the 16:9 frame.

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

# GUI replay tests
cd gui && go test -run 'TestNativeReplay|TestNativeFileReplayHasNoNestedLabelsOrCards|TestFileReplayUsesFallbackPortWhenConfiguredPortBusy|TestStartKindFileDoesNotOverwritePersistedSourceKind|TestNativeLiveTabsSwitchWithoutMutatingSourceKind' ./...
```

- Verify `/media` supports range (206), content type, and forced H.264 fallback
  (`?video=h264`); MKV path uses ffmpeg. Missing ffmpeg or recording is an
  explicit unreachable path; cover unit tests/native UI state instead.
- For player UI, open `/player` in Chromium/CDP and drive play/pause/mute/
  overlay toggle/sync badge; `verify:runtime` and `verify:ui` do not ship a
  dedicated player scenario every time, so a targeted CDP or manual browser
  check is appropriate evidence.
- In GUI, use `ui.Tester`: file replay running shows the embedded WebView card;
  stopped replay hides it; starting replay must not mutate persisted
  `sourceKind`.

## Gotchas

- File replay and live capture are mutually exclusive; Stop one before starting
  the other. The GUI shows notices explaining who owns the analyzer.
- Remux/transcode is CPU/IO heavy; use a short `--start/--duration` slice and
  clean up ffmpeg child processes. `doctor` can confirm no leftover port.
- `--no-realtime` is for fast analysis; full 1x replay timing is not preserved
  in no-realtime mode.
- `/media` remuxing requires ffmpeg on PATH or configured path; absence is a
  missing-dependency path, not a blank player bug.
- The player iframe is a live overlay page (not the layout editor); embedded
  layout editor messages/state don't apply.
- GUI WebView processes are torn down on leaving Live page/stopping; tests must
  account for async creation/cleanup and stale callbacks.
- License/clean-room: replay/overlay borrows ideas from ikuto32/s3-analyzer; no
  code/assets from that project are included.
