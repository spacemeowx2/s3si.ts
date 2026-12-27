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
  -> objective_score.ts ranked objective counters under the timer (my/enemy + penalties)
  -> temporal.ts        deterministic screen FSM + battle sessions
  -> kill_feed.ts       physical feed-card tracks + OCR label enrichment
  -> text.ts / names.ts shared text folding + victim identity clustering
  -> llm-name.ts        vision LLM: canonical name, verb, Chinese meaning
  -> team.ts            8-slot top-HUD / X-map icon ledger (team K/D, alive)
  -> special_hud.ts     fixed-HUD special-ready / cast / death-with-special / wipeout
  -> pipeline.ts        event-scheduled OCR, observations, events, state
  -> server.ts          OBS Browser Source at http://127.0.0.1:8765/ (auto-reconnect + hydrate)
  -> companion.html     /companion: phone/tablet K/D screen (opt-in --lan, read-only)
  -> replay_timeline.ts file-mode event index in absolute recording time
  -> replay.html        /player video with a separate, clickable event timeline
```

The temporal decoder owns screen state and battle sessions. OCR readers are
triggered by content and by the decoded state instead of running every frame:

| reader    | schedule            | trigger                                                             |
| --------- | ------------------- | ------------------------------------------------------------------- |
| context   | 10 Hz               | every frame                                                         |
| timer     | 2 Hz + HUD onset    | `hud` context or cached value stale                                 |
| death     | onset + 2 Hz        | large centre text block, 4-px luma signature changed or 0.5 s stale |
| respawn   | 2 Hz while dead     | FSM death evidence or visible banner                                |
| kill feed | text change + 0.4 s | `hasKillfeedCandidate` text band                                    |
| objective | 5 Hz                | readable battle timer + HUD; fixed counter bands                    |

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

No reader closes a battle for a fixed time. The only evidence fill is explicit:
a readable battle timer proves the live HUD is up (the X-map, Finish, result and
menu hide it), and before the first HUD/timer frame the loading map/menu is not
a battle.

The 8-slot team roster is the physical exception. It closes a death only after
0.5 s of confidently alive evidence (posterior `P(alive) >= 0.9`), and refuses a
same-slot re-death inside 2 s; map-counted deaths use the same floor. A 50%
alive crossing used to close a real death on a junk X-map status frame and the
next map snapshot re-counted it (BV1jVCSzfENg 131.7 s, two extra team kills).

Victim identity is separate from counting. `names.ts` groups OCR spellings of
one player with normalized edit distance, weighted by the recognizer score. The
kill is counted immediately from the decoded row. Optional translation can later
update the name and add a short Chinese meaning.

The OCR head is multilingual; only the feed/death grammar is localized. Use
`--ui-lang zh-Hans`, `zh-Hant`, `ja`, `en`, or `auto` (the default) to let the
first readable feed row choose. The localized feed verbs are
`<name> を たおした!` / `やられた!` (ja) and `Splatted <name>!` /
`Splatted by <name>!` (en); player names stay arbitrary. ja/en feed text starts
at x≈816 in the real recordings, so it is read from x=800 instead of the Chinese
855 px column; the tight line box is not allowed to move it right again.

Death evidence is language-specific. The Japanese `やられた!` banner sits
outside the `DEATH` box, so its personal feed row is passed to the FSM as banner
evidence (teammate rows with `が` are excluded). The English `Splatted by ...!`
banner is inside `DEATH` and is parsed there; PP-OCRv5 often drops the spaces
(`Splattedbythe Rainmaker!`), and a first wrapped line of just `Splatted by` is
already a personal death. English kill feeds contain no death rows. A 3.5 s
death-start dedupe applies to every language: if the FSM re-enters `dead` after
a blink, the same death is not counted twice. Chinese keeps the old banner-only
path.

## Fixed-HUD tactical events

The top strip is also the only place the game shows each player's special gauge.
`special_hud.ts` reads the eight native tiles (140x104 at native scale, packed
four per row by `camera.ts`, `--no-team` still keeps them) and turns them into
slot state plus discrete events. No extra model and no extra ffmpeg pass:

- `special_ready_self` / `special_ready_enemy` (`boolean[4]`) and their counts.
- `special_ready` – a slot turned ready. The tile is semi-transparent over the
  world, so the trigger is **relative**: the tile's pastel bloom versus the
  least-glowing readable tile of the same row. The four tiles share the scene
  behind the HUD, so a white wall cannot fake a ready slot on its own. Five
  confirm frames plus the drawn-plate gate (saturated ink still present) reject
  flashes and the hidden-HUD camera scenes.
- `special_used` – ready turned off, while the slot is alive, for 0.5 s. A short
  blink keeps the slot ready; after a cast the slot is blocked for 4 s because
  no gauge refills that fast, so a still-blooming tile cannot re-arm.
- `death_with_special` – the slot was ready and its player was splatted. The
  team ledger's A/D state supplies the death; the flag is reported once per
  death episode and the ready state survives the respawn (dying does not empty a
  full gauge).
- `wipeout` – all four slots of one side down. `WipeoutLatch` debounces the zero
  count (0.3 s) and enforces a 10 s per-side wave cooldown.

The X-map replaces the whole strip, so those frames pause the tracker (no
evidence, no events), exactly like the roster ledger's covered frames.

Personal deaths also carry the killer from the centre death banner
(`killer?: string`, `with_special?: boolean`) and are kept in `state.death_log`.
Chinese `因 <weapon> 而阵亡` / `被 <name> 击倒`, Japanese `<name> にやられた`
and English `Splatted by <name>!` are all reduced to the bare name/weapon; an
unreadable banner leaves the optional field out.

The server replays `special_ready` / `special_used` / `death_with_special` /
`wipeout` through `hydrate.events` (last 240 per battle), so a Browser Source
reload keeps the chart markers. The overlay and the companion draw special casts
as small top-edge diamonds (self/enemy colour) and wipeouts as a dashed vertical
line with a `WIPE` / `WIPED` flag; the companion's 4v4 alive dots gain a white
halo ring when that slot's special is ready.

`special_hud_check.ts` runs the same reader on a recording (no models needed)
for pixel forensics and per-frame cost:

```sh
deno run -A video-analyzer/live_next/special_hud_check.ts \
  --file "recordings/2026-12-09 13-19-25.mkv" --start 100 --duration 90 --dump 110
