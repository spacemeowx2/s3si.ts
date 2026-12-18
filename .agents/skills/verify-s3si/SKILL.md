---
name: verify-s3si
description: "Drive, verify and prove user-visible behaviour in s3si.ts through its real production entry points (Deno CLI, native Go GUI, OBS overlay/replay Web pages, recognition pipeline, Cloudflare Worker) with checkout-safe doctor, evidence and cleanup discipline."
disable-model-invocation: true
---

# Verify s3si.ts

Use this skill to decide **what** to drive, **how** to reach it as a user, and
what evidence counts for a change in `s3si.ts`. The behavior inventory lives in
[`references/features/`](references/features/README.md).

The repository already has executable gates: `verify:static`, `verify:model`,
`verify:runtime`, `verify:ui`, `verify:perf`, `replay:kernel`, `golden`,
`evidence:live-next`, `worker:test`, `go test`, and `accept run --pr <N>`. This
skill is the agent loop around them — it does not replace or re-implement them.

## Pick a flow

`test -f .git && echo checkout || echo workspace` distinguishes an isolated git
worktree / checkout (`.git` is a file) from the main workspace (`.git` is a
directory).

- **Isolated checkout / worktree:** drive only this checkout's files; keep temp
  profiles, exports, caches and screenshots outside the repo or under the
  ignored `.accept/` / `artifacts/` directories. Run
  `deno task accept run --pr
  <N>` when you want a disposable worktree owned by
  the acceptance harness.
- **PR acceptance:** the existing `.agents/skills/pr-acceptance/SKILL.md`
  contract owns isolated worktrees (`.accept/worktrees/pr-<N>`) and full
  artifact runs. Use `verify-s3si` to pick targeted user paths and evidence
  while reviewing.
- **Main workspace:** the desktop app may be installed and running. Never test
  against the user's real profile or data directory: copy profile files to a
  temp directory, pass `--profile-path`, or use `ui.Tester` / test seams.

Heavy golden replays and `ab-eval` run on the designated golden-eval host (using
its local `s3si-golden-media/` mirror). Keep quick targeted probes on a
workstation; never run heavy golden/offline evaluation on the live
gaming/streaming host.

## The loop: launch → doctor → drive → prove → clean up

### 1. Launch (prepare the real entry point)

- **CLI:** `deno run -A s3si.ts --help` starts with no network; real runs need
  `profile.json` (prefer a temp copy) and SplatNet/nxapi reachability.
- **GUI:** build bundles first
  (`cd gui && npm ci && npm run bundle:s3si &&
  npm run bundle:live`), then
  `npm run dev` or a built app. The main window is native Go (`ui.Tester` tests
  in `gui/`); only the overlay layout preview and the file-replay player embed a
  `ui.WebView`.
- **Live analyzer / OBS overlay:** `deno task live` or
  `deno run -A video-analyzer/live_next/server.ts --file <recording> --port
  <free-port>`;
  models and `onnxruntime-node` are downloaded/prepared on first use. The
  overlay/companion/player pages are real Web pages and can be driven over CDP.
- **Share receiver Worker:** `cd share-receiver-worker && deno test src/` is
  offline; `npx wrangler dev` runs the Worker with emulated R2 if an HTTP drive
  is needed.
- **GUI build artifacts:** `gui/resources/bundle/*` and `gui/resources/live/*`
  are generated and may be absent on a fresh checkout. Missing output is normal;
  an existing output older than its sources is a stale build.

### 2. Doctor (clear the environment before believing anything)

```bash
deno task doctor
```

`doctor` reports checkout context, toolchains (Deno, Node/npm, Go, ffmpeg,
Chromium, yt-dlp), Feature Map tree drift, GUI build freshness, golden
media/observation availability, whether the live port is in use, and leftover
`.accept/worktrees`. Clear every `FAIL` and `STALE BUILD` before driving. A
missing optional asset (no Chromium, no recording, no model weights) is an
unreachable-path reason, not a fake pass.

