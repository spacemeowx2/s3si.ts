# Ground-truth diff run

Generated from the user's own SplatNet 3 session, not from fixtures.

```bash
# 1. Pull the last 50 battles through the existing GUI login.
#    Use a copy of <user data>/profiles/<id>/profile.json; the command refreshes
#    tokens in place.
deno run -A src/ground_truth/cli.ts sync \
  --profile <copy of profile.json> --limit 50 --out data/ground-truth/truth

# 2. Compare the recordings that were analysed locally.
deno run -A src/ground_truth/cli.ts diff \
  --truth data/ground-truth/truth \
  --local <dir holding 2026-11-29_07-04-37.events.jsonl> \
  --local video-analyzer/pseudo-labels/sendou-scanner \
  --tz -480 \
  --out data/ground-truth
```

`data/ground-truth/truth/` is gitignored: those files are Nintendo's raw
records and contain other players' names. The diff, report and correction
samples below carry no names.

## What the real data showed

All four local recordings paired with a real battle (0 unaligned, 0 ambiguous).

| recording | producer | verdict | checked |
| --- | --- | --- | --- |
| `2026-11-29_07-04-37` | `live_next` | needs_review | deaths 7 / 7; kills 12 vs 16; death timing 100% precision / 100% recall |
| `2026-11-29_07-04-37` | `scanner-labels` | needs_review | only the stage; this export has no results row |
| `2026-12-01_08-07-44` | `scanner-labels` | needs_review | only the rule; this export has no results row |
| `2026-12-04_14-25-56` | `scanner-labels` | confirmed | outcome, deaths 5 / 5, specials 3 / 3, paint 861 / 861; K+A 3 vs 4 |

Two findings worth acting on:

- The `live_next` kill counter found 12 of the 16 kills SplatNet recorded
  (recall 75%). Deaths were exact. This is a detection gap, not a parsing one.
- The `2026-12-04` scanner read K+A as 3 while SplatNet says 3 kills + 1
  assist. One off-by-one in the results table.

A pairing that only agrees on rule/map/outcome is never called confirmed, and
its fills are `needs_review`, so the two exports without a results row cannot
inject auto-confirmed data.

## Files

- `REPORT.md`: coverage, per-match table, per-field accuracy, event timing,
  correction split.
- `diffs/*.json` and `diffs/index.jsonl`: one machine-readable diff per
  recording, including alignment reasons.
- `corrections.jsonl` and `corrections/*.jsonl`: correction samples. `auto`
  means safe (agreement or a fill that overwrites nothing); `needs_review`
  means a human should look.

Re-running `diff` against the same stored truth with the same clock is
byte-identical. `sync` is the only step that needs the network and the user's
own session; it never logs in and never writes a new credential.