```

## Ranked objective score

All four Anarchy/X modes paint both teams' remaining counters under the battle
timer. `objective_score.ts` crops a normalised region (`OBJECTIVE_BOX`,
fractions of the 1920x1080 reference rather than pixel constants) with the other
camera crops and reads the two fixed counter bands with the PP-OCRv5 line head.
The tiny timer digit model is not used here: the objective glyphs are larger and
it confuses `99` with `88`. Each band is ~3-8 ms, scheduled at half the frame
rate.

The `+N` penalty pills are optional and read only when the plus sign and its
digits are both segmentable in the pill band, which keeps scene text from
becoming a fake penalty. Two HUD layouts appear in real recordings: the standard
dark plates and the lower leaf/clam-shaped plates. The reader tries the standard
counter band first and falls back to the lower band when it is empty, so both
layouts produce the same `myRemaining`/`enemyRemaining` contract.

Mode is not guessed from the tiny in-battle glyph. The pre-battle lobby / VS /
result screen paints a large RULE banner (`MODE`, `ルール`, `真格…`); the `rule`
camera crop (520x320 scaled to 260x160) is OCR'd at 1 Hz while no battle session
is open. `mode_hint.ts` matches all four rules in Chinese, Japanese and English,
tolerates the heavy display font (ガチ木 / 州チホ for ガチホコ) and latches
after two sightings. A Turf War rule clears `objective` so it stays `null`; a
ranked rule labels every battle in the rotation, including the current one when
it was detected just before the first HUD frame. The in-battle anchor template
remains only as a Tower Control fallback when no rule was latched.

Verified against the user's own 1080p recordings on I5950: `BANKARA/CLAM`
(真格蛤蜊), `BANKARA/LOFT` (真格塔楼), `BANKARA/AREA` (真格区域) and
`BANKARA/GOAL` (ガチホコ). All four rule hints and the counter streams matched
the sampled frames, including the lower leaf-plate HUD.

`ObjectiveScoreTracker` enforces the battle contract before publishing:

- both counters must be decoded in the same frame;
- inside one battle they only decrease (`100 -> 0`); a higher pair is a misread
  or a stale frame;
- a new pair needs two agreeing frames; a >8 point drop on a continuously
  readable HUD is refused outright, while a legitimate jump after the X-map or a
  death cam is accepted once it repeats;
- penalties are bounded to `1..99` and need two agreeing frames;
- a 100/100 pair after a lower score resets the tracker even if the HMM did not
  split the session;
- `null` reads hold the last confirmed score through occlusion, and the result
  screen / lobby / Turf War (no plates) stay `null`.

`PipelineState.objective` carries `myRemaining`, `enemyRemaining`, optional
`myPenalty`/`enemyPenalty` and `myLead = enemyRemaining - myRemaining` (positive
means our team is ahead), plus a best-effort `mode`. The server also accumulates
`objectivePoints: { t, myRemaining, enemyRemaining, myLead }[]` and replays it
in the `hydrate` message on WebSocket reconnect, so the overlay and the LAN
companion can draw the score/lead timeline. The OBS overlay shows the live
counters in the team-status panel.

`objective_check.ts` runs the reader on a real recording and prints every
published change plus its cost:

```sh
deno run -A video-analyzer/live_next/objective_check.ts \
  --file "recordings/ranked.mp4" --start 60 --duration 120
