# The recognition kernel

`kernel/` is the deterministic half of `live_next`: sensor facts in
(`FrameObservation`), match decisions out (`state`, `events`, `transitions`).

```
camera + ONNX + OCR        kernel/ (pure)
─────────────────────►  ┌──────────────────────────────┐
 FrameObservation JSONL  │ screen FSM · kill feed       │
 (versioned, replayable) │ assist episodes · death gate │
                         │ playfield clock · L1/L2 gate │
                         └──────────────┬───────────────┘
                                        │ state/events/transitions
                              R2 workbench + replay diff
```

## Rules

1. `kernel/` imports no IO (`node:fs`, `Deno.open`), no ONNX (`onnxruntime`,
   `assist_yolo.ts`), no camera/OCR (`camera.ts`, `ocr.ts`) and no DOM.
2. It reads no wall clock and no randomness. The only time source is the
   recorded `obs.t` and the playfield clock derived from it.
3. A sensor value that matters must be a field on `FrameObservation`. If it is
   not recorded, it cannot be replayed.

`verify/live-next-lint.ts` enforces 1–2 with `LIVE-KERNEL-BOUNDARY` and names
the replacement in every error.

## Record once

```bash
deno run -A video-analyzer/live_next/run_file.ts \
  --file "recordings/match.mkv" --record-observations artifacts/match.jsonl.gz
```

`server.ts` accepts the same `--record-observations <path>` flag for a live
capture. Recording is best-effort: a broken writer logs once and the match
continues.

## Replay forever

```bash
# one stream or a fixture
deno task replay:kernel --input artifacts/match.jsonl.gz
deno task replay:kernel --input video-analyzer/live_next/fixtures/assist_trace.json

# behaviour diff against the PR's base (real worktree, same frames)
deno task replay:kernel --baseline-ref auto --json
```

`replay:kernel` reports events added/removed/moved, state-track divergence and
real `ms/frame` / `frames/sec`. `auto` selects the closest ancestor ref that
already ships the assist state machine, so a stacked PR is not compared with
`origin/main`.

## The state chart is code

`KERNEL_STATE_GRAPH` is generated from the constants in `temporal.ts`,
`kill_feed.ts`, `assist_episodes.ts`, `enemy_death_gate.ts` and
`two_stage_gate.ts`. A threshold change updates the chart in the same commit,
and the R2 state-chart diff shows `old → new`.

## Property-based gate

`kernel/fuzz.test.ts` runs a seeded corpus of 1,200 adversarial streams (dropped
frames, two-second blackouts, duplicate/backwards timestamps, one-frame noise,
fast scene cuts, resolution scaling, badge flicker). Failures are delta-debugged
to a minimal frame sequence, which the R2 page renders as a timeline.
`deno task evidence:live-next` writes the same report to
`artifacts/live-next-evidence.json`.
