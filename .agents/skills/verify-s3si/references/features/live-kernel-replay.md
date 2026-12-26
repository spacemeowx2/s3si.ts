# Live kernel replay and golden observations

Deterministic recognition kernel (`video-analyzer/live_next/kernel/`) with
recorded `FrameObservation` streams, replay diffs, freshness pins, fuzzing and
the golden-observation replay gate.

## Sub-features

- pure-kernel: `kernel/kernel.ts` `MatchKernel.step(observation)` returns
  `{state, events, transitions}`; modules in `kernel/` import no IO/ONNX/OCR/
  DOM/clock/randomness (`LIVE-KERNEL-BOUNDARY`); transitions name machine, edge
  and reason for R2 timeline explanation.
- observation-schema: `kernel/observation.ts` versioned `FrameObservation`
  covers screen/death/respawn/timer/feed/assists/roster/objective facts;
  `observation_record.ts` records JSONL/JSONL.gz with first-line
  `ObservationHeader` (`modelSha256`, `sensorFingerprint`); recording is
  best-effort in `run_file.ts` / `server.ts` (`--record-observations`).
- freshness: `observation_freshness.ts` compares header to active model SHA-256
  and SHA-256 over sensor source files (`assist_yolo.ts`, `context.ts`,
  `entry_timer.ts`, `ocr.ts`, `ort_options.ts`, `feed_cards.ts`,
  `feed_geometry.ts`, `team.ts`, `roster.ts`, `pipeline.ts`,
  `two_stage_gate.ts`, `special_hud.ts`). The recording carries an optional
  early icon probe. Freshness statuses `fresh` / `stale` / `unpinned` (no header
  or no active model). `--strict-freshness` exits 1 only on stale.
- replay-cli: `deno task replay:kernel` accepts `.json` trace fixtures and
  `.jsonl[.gz]` streams (`--input` repeatable), `--baseline-ref`/`--baseline`,
  `--out`, `--samples`, `--strict-freshness`, `--json`; reports events added/
  removed/moved, state-track divergence and real ms/frame.
- golden-observations: `replay:golden` runs
  `video-analyzer/live_next/replay_golden.ts`, which probes
  `S3SI_GOLDEN_OBS_DIR` (default `/Volumes/SSD/s3si-golden-observations`) for
  `*.jsonl` streams in TypeScript and replays them with `--strict-freshness`.
  When the directory is missing or has no streams it prints a `DEGRADED` notice
  and hint, then falls back to checked-in kernel fixtures with exit 0.
  `verify:fast` probes the same directory and falls back to fixtures directly
  when no streams exist.
- state-graph: `kernel/graph.ts` `KERNEL_STATE_GRAPH` generated from machine
  constants (thresholds/hysteresis/cooldowns); graph diff is included in the
  workbench evidence.
- fuzz: `kernel/fuzz.test.ts` drives 1,000+ seeded adversarial streams (frame
  drops, blackouts, duplicate/backwards timestamps, one-frame noise, scene cuts,
  resolution scaling, badge flicker) and shrinks failures to minimal frame
  sequences.
- workbench: `deno task evidence:live-next` writes
  `artifacts/live-next-evidence.json` with graph diff, trace replay diff vs a
  real baseline worktree, fuzz report, invariants, freshness and mounted
  `ab-eval` metrics. When every trace matches, the review page keeps one
  matching timeline with real events open for inspection.

## How to get to it (user POV)

Developers/agents replay recorded observations without models or video;
streamers benefit indirectly because behavior changes are compared against
baseline frames. Record with
`deno run -A video-analyzer/live_next/run_file.ts --file <video> --record-observations <out.jsonl.gz>`
then replay with `deno task replay:kernel --input <out.jsonl.gz>`.

## Driving it with verify-s3si

```bash
# checked-in fixtures (no video/models needed)
deno task replay:kernel -- --strict-freshness

# golden observations (TS driver probes S3SI_GOLDEN_OBS_DIR / default path;
# missing dir or no *.jsonl -> DEGRADED notice + checked-in fixture fallback)
deno task replay:golden

# structured diff against the closest baseline ref
deno task replay:kernel -- --input video-analyzer/live_next/fixtures/assist_trace.json --baseline-ref auto --json

# workbench evidence + fuzz invariants
deno task evidence:live-next --no-baseline --out artifacts/live-next-evidence.json
```

- On a checkout without model weights, recorded streams report `unpinned` (not
  `fresh`); `--strict-freshness` still exits 0 because only proven stale fails.
  Report `unpinned` honestly and quote the stream/event/frame counts; never
  claim `fresh` without the active model hash.
- For behavior changes in kernel logic, run replay against `--baseline-ref` or
  the saved baseline JSON and check added/removed/moved events and track
  divergence; attach the structured diff to the proof.
- `verify:trace` / `assist_trace.test.ts` complement kernel replay with
  end-to-end assist conservation; run both when assist logic changes.

## Gotchas

- `kernel/` must stay pure: no `node:fs`, ONNX, camera/OCR, DOM, wall clock or
  randomness. `LIVE-KERNEL-BOUNDARY` enforces imports; `replay:kernel` tests
  determinism (same frames = byte-identical events/transitions).
- A stale header means the stream describes an older model/sensor stack. Do not
  "refresh" the header by hand or bypass strict freshness; re-record or state it
  as stale and fix the root cause.
- `deno task replay:kernel` takes task args after `--` (Deno task separator);
  without it option parsing may drop arguments or hit Deno task flags.
- Missing observation directory / no `*.jsonl` files: `replay:golden` prints a
  `DEGRADED` notice with a hint and falls back to checked-in fixtures; state the
  golden path is unavailable on this machine. Don't create an empty pass from
  zero streams.
- `unpinned` includes hand-written fixtures and streams with no active model on
  this machine; that is distinct from `stale`.
- Reading observations uses normal Deno permissions;
  `run_file.ts --record-observations` needs write access and the full
  model/ffmpeg stack (heavy paths belong on the designated golden-eval host).