```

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
# Team K/D uses the 8-slot ledger. Name translation is off by default.
deno run -A video-analyzer/live_next/server.ts --source "OBS Virtual Camera"

# Recording playback on a separate local port. Open the printed /player URL.
deno run -A video-analyzer/live_next/server.ts \
  --file "recordings/2026-11-29 07-04-37.mkv" --start 60 --port 0 \
  --no-realtime --no-llm
```

### Optional name translation

The desktop app and `server.ts` leave translation off unless you enable it.
Local recognition and kill counts work without a gateway. To add Chinese
meanings, supply your own OpenAI-compatible chat completions endpoint with image
input. The GUI accepts an API key and sends it as `Authorization: Bearer`
without putting it in the URL. The CLI reads `S3SI_LLM_API_KEY`; keep that
variable out of shell history. A local gateway such as Magpie or local Ollama
may not need a key.

```sh
deno run -A video-analyzer/live_next/server.ts --source "OBS Virtual Camera" \
  --llm-url https://api.openai.com/v1/chat/completions --llm-model gpt-4.1-mini

# For a provider that requires authentication, set the key only in the process
# environment. The request adds Authorization: Bearer automatically.
S3SI_LLM_API_KEY="$OPENAI_API_KEY" deno run -A \
  video-analyzer/live_next/server.ts --source "OBS Virtual Camera" \
  --llm-url https://api.openai.com/v1/chat/completions --llm-model gpt-4.1-mini
```

Enabling translation sends cropped kill rows, OCR text and previously recognized
names to this gateway. A local gateway may itself forward data. For any
non-loopback destination, including a LAN machine, the CLI requires
`--allow-remote-llm`. The GUI asks for approval for the specific URL and model,
including on upgrades. Redirects are rejected. `--no-llm` overrides translation
flags.

In the Live workspace, open **More → Translate Japanese IDs into Chinese**.
**Test translation** sends a generated image with no gameplay data through the
same request and parser. Gateway charges may apply. A failed request leaves the
recognized name in place. The dashboard and replay tab show the failure category
reported by `/healthz` in `state.translation`. Live and replay have independent
provider settings, keys and consent. Stop the analyzer for the workspace you
want to edit. Recording timeline messages omit names by default. With recording
translation enabled, the kill marker tooltip and **事件列表** show the
recognized name. When the translation arrives it appears alongside the name. A
failed request leaves the original name in place.

The desktop app sends one translation at a time per local gateway port,
including manual tests. A local analyzer's first request and the manual test
allow up to 60 seconds for loading and inference. Other requests have a
20-second deadline after acquiring the slot. A local gateway can still queue or
retry requests internally. For a loopback Qwen3.5 model such as
`lmstudio/qwen3.5-4b`, s3si asks for `reasoning_effort: "none"`. If the server
explicitly rejects this setting, the client retries once within the same
deadline using the advertised `off` alternative or omitting the option. If the
server ignores the request and spends its output on reasoning, turn off thinking
in the model settings and test again. Use the exact model ID displayed by your
gateway.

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

### Recording playback and connection status

The desktop app runs live capture and recording playback in separate processes.
The OBS address stays on the configured live port. Each replay gets a temporary
loopback port. Either process can stop while the other continues. Playback never
adds a live match or sends scores to the desktop app's LAN companion.

