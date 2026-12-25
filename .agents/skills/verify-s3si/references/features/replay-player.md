# Recording playback and event timeline

Recording review plays a local video and indexes events in the background. The
timeline sits below the video. The player contains no OBS overlay.

## Sub-features

- `/player` and `/replay` serve `replay.html`. Each viewer has its own playback
  clock, pause state, mute toggle, speed and fullscreen controls. The timeline
  uses a white playback cursor and a highlighted seekable range. Click the
  analysis time to jump to the newest scanned frame. Drag previews, clicks and
  keyboard seeks stay in that range. Playback may advance beyond it.
- Click a personal kill, death or assist to seek to its absolute time in the
  file. Previous and next move between personal events. The right panel lists
  all indexed events in time order, including battle boundaries, the end of a
  death episode, specials, deaths with specials and wipeouts. Each row is
  clickable, including simultaneous events. Below 680 px the panel starts
  collapsed. Expanding it leaves the picture unobstructed.
- `replay_timeline.ts` indexes the recording across battles even with no player
  connected. Each `/ws?role=player` connection receives a snapshot, then
  incremental events and progress. Reconnecting replaces the local index. Marker
  data contains ID, kind, time and battle number. Tactical events can include a
  side and HUD slot. Only an explicit opt-in to recording translation adds a
  kill label. The list and marker title show the recognized name and any
  translation. A late correction updates existing markers in that battle without
  seeking, changing the selection or recounting.
- `/healthz.replay_analysis` reports `start`, `through` and `status` in file
  mode. Analyzing, complete and error states keep the player available.
  Completed events remain accessible to late viewers until the server stops.
- `/media` serves native video or a cached faststart MP4 with byte ranges. If a
  fragmented stream cannot seek to a marker, the player requests a new segment
  at that file time. It retries a decode error with H.264. FFmpeg output is read
  on demand and cancelled on disconnect. The desktop removes the replay cache
  when its analyzer exits, including after a forced stop.

## How to get to it (user POV)

Open **录像回放** in the sidebar, prepare any missing dependencies and click
**选择文件**. Set **循环播放** if desired, then click **开始分析并播放**. Pause
or scrub the highlighted part of the recording while analysis continues. Select
a marker, click **已分析到** or pick an event from **事件列表**. Use
**在浏览器中打开播放器** for a second viewer, or **换一个录像** to switch files.
For a CLI session open the printed `/player` URL.

## Driving it with verify-s3si

Run from the repository root. The synthetic probe needs Chromium and FFmpeg. The
real recording probes also need local models and `S3SI_GOLDEN_MEDIA_ROOT`
pointing to the media mirror.

```bash
deno task doctor
deno test -A --config video-analyzer/deno.json video-analyzer/live_next/{media,replay_timeline,replay_sync}.test.ts
(cd gui && go test -run 'TestNativeReplay|TestReplayTimelineHealth|TestNativeLayoutBridgeAcceptsOnlyLiveEditor|TestLiveAndReplayProcesses' ./...)
deno run -A verify/replay-sync-journey.ts
deno task verify:replay-journey
deno task verify:replay-journey --mkv
deno task verify:replay-journey --translation
deno task verify:parallel-journey
deno task verify:ui
```

- The translation probe sends a short clip's kill row only to an isolated
  loopback test gateway. Verify the returned label in both players.
- The synthetic probe decodes a generated clip in Chromium. Check nine personal
  events and seven additional rows, the growing seek range, drag previews,
  keyboard limits, adjacent marker clicks, narrow windows, list navigation,
  pause, reconnect, snapshot replacement and the actual decoded timestamps.
  Screenshots are in `artifacts/replay-sync-journey`.
- The real recording probe opens two viewers. One pauses as analysis finishes,
  resumes without jumping, then seeks to the kill near 6.7 s and death near 9.7
  s and the end-of-battle row near 15.9 s. Reopening the other viewer must
  restore the same events without moving the first viewer. The parallel probe
  adds a separate live capture.
- Inspect `gui.replay-timeline` for the native controls and progress, and
  `replay.analyzing`, `replay.timeline` and `replay.narrow` for the actual
  decoded picture and event panel during analysis, after it and in a narrow
  view.

## Gotchas

- A native ONNX crash can appear as a media format error in both windows. On
  Apple Silicon, check the session options and repeat the MKV probe. It verifies
  that both viewers share a seekable remux and decode the selected frames.
- Desktop playback uses `--no-realtime`. It scans as fast as possible without
  changing the video speed. The CLI defaults to paced analysis. `--start` and
  `--duration` bound the scan and the seekable range. Event times always refer
  to the original file. A death episode can close at a match boundary, so its
  end alone cannot confirm a respawn.
- `--loop-playback` repeats the video after a single analysis pass. The legacy
  `--loop` option is for debugging the standalone HUD. Do not combine them.
- The [live layout editor](gui-live-layout.md) is exclusive to live capture. The
  standalone `/overlay.html?replay=1` still uses `/ws?role=replay`. A file
  server rejects bare `/ws`, live OBS URLs and layout writes.
- Switching workspaces, reconnecting or receiving a late event must preserve the
  current viewer's position. Stop only the temporary processes started by the
  probe. Keep full video A/B runs on S8845Box.