Run the fast gate before/after a change or before writing the proof:

```bash
deno task verify:fast
```

It reuses existing gates only: Feature Map tree check, `verify:live-lint`, Deno
unit tests, analyzer tests, `go test ./...`, and strict golden-observation
kernel replay (`replay:golden` when that task exists, otherwise the same
`replay:kernel --strict-freshness` invocation over the observation directory or
checked-in fixtures).

### 3. Drive (real user path, every reachable mode)

1. Match the change to one or more leaves in
   [`references/features/README.md`](references/features/README.md); read those
   leaves before acting.
2. Drive the production entry point: CLI flags and exporters, native GUI views
   through `ui.Tester` plus rendered screenshots, HTTP/WebSocket routes of
   `server.ts`, the Worker router/handler, or the recognition pipeline via
   `run_file.ts` / `replay:kernel`. Never invoke private helpers as the primary
   proof and never stub out the pipeline under test.
3. Exercise every reachable entry point, success / cancel / error / empty /
   persistence path the change can affect. Wait on observable end states
   (`/healthz` verdict, DOM selectors, test signals, file contents), not fixed
   sleeps.
4. For broad sweeps, walk `references/features/README.md` top to bottom and
   finish with `references/features/multi-surface-journeys.md`.

### 4. Prove (what a skeptical reviewer accepts)

- Run `doctor` first and note the checkout/branch/HEAD. Evidence from a stale
  bundle or wrong tree does not count.
- Show the trigger and the stable end state in the same evidence: command + exit
  status, test names, screenshot/PNG path, `artifacts/*.json`, HTTP/WS response,
  exported file, `profile.json` diff, or `/healthz` fields.
- Verify side effects, not just pixels or exit codes: exported records, cache
  reuse, layout JSON, worker R2 keys, settings persisted across reload, logs.
- Re-run `deno task verify:fast` (or the relevant targeted gates:
  `verify:runtime`, `verify:ui`, `verify:static`, `worker:test`, `golden`,
  `verify:trace`, `replay:kernel`) and quote the actual result.
- **Mocks** count only behind the same production boundary an unavailable
  external dependency would use (e.g. an in-memory R2 fake in Worker tests or a
  fake `Env` fetcher). They never cover the renderer, scheduler, HTTP router,
  persistence or pipeline under test.
- **Unreachable paths:** state the exact path, why it is unreachable (no
  Nintendo account/session, network/nxapi outage, no capture device, macOS
  Camera permission, no ffmpeg/models, Windows-only DirectShow, unsupported OS),
  and cover the closest real path that remains (unit/trace/Worker/native
  `ui.Tester` test). Never report a skipped path as exercised.

### 5. Clean up

- Stop any analyzer server, ffmpeg child, `wrangler dev` or GUI/dev process you
  started; confirm the observed port is free (`doctor` re-check).
- Remove temp profiles/exports/caches/screenshots unless they are intentional
  artifacts; remove `.accept` worktrees with `deno task accept cleanup --pr <N>`
  (or `git worktree remove` when you made one manually).
- Never leave a dataset transfer HTTP server running (`AGENTS.md` transfer
  hygiene).
- Keep only the evidence artifacts the task asked for; record their paths in the
  report.

## Command surface (reuse, do not reinvent)

| Area              | Commands                                                                                                          |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| Environment       | `deno task doctor`, `deno task verify:features`, `deno task verify:fast`                                          |
| Static gate       | `deno task verify:static`, `deno task check`, `deno fmt --check`, `deno lint`                                     |
| State model       | `deno task verify:model` (LiveManager BFS invariants)                                                             |
| Runtime / UI      | `deno task verify:runtime --out artifacts/e2e-runtime`, `deno task verify:ui`                                     |
| Live pipeline     | `deno task verify:trace`, `deno task verify:live-lint`, `deno task --cwd video-analyzer test`                     |
| Kernel / Golden   | `deno task replay:kernel -- ...`, `deno task replay:golden` (when present), `deno task golden --no-main --strict` |
| Evidence / proof  | `deno task evidence:live-next --base-ref <ref>`, `deno task evidence --pr <N>`, `evidence:verify --pr <N>`        |
| Worker / feedback | `deno task worker:test`, `deno run -A scripts/pull_feedback_vods.ts --dir <folder>`                               |
| PR acceptance     | `deno task accept run --pr <N>`, `deno task accept cleanup --pr <N>`                                              |