Open **录像回放 → 选择文件 → 开始分析并播放**. The video plays at your chosen
speed while the analyzer scans the recording in the background. The timeline
below the picture marks playback with a white cursor. Click **已分析到** to jump
to the latest analyzed frame. The highlighted seekable range grows while
analysis runs. Dragging and keyboard seeks stop at its edge. Normal playback can
continue ahead. Click a kill, death or assist or use the previous and next
buttons to navigate personal markers. The right-hand **事件列表** also shows
battle boundaries, specials, deaths with a charged special, death episode ends
and wipeouts. Every row is clickable. Opening another player, pausing, changing
speed or seeking affects only that viewer. The picture stays clear of OBS
graphics.

The desktop app passes `--no-realtime` for unpaced analysis. CLI file analysis
defaults to 1×. `--start` specifies a non-negative offset in seconds and
`--duration` limits the scan. Marker timestamps refer to the original file.
**循环播放** uses `--loop-playback` to repeat the video without repeating
analysis. The mutually exclusive legacy `--loop` option repeats the input for
standalone HUD debugging. Only the first pass populates the timeline. When the
loop boundary is unknown, the browser repeats playback instead.

The CLI also chooses a temporary port for `--file` and ignores the live
`S3SI_LAN_COMPANION` and `S3SI_OVERLAY_LAYOUT` environment variables. Standalone
CLI users can explicitly set `--port`, `--lan` or a read-only `--layout-file`
snapshot for the legacy standalone HUD.

- `/player` and `/replay` serve `replay.html`. Each viewer opens one
  `/ws?role=player` connection. `replay_timeline.ts` maintains an in-memory
  index across battles even with no viewers. On initial connection or reconnect,
  a `timeline` message with `replace: true` supplies the full index. Subsequent
  messages carry new events immediately and progress-only updates at most about
  four times a second. Each event carries `id`, `kind`, `t` and `battle`. With
  translation enabled for this file, kills can carry a plain-text `label`. A
  later message with the same ID updates just the label within its battle. The
  player sorts events by file time and ID. Tactical events identify the affected
  side and, where available, the zero-based HUD slot. Only personal kills,
  deaths and assists affect the timeline totals. An optional `limit` is the
  absolute end of a duration-limited scan. Completion or a scan error leaves
  indexed events available until shutdown.
- `/overlay.html?replay=1` shows a standalone replay HUD via `/ws?role=replay`.
  The live OBS address and bare `/ws` are unavailable on a replay server.
- `/media` serves MP4, M4V and WebM directly with byte ranges (206). For other
  containers, FFmpeg probes the codec and remuxes compatible video into a cached
  faststart MP4 with range support. A failed remux falls back to a fragmented
  stream. Unsupported video uses H.264 transcoding. The player can retry with
  `?video=h264` and request `?start=<seconds>` when a target lies outside the
  seekable stream.
