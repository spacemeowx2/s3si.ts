# Live path (OCR + context + temporal)

Deno/TypeScript live implementation of the recognition stack. No Python service
is involved: ffmpeg supplies frames, `onnxruntime-node` runs the models, and the
same modules are used by the file runner, the evaluator and the OBS server.

```text
capture / recording
  -> camera.ts          one ffmpeg process, stacked native crops + 512x288 context (bounded FIFO buffer + monotonic clock)
  -> context.ts         MobileNetV3-Large screen context (hud/map/finish/result/menu)
  -> layout.ts          zero-cost HUD offset from the context model's `offset` head
  -> ocr.ts             timer, respawn, death banner, kill feed
  -> temporal.ts        causal 7-state HMM (bounded history) + 1-to-1 feed tracker
  -> text.ts / names.ts shared text folding + victim identity clustering
  -> llm-name.ts        vision LLM: canonical name, verb, Chinese meaning
  -> team.ts            8-slot top-HUD / X-map icon ledger (team K/D, alive)
  -> pipeline.ts        event-scheduled OCR, observations, events, state
  -> server.ts          OBS Browser Source at http://127.0.0.1:8765/ (auto-reconnect + hydrate)
  -> companion.html     /companion: phone/tablet K/D screen (opt-in --lan, read-only)
  -> replay.html        /player: video + the same overlay stacked on top, synced by `t`
```

The temporal decoder owns screen state and battle sessions. OCR readers are
triggered by content and by the decoded state instead of running every frame:

| reader    | schedule            | trigger                                                             |
| --------- | ------------------- | ------------------------------------------------------------------- |
| context   | 10 Hz               | every frame                                                         |
| timer     | 2 Hz + HUD onset    | `hud` context or cached value stale                                 |
| death     | onset + 2 Hz        | large centre text block, 4-px luma signature changed or 0.5 s stale |
| respawn   | 2 Hz while dead     | HMM dead posterior or visible banner                                |
| kill feed | text change + 0.4 s | `hasKillfeedCandidate` text band                                    |

`hasKillfeedCandidate` is a sub-millisecond `findTextLines` pass over the feed's
text column; frames with no bright text band skip PP-OCRv5 entirely. The feed
signature and the death banner both hash only `luma >= 205` pixels, so bright
gameplay ink behind the UI no longer re-triggers the recogniser every frame.

Live capture buffers raw frames in a bounded FIFO (`--max-buffer-sec`, default 8
s). A 150-500 ms CPU spike is replayed frame by frame instead of lost; only a
sustained backlog drops frames, and then the oldest ones. `--max-buffer-sec 0`
restores the old newest-frame-only mailbox.

Every decoded feed row is passed to the tracker, oldest first. A double kill
puts a second row under the first within one OCR interval; reading only the
bottom row loses the older kill, so the whole visible stack is decoded. A row is
read as soon as the text column changes, but counts only after 0.25 s on screen:
the opening frames of a slide-in can OCR as a truncated name.

No reader closes a state for a fixed time. The only evidence fill is explicit: a
readable battle timer proves the live HUD is up (the X-map, Finish, result and
menu hide it), and before the first HUD/timer frame the loading map/menu is not
a battle.

Victim identity is separate from counting. `names.ts` groups OCR spellings of
one player with normalized edit distance, weighted by the recognizer score, and
the vision LLM (default `auto/glm-5.3-flash` on `127.0.0.1:3425`) reads each
kill card for the canonical name and a short Chinese meaning. The kill is
counted immediately from the decoded row; the late LLM reading only renames the
row. `--no-llm` disables the call.

The OCR head is multilingual; only the feed/death grammar is localized. Use
`--ui-lang zh-Hans` (default, unchanged), `zh-Hant`, `ja`, `en`, or `auto` to
let the first readable feed row choose. The localized feed verbs are
`<name> を たおした!` / `やられた!` (ja) and `Splatted <name>!` /
`Splatted by <name>!` (en); player names stay arbitrary. ja/en feed text starts
at x≈816 in the real recordings, so it is read from x=800 instead of the Chinese
855 px column; the tight line box is not allowed to move it right again.

Death evidence is language-specific. The Japanese `やられた!` banner sits
outside the `DEATH` box, so its personal feed row is passed to the HMM as banner
evidence (teammate rows with `が` are excluded). The English `Splatted by ...!`
banner is inside `DEATH` and is parsed there; PP-OCRv5 often drops the spaces
(`Splattedbythe Rainmaker!`), and a first wrapped line of just `Splatted by` is
already a personal death. English kill feeds contain no death rows. A 3.5 s
death-start dedupe applies to every language: if the HMM re-enters `dead` after
a blink, the same death is not counted twice. Chinese keeps the old banner-only
path.

## Commands

