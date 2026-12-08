# Scanner pseudo-labels (clean-room)

Turn a public [sendou.ink/scanner](https://sendou.ink/scanner) VoD scan into
timeline pseudo-labels for `s3si.ts`, and cross-check them against
`video-analyzer/live_next/`.

## License boundary

`sendou.ink/scanner` is AGPL-3.0 and this repository is GPL-3.0. **Only the
public web product is used, as a black box.** This folder contains no scanner
source, no copied templates, no converted model weights, and no ported
algorithms. It drives the page, reads the JSON/ZIP the page exports, and
rewrites those observations into our own schema.

The scanner runs fully in the browser; the uploaded video never leaves the
machine. No account is used and nothing is uploaded to sendou.ink.

## Pipeline

```text
recording (.mkv)
  -> ffmpeg -c copy            # optional browser-friendly remux in %TEMP%
  -> sendou.ink/scanner        # File mode, no login
  -> "Game data" zip           # match.json + events.json + scan-log.json
  -> convert.ts                # <match_id>.jsonl + summary + manifest
  -> compare.ts                # scanner vs live_next vs eval/truth
```

Before spending minutes on a full scan, probe with a short clip: the same file
can be rejected as "No games were found" as a whole while an 80 s mid-game clip
is detected in seconds. The probe also reports the stage, which tells you
whether the scan is worth it.

```sh
ffmpeg -ss 60 -t 80 -i input.mkv -c copy probe.mp4
node video-analyzer/tools/scanner_label/capture_vod.mjs \
  --video probe.mp4 --tag probe --out "$TEMP/probe-raw"
```

### 1. Capture

The capture driver needs Chrome and `playwright-core` from a scratch directory
(it is intentionally not a project dependency):

```sh
npm i playwright-core
node video-analyzer/tools/scanner_label/capture_vod.mjs \
  --video "E:/recording/2026-11-29 07-04-37.mkv" \
  --tag m1129 \
  --out video-analyzer/pseudo-labels/sendou-scanner/raw \
  --ui-lang zh-Hans
```

It writes `raw/<tag>/game-N/{match.json,events.json,scan-log.json,frames/}`,
`raw/<tag>/idb.json`, and `raw/<tag>/meta.json`. The `.mkv` container usually
needs a remux for the browser:

```sh
ffmpeg -i input.mkv -c copy -movflags +faststart "$TEMP/input.mp4"
```

### 2. Convert

```sh
deno run --allow-read --allow-write \
  video-analyzer/tools/scanner_label/convert.ts \
  --raw video-analyzer/pseudo-labels/sendou-scanner/raw \
  --out video-analyzer/pseudo-labels/sendou-scanner \
  --ui-lang zh-Hans
```

Writes one `PseudoLabel` per JSONL line:

```json
{
  "match_id": "2026-11-29_07-04-37",
  "video_t": 133.06,
  "event_type": "special_ready",
  "payload": { "team": 0, "slot": 1, "self": true, "time_left": 236 },
  "source": "sendou-scanner",
  "ui_lang": "zh-Hans"
}
```

`--force` re-converts existing files. Conversion is resumable: a match with both
`.jsonl` and `.summary.json` is skipped.

### 3. Cross-check

Run the existing pipeline on the same recordings first, writing
`<match_id>.events.jsonl`, then:

```sh
deno run --allow-read --allow-write --allow-env \
  video-analyzer/tools/scanner_label/compare.ts \
  --labels-dir video-analyzer/pseudo-labels/sendou-scanner \
  --s3si-dir "$TEMP/scanner-lab/s3si" \
  --out video-analyzer/pseudo-labels/comparison.json \
  --md video-analyzer/pseudo-labels/COMPARISON.md
```

The comparison separates _overlap_ (self deaths, match start) from _gap_
(special ready/used, objective, roster, scoreboard) so the existing HMM/OCR
pipeline is never tuned against labels from a different tool. It scores three
independent oracles — the scanner's own results table, `eval/truth`, and the
`live_next` output — and reports them separately.

Self deaths are matched with a 3 s window on purpose: the scanner stamps the
moment the HUD icon drops while the manual truth stamps the death banner that
trails it by 1–3 s. The signed mean delta is printed next to it so the offset is
visible instead of being hidden inside a loose tolerance.

### 4. Checks

```sh
deno test --allow-read video-analyzer/tools/scanner_label/
deno check video-analyzer/tools/scanner_label/convert.ts \
  video-analyzer/tools/scanner_label/compare.ts
node --check video-analyzer/tools/scanner_label/capture_vod.mjs
```

## Event vocabulary

| event_type                       | source field                           | notes                                                           |
| -------------------------------- | -------------------------------------- | --------------------------------------------------------------- |
| `match_start` / `match_end`      | `match.startsAt/endsAt`                | scanner game boundaries                                         |
| `roster`                         | `match.teams`                          | names (POV team only), weapons, abilities                       |
| `minimap_roster`                 | `events[type=Minimap]`                 | X-map read; enemy names absent by design                        |
| `objective`                      | `match.objective.samples`              | mode, time left, score, penalty, control                        |
| `player_status`                  | `match.playerStatus.samples`           | 1 Hz `special`/`dead` matrices                                  |
| `special_ready` / `special_used` | derived edges                          | falling edge = special used                                     |
| `player_dead` / `player_alive`   | derived edges                          | per team slot                                                   |
| `weapon_seen`                    | `events[type=StripWeapons]`            | emitted on change, with confidence                              |
| `result`                         | `match.teams`, `matchScores`, `winner` | only when the results table was read                            |
| `replay_code`                    | `match.replayCode`                     | requires the battle-log/replay screen                           |
| `kill`                           | `match.kills`                          | usually null on VoD scans; kill feed is a live-only export here |

`self_slot` comes from the export's own `pov: {team, index}` pointer, which is
present whenever a results screen was read; it is the only mapping that lines up
with `playerStatus`. Without it the roster order comes from the X-map and does
_not_ match the status matrix, so `self_team`/`self_slot` are left `null` and no
`self` flag is published. `weapon_seen["self"]` is a weaker signal: it marks the
HUD row entry whose weapon equals the X-map `self` weapon.

## Known limits

- **Detection is not reliable.** A full recording can report "No games were
  found" while an 80 s mid-game clip of the same file yields a game. Probe with
  a short clip first (~40 s of wall time) and only then scan the whole file.
  Replay playback (`Replay *.mkv`) was never detected at all, even when the
  replay's own 8-player results table was read cleanly from a clip.
- A recording without the 8-player results table yields no K/D/SP/turf and no
  replay code; only objective samples, the status matrix, and the roster.
- Kill-feed OCR is text-based and produced nothing on the Chinese UI of this
  corpus (including a clip with no burned-in overlay). Check
  `pseudo-labels/REPORT.md` before relying on `kill` rows.
- Enemy names are never on the X-map, so enemy `name` is always `null`.
- `matchScores` must not be index-aligned with `teams`; `objective.score` is the
  on-screen counter and is the trustworthy series.
- Stage names come from `stage-names.json`, built from observed id/label pairs;
  unknown ids keep their numeric id.