- `/healthz` includes `replay_analysis` in file mode. Its `start` and `through`
  fields are absolute seconds and `status` is `analyzing`, `complete` or
  `error`. `loop_playback` tells the player whether to repeat. The response also
  includes mode, client count, `replay_url`, media codec and duration, the
  resolved `ui_lang`, and the current state. `clients` totals `obs_clients`,
  `preview_clients` and `replay_clients`. OBS browser sources signal their role
  using the OBS browser API. Browser previews, editors and older live clients
  using bare `/ws` count as previews. Phone viewers use `companion_clients`.
  `health` is the pipeline verdict the GUI paints: `status` (`smooth` |
  `waiting` | `lagging` | `dropping`), `reason`, `lag_ms` (age of the analysed
  picture), `process_ms` (smoothed per-frame wall time), `frame_budget_ms`
  (`1000 / target fps`), `target_fps`, `fps_actual` (measured, never the
  configured rate), `frames_total` (0 until the first frame),
  `last_frame_age_ms` (time since the last frame finished),
  `capture_dropped_frames` / `capture_drops_recent` (frames ffmpeg/dshow threw
  away upstream, session and last 5 s), capture read-latency telemetry
  (`capture_read_ms`, `capture_max_read_ms`, `capture_blocked_reads`,
  `capture_blocked_recent`, `capture_blocked_consecutive`,
  `capture_blocked_total_ms`, `capture_current_block_ms`, `capture_warning`) and
  the queue/drop counters.
  - `waiting` before the first analysed frame, so a freshly bound server never
    paints a green "running smoothly".
  - `dropping` with `reason: "capture_blocked"` as soon as a single frame read
    blocks for >= 500 ms (or an in-flight wait reaches 500 ms) and for the
    following 10 s window. This is the OBS GPU adapter error 43 failure mode:
    ffmpeg prints no drop line and the mailbox queue stays empty, but the game
    freezes silently and kills/deaths can be missed. The GUI shows "Capture
    blocked · match may be missing counts"; `/healthz`, the 5 s `live.log`
    diagnostics line and the support bundle carry the same fields. Fast reads (<
    50 ms) never trigger it, and the warning clears after 10 s of healthy reads.
  - `dropping` with `reason: "capture"` as soon as ffmpeg reports recent
    upstream drops. A starved CPU makes DirectShow discard frames before this
    process sees them, so the mailbox queue and `dropped_frames` stay 0 while
    most of the game is unanalysed — the SpaceI5-950 failure mode (1546 explicit
    `frame dropped!` lines + 12148 repeats in one match).
  - `lagging` when a frame is >=1 s old, per-frame time exceeds the budget,
    measured fps stays under 70 % of target, a queue backlog builds, or no frame
    arrived for 2 s (`reason: "stall"`).
  - `dropping` with `reason: "dropped"` when this process itself discarded
    frames.
- `/layout.json` stores `modules`, `postMatchLingerSec` and `chartStyle` for the
  live OBS editor. In file mode the standalone HUD reads a fixed snapshot. POST
  and PUT return 405. The timeline player uses no overlay layout.
  `chartStyle: "advantage"` draws the zero-axis team-kill-diff chart,
  `"classic"` the original two-scale K/D lines; both renderers ship in
  `overlay.html` and a missing/unknown value keeps `advantage`.

`live.log` carries one diagnostics line every 5 s (plus `session_start` /
`session_end` lines), so a user report can be diagnosed without replaying the
match:

```text
[live] t=42.3 fps_actual=9.8 process_ms=42 lag_ms=120 queue=0 drops_capture=0 drops_pipeline=0 capture_read_ms=25 capture_blocked=0 capture_blocked_recent=0 capture_block_ms=0 capture_warning=false active=true
```

## Model files

- `detect/models/context_mnv3s_512.onnx` – screen context + top-HUD offset.
- `recognition/models/ch_PP-OCRv5_rec_mobile_infer.onnx` – single multilingual
  OCR head, with `ppocrv5_dict.txt`; the game-font digit model is alongside.
- `temporal/models/hmm.json` – offline Python reference model; the live path now
  uses the deterministic FSM in `temporal.ts` and does not load it.
- `models_b4/` – icon3_v2/maprow/realtime calibration for the 8-slot ledger. The
  ledger matched team truth exactly on m0810 (28/22) and m0643 (27/35); it is
  enabled by default in `server.ts` and opt-in via `--team` in `run_file.ts`.

### Model artifact manifests (admission contract)

Every new `.onnx` must ship with a sibling `<model>.manifest.json`. The runtime
never loads a bare ONNX file: `loadVerifiedModelManifest()` verifies the pinned
SHA-256, the declared input geometry, `zero_leakage`, `audit_passed` and
`finite_smoke_passed` first. The assist detector reads its input size,
preprocessing, class count and decode threshold from the manifest, so a 960x576
single-class v8 export (or any other) no longer needs a code edit to the
runtime. `output.classes` admits exactly `1` (SpaceTB YOLO v8, `assist_marker`
only, `[1, 5, N]`) and `2` (legacy `direct_kill_marker` + `assist_marker`,
`[1, 6, N]`); the attribute count is always `4 + classes`, and both
`yolo-v8-attributes` (`[1, 4+classes, N]`) and `yolo-v8-anchors`
(`[1, N, 4+classes]`) decode to the same normalised boxes. `min_confidence` is
the runtime gate (0.45 for the v8 artifact) and an explicit
`AssistYoloOptions.confidence` still overrides it.