```sh
# offline replay, writes events and observations
deno run --allow-read --allow-run --allow-write --allow-ffi \
  video-analyzer/live_next/run_file.ts \
  --file "recordings/2026-11-29 07-04-37.mkv" --match m1129 \
  --start 60 --duration 360

# non-Chinese UI: explicit language or auto-detect from the first feed row
deno run --allow-read --allow-run --allow-write --allow-ffi \
  video-analyzer/live_next/run_file.ts \
  --file "recordings/2026-12-09 13-19-25.mkv" --ui-lang ja
deno run --allow-read --allow-run --allow-write --allow-ffi \
  video-analyzer/live_next/run_file.ts \
  --file "recordings/2026-12-09 13-42-11.mkv" --ui-lang auto

# OBS Browser Source, 1920x1080, transparent
# (team K/D uses the 8-slot ledger; --no-team disables it;
#  the vision LLM name/meaning is on by default, --no-llm disables it)
deno run -A video-analyzer/live_next/server.ts --source "OBS Virtual Camera"

# same overlay on a recording
deno run -A video-analyzer/live_next/server.ts \
  --file "recordings/2026-11-29 07-04-37.mkv" --start 60 --no-realtime

# same recording as video + overlay in one page (/player, or /replay)
# http://127.0.0.1:8765/player
```

### LAN companion (phone / tablet K/D screen)

```bash
# opt-in: binds 0.0.0.0 and exposes ONLY the read-only companion
deno run -A video-analyzer/live_next/server.ts --source "OBS Virtual Camera" \
  --lan --lan-token m4k7q2xd
# phone on the same Wi-Fi: http://192.168.x.x:8765/companion?t=m4k7q2xd
```

The GUI's Live page has a **LAN companion** card that mints the token, lists the
host's private IPv4 addresses (192.168/16, then 10/8, then 172.16/12; loopback,
link-local, 100.64/10 and virtual adapters are filtered) and renders the scan QR
locally, with no external QR service. The page uses the Screen Wake Lock API
when available, offers a fullscreen button, and reconnects automatically.

The OBS overlay stays loopback-only. Non-loopback peers may request only
`GET /companion` and upgrade `/companion/ws` (with the token); layout writes,
`/ws`, `/media`, `/healthz` and `/overlay.html` return 403. Turning `--lan` off
keeps the historical `127.0.0.1` bind and needs no token.

File mode also serves the recording itself:

- `/player` / `/replay` – `replay.html`: a 16:9 stage with the `<video>` under
  the 1920x1080 overlay iframe, scaled with a `ResizeObserver` transform, plus
  play/pause, mute, overlay toggle and a sync badge (video time vs analyzer `t`
  and K/D). In file mode the video is nudged back when it drifts > 1 s.
- `/media` – the recording. mp4/m4v/webm stream directly with byte ranges (206).
  mkv/mov/ts/avi are probed once with `ffmpeg -i`: H.264/VP8/VP9/AV1 are remuxed
  to fragmented MP4 with `-c:v copy -c:a aac`, while HEVC and other
  browser-unsupported codecs are transcoded to H.264. `?video=h264` forces the
  transcode path (the player retries with it on a media error). The child
  process is killed when the client disconnects.
- `/healthz` – mode, client count, `replay_url`, media codec/duration and the
  current state.

## Model files

- `detect/models/context_mnv3s_512.onnx` – screen context + top-HUD offset.
- `recognition/models/ch_PP-OCRv5_rec_mobile_infer.onnx` – single multilingual
  OCR head, with `ppocrv5_dict.txt`; the game-font digit model is alongside.
- `temporal/models/hmm.json` – transition/emission tables and feature grid.
- `models_b4/` – icon3_v2/maprow/realtime calibration for the 8-slot ledger. The
  ledger matched team truth exactly on m0810 (28/22) and m0643 (27/35); it is
  enabled by default in `server.ts` and opt-in via `--team` in `run_file.ts`.

## Checks

```sh
deno test --allow-read --allow-ffi --allow-env video-analyzer/live_next/
deno run --allow-read video-analyzer/live_next/temporal_check.ts
deno run --allow-read --allow-run --allow-ffi --allow-env \
  video-analyzer/live_next/eval_lomo.ts --auto-layout
deno run --allow-read --allow-run --allow-ffi video-analyzer/live_next/context_check.ts \
  --video "recordings/2026-11-29 07-04-37.mkv" --t 157
deno run --allow-read --allow-run --allow-ffi video-analyzer/live_next/ocr_check.ts \
  --video "recordings/2026-11-29 07-04-37.mkv" --t 159
deno run --allow-read video-analyzer/live_next/hmm_check.ts --obs <observations.jsonl>
```

`temporal_check.ts` asserts the Deno HMM port reproduces the committed m1129
Python reference: 1 session, 7 deaths, 12 feed kills.

## Statechart, invariants and static guardrails

`statechart.ts` is the reviewable contract around `temporal.ts`: the invariant
catalogue, the semantic transition summary, the wipeout latch and the Battle
Mode guard. `invariants.test.ts` turns every high-risk edge into a deterministic
or property test (session survives a sub-2 s HUD occlusion, shifted double kill,
same-slot replacement, kill/assist markers, stable full name vs single-glyph
noise, finish/result death close, pre-battle wipeout, Turf War objective guard).
The Mermaid summary is generated from the same definitions:

```sh
cd video-analyzer
deno task test                       # live_next + eval tests
deno task statechart                 # Mermaid + invariant table
deno task statechart -- --hmm        # also list the strongest HMM edges
```

The static guardrail scans `video-analyzer/live_next/` for new 1920x1080 pixel
magic and new clipped verb fragments. Existing measured boxes are registered in
`verify/live-next-lint.baseline.json`; new code must use `layout.ts` or the
visual card ROI in `feed_cards.ts`. A clipped verb error is deliberately a crop
error, not an invitation to add another prefix:

```sh
deno task verify:live-lint
deno task verify:static
```
