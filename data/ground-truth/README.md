# Ground-truth diff demo

These files were generated offline from the real hand-annotated truth in
`video-analyzer/eval/truth/2026-11-29_07-04-37.json`, the `live_next` event
log and the scanner pseudo-labels for the same recording. No network call was
made and no Nintendo session was used.

```bash
deno run -A src/ground_truth/cli.ts diff \
  --truth video-analyzer/eval/truth/2026-11-29_07-04-37.json \
  --local <dir holding 2026-11-29_07-04-37.events.jsonl> \
  --local video-analyzer/pseudo-labels/sendou-scanner \
  --tz -480 \
  --out data/ground-truth
```

Result for the four recordings the inputs mention (`REPORT.md` has the full
tables):

| recording | producer | verdict | what compared |
| --- | --- | --- | --- |
| `2026-11-29_07-04-37` | `live_next` | confirmed | kills 12 / 12, deaths 7 / 7; death timing precision 100%, recall 100%, mean abs delta 0.26 s |
| `2026-11-29_07-04-37` | `scanner-labels` | needs_review | nothing: this export has no results row |
| `2026-12-01_08-07-44` | `live_next` | unaligned | no truth record yet |
| `2026-12-04_14-25-56` | `scanner-labels` | unaligned | no truth record yet |

The scanner export for the shared recording has no `result` event, so it
cannot name the POV player or read the results table. Its comparisons are
marked as a gap, not as zero.

`corrections.jsonl` holds one line per field that has a correction: 14 in this
run, all `auto` (2 agreements, 12 fills). A value the local producer never
emitted is a fill and overwrites nothing; any disagreement would be a
`replace` with `confidence: "needs_review"`. Re-running the command with the
same clock produces byte-identical files.

SplatNet 3 sync (`sync`, and the `live` command) needs the user's existing
session from the GUI login. Run those yourself once you are logged in; this
demo never impersonates that session. stat.ink is a read-only fallback and
also needs to be run from a network that can reach it.