The manifest contract lives in exactly one file,
`video-analyzer/schemas/model_manifest.schema.json`, and both sides read it:
`model_manifest.ts` validates with constants (`MODEL_MANIFEST_TASK_CANONICAL`,
`MODEL_MANIFEST_LIMITS`, `MODEL_OUTPUT_FORMATS`) that
`model_manifest_schema.test.ts` asserts against the schema, and
`schemas/model_manifest.py` loads the schema itself when an exporter builds or
writes a manifest. The canonical task id is `assist-marker`. The loader
normalises case and `-`/`_`, so an already-exported artifact that names the
class (`assist_marker`) still loads, while any other task is refused with
`unsupported_model_contract` — a manifest for another model can no longer be
reused by accident.

The two-stage gate (`two_stage_gate.ts`) runs the HUD state machine and
`enemy_death_gate` on every frame (L1), and only runs the YOLO detector (L2)
inside an enemy-death or kill-feed activation window. A high-confidence
unconfirmed X can open a 410 ms sampling window to catch short badges. Within an
open window, a new high-confidence edge badge can trigger one extra read between
regular 5 Hz samples. The next scheduled read stays in place. One moving badge
can bridge two missed samples if its displacement is bounded and motion on one
axis still follows the predicted track. Only confirmed enemy deaths can be
paired with an assist. `PipelineState.assist_l2` reports
`l2_frames_evaluated / total_frames`, so the skipped-frame ratio is visible
after a run. An output tensor containing NaN or ±Infinity throws a structured
error instead of decoding to an empty detection set. A badge that flickers
across the episode tracker's association gap is folded into one event
(`AssistEpisodeTracker.deduped`), so the same marker cannot spend two enemy
deaths; `dedupeWindowSeconds: 0` restores one event per detection burst.

### Assist clock, state machine and the pinned trace

Three modules own the assist event path:

- `domain_types.ts` — nominal units (`WallTimeSec`, `PlayfieldTimeSec`, `NormX`,
  `NormY`, `Px`) plus the only conversions between them. `deno task check`
  type-checks `pipeline.ts` and `domain_types.test.ts`, whose `@ts-expect-error`
  block fails the build if a wall time, a playfield time, or a `NormX` scaled by
  the frame height ever type-checks again.
- `playfield_clock.ts` — the single monotonic `PlayfieldTimeSec` producer. It
  freezes on `pause()` (open map, death cam), resumes without shifting any
  timestamp, and `toWall()` is the one sanctioned mapping back for the wire.
- `assist_events.ts` — `AssistEventMachine`: episode tracker + `EnemyDeathGate`
  - the ±1.5 s decision window on that one clock. `tick()` runs on every frame,
    including frames with no detection, and its `stats` ledger proves that every
    episode either became an assist, was filtered (no death), folded into a
    neighbouring badge, dropped as fixed HUD, dropped as weak, suppressed, or is
    still open.

`assist_trace.test.ts` replays `fixtures/assist_trace.json` — a deterministic
frame-by-frame trace of marker hits and enemy-icon states, no video or model
needed — through those exact classes and asserts the end-to-end event count for
six scenarios (plain assist, 2.6 s pause, 2.0 s badge, interleaved pair, empty
frames, static HUD) plus both conservation laws. It runs in `deno task test`
(hence CI and `verify:static`) and standalone as `deno task verify:trace`.

The fixed-HUD threshold is 6 s: a badge that disappears on its own is an assist
however long it lived (`EPISODE_STATIC_HUD_SECONDS`), which is why the 2.0 s
badges that the old `maxAgeSeconds = 3` dropped now count.

Dev-only override: `S3SI_ALLOW_UNVERIFIED_MODEL=1` skips the admission checks
for an unmanifested model. Never ship with it set.

## Checks

```sh
deno test --allow-read --allow-ffi --allow-env video-analyzer/live_next/ video-analyzer/eval/
deno run --allow-read --allow-run --allow-ffi --allow-env \
  video-analyzer/live_next/eval_lomo.ts --auto-layout
deno run --allow-read --allow-run --allow-ffi video-analyzer/live_next/context_check.ts \
  --video "recordings/2026-11-29 07-04-37.mkv" --t 157
deno run --allow-read --allow-run --allow-ffi video-analyzer/live_next/ocr_check.ts \
  --video "recordings/2026-11-29 07-04-37.mkv" --t 159
```

`live_next/temporal.test.ts` pins the FSM session/death boundaries and the
physical feed-card lifecycle; `kill_feed.ts` owns counting and label refresh.