Useful direct inspections:

```bash
deno run -A s3si.ts --help
deno run -A video-analyzer/live_next/server.ts --help
deno run -A scripts/pull_feedback_vods.ts --help
cd gui && go test ./...
curl -s http://127.0.0.1:8765/healthz
```

## Driving conventions

- **Native GUI:** the main window is Go `ui` code; there is no DOM/CDP for it.
  Verify with `go test ./...` (`ui.Tester` renders views, opens dialogs, fuzzes
  views) and `S3SI_NATIVE_SHOT=<dir>` PNG output via `verify:runtime` /
  `verify:ui`. Do not reach for Chromium to drive the profiles/battles/live
  tabs.
- **OBS overlay / companion / replay pages:** real pages served by
  `video-analyzer/live_next/server.ts`. Prefer stable IDs from the feature
  leaves (`#hud`, `#kbox b`, `#dbox b`, `#alive-self`, `#alive-enemy`,
  `#victim-list`, `#chart`, `#chart-panel[data-chart-style]`, `#objective-line`;
  companion `#conn.online`, `#kd-k`, `#kd-d`, `#theirs-alive`, `#objective`).
- **Server health:** `/healthz` is the source of truth for `smooth` / `waiting`
  / `lagging` / `dropping`; wait for the verdict instead of assuming startup
  succeeded.
- **Persistence:** layouts live in `overlay-layout.json` (plus `/layout.json` on
  the server), GUI navigation in `ui-state.json`, live settings in `live.json`,
  profiles split between `profile.json` and `gui.json`. Verify round trips
  through files/reload, not UI state alone.
- **Ports and profiles:** use a free port and temp copies of profiles; never
  mutate a real user's `~/Library/Application Support/s3si` (or platform
  equivalent) or profile tokens during verification.
- **Streaming/non-determinism:** the analyzer is live and frame-dependent;
  assert on stable state and recorded artifacts, not exact timing.
- **Manual paths:** real OS file pickers, native context menus, system-browser
  OAuth login, camera permission prompts, and real Nintendo/stat.ink accounts
  are manual or hardware-dependent. Mark them unreachable with the reason and
  use the nearest deterministic seam.

## Feature map maintenance (`maintain-verification` in the same PR)

The Feature Map is maintained as code, in the same PR as the behavior change:

- If a change adds/removes/renames a user-visible feature, entry point, route,
  flag, UI label/selector, persisted file, or verification command, update the
  matching `references/features/*.md` leaf in the same PR.
- Keep each leaf behavior-level and short enough to run without reading source;
  split a leaf when a section starts needing its own preconditions.
- Keep the four H2s exact: `Sub-features`, `How to get to it (user POV)`,
  `Driving it with verify-s3si`, `Gotchas`.
- Keep `references/features/README.md` index 1-to-1 with the leaf files, with
  `multi-surface-journeys.md` last; run `deno task verify:features` (enforced in
  `verify:fast` and CI tests) after any edit.
- If a review finds a recurring bug or false green, add a deterministic check in
  `verify/` (or fix the architecture) and record the driving caveat under
  `Gotchas`.
- Only document features that exist in code. Do not invent roadmap items.

## Owner skill files

- `.agents/skills/verify-s3si/SKILL.md` — this skill
- `.agents/skills/verify-s3si/references/features/README.md` — index and sweep
  order
- `.agents/skills/verify-s3si/references/features/*.md` — behavior-level leaves
- `.agents/skills/verify-s3si/references/features/multi-surface-journeys.md` —
  cross-surface journeys
