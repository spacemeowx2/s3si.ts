# s3si.ts feature map

Behavior-level inventory of `s3si.ts` (CLI uploader, native desktop GUI, OBS
live overlay, recognition pipeline and Cloudflare Worker). Agents use this map
to decide what to drive and what evidence counts. Humans use it as the
regression checklist.

This map mirrors the existing machine-readable feature list in
[`verify/feature-map.json`](../../../../../verify/feature-map.json) but is
organized for driving a running build or real entry point. One file per feature
area, shared conventions in this README, multi-surface journeys in a single file
at the end.

## Baseline preconditions

- Run `deno task doctor` and clear `FAIL` and `STALE BUILD` lines before
  driving. On a fresh checkout build GUI bundles
  (`cd gui && npm ci && npm run
  bundle:s3si && npm run bundle:live`) when a UI
  path needs them.
- Work from the checkout under test. Never mutate the user's real profile, data
  directory (`~/Library/Application Support/s3si`, `%APPDATA%\s3si`,
  `~/.config/s3si`) or credentials; copy profiles to a temp directory and pass
  `--profile-path` / isolated test seams.
- The main GUI window is native Go (`ui.Tester`); the OBS overlay, LAN companion
  and replay player are real Web pages served by
  `video-analyzer/live_next/server.ts`. Do not look for a DOM behind the native
  window.
- The live analyzer needs ffmpeg, downloaded models, and `onnxruntime-node`
  (`cd video-analyzer && npm install` or first-run download). Missing models
  report `unpinned` observation freshness and fail real inference; declare the
  path unreachable with the missing dependency.
- Use a free port and temp output directory for `server.ts` / `run_file.ts`;
  stop every process you start and re-check with `doctor`.
- Heavy golden video A/B and `ab-eval` belong on the designated golden-eval
  host; never run heavy golden evaluation on the live gaming/streaming host.
  Keep quick targeted probes on a workstation.
- Prefer existing gates (`deno task verify:fast`, `verify:runtime`, `verify:ui`,
  `verify:trace`, `replay:kernel`, `golden`, `worker:test`, `go test ./...`)
  over ad-hoc scripts.

## Proof and skip reporting

For a fix or feature, the relevant feature leaf defines the coverage set. When a
change spans CLI/GUI/overlay/worker surfaces, also read
`multi-surface-journeys.md`.

- Exercise every reachable entry point, mode, and success / cancel / error /
  empty / persistence path the change can affect.
- Record the trigger and the final observable state (`/healthz`, DOM/selector
  assertions, exported files, R2 keys, screenshots, test names).
- Mocks count only behind the same production boundary an unavailable external
  dependency would use (for example an in-memory R2 fake in Worker tests or a
  fake `Env` fetcher in CLI tests). They do not count when they skip the
  renderer, scheduler, HTTP router, persistence or pipeline under test.
- When a path is unreachable, name it, state whether account, network, OS,
  hardware, credential or missing-dependency blocks it, and cover the closest
  real path that remains (unit/trace/Worker/native `ui.Tester` test).

## Full sweep

Walk this map top to bottom for a broad regression. Finish with
`multi-surface-journeys.md`. Keep new entries behavior-level, grounded in
selectors, routes, files or visible state, and short enough to run without
reading source.

## CLI uploader

- [cli-auth](cli-auth.md): nxapi consent, Nintendo browser login, token refresh,
  `tokenFile`, `--login-only`.
- [cli-sync-export](cli-sync-export.md): stat.ink / Splashcat / file exporters,
  list methods, monitor mode, rank tracking, local cache.
- [cli-jsonrpc-daemon](cli-jsonrpc-daemon.md): stdio JSON-RPC login/export
  service used by the GUI and embedders.

## Desktop GUI (native Go + embedded WebView previews)

- [gui-profiles](gui-profiles.md): profiles sidebar, status console, upload
  controls, quick setup, per-profile settings, scheduler/tray, shortcuts.
- [gui-battles](gui-battles.md): local battle history tab, day grouping,
  win-rate/K/D summary, VS and Salmon Run detail dialogs.
- [gui-diagnostics](gui-diagnostics.md): diagnostics dialog, log
  filtering/coloring, copy technical info, deferred clear with Undo, live log
  dialog.
- [gui-support-logs](gui-support-logs.md): one-click send-logs dialog,
  redaction, size caps, report id and `/v1/logs` upload.
- [gui-live-workspace](gui-live-workspace.md) covers independent live capture
  and recording review, source selection, preparation, health and LAN access.
- [gui-live-layout](gui-live-layout.md) covers the live OBS layout editor, local
  preview, drag, scale, visibility, presets and persistence.
- [gui-match-feedback](gui-match-feedback.md): Recent Matches, truth alignment,
  auto-telemetry consent, feedback dialog, match bundles and recording pairing.
- [gui-settings-updates](gui-settings-updates.md): Settings & updates dialog
  (language, Nintendo login mode, close action, updates, match-data settings,
  repair data directory).

## OBS overlay and live surfaces

- [obs-overlay](obs-overlay.md): `/overlay.html`, `/ws`, `/healthz`,
  `/layout.json`, chart modes, tactical/objective HUD, edit mode.
- [lan-companion](lan-companion.md): `/companion` read-only page, token gate,
  LAN address selection, QR card, loopback-only write boundary.
- [replay-player](replay-player.md) covers desktop and browser playback,
  asynchronous analysis, event navigation and seekable `/media` delivery.

## Recognition pipeline and evaluation

- [live-detection](live-detection.md): L1/L2 two-stage gate,
  OCR/context/temporal/feed/roster/special/objective, model manifest admission.
- [live-kernel-replay](live-kernel-replay.md): pure MatchKernel,
  FrameObservation recording/freshness, `replay:kernel`, `replay:golden`, fuzz
  and state graph.
- [golden-eval](golden-eval.md): truth schemas, `events.py`, golden clip
  manifest/gate, LOMO evaluation, report completeness contract.

## Cloudflare Worker and feedback loop

- [worker-r2-receiver](worker-r2-receiver.md): share receiver Worker routes,
  strict field allow-list, R2 key layout, idempotency, deploy and tests.
- [vod-repro-queue](vod-repro-queue.md): pull feedback from local export/R2, VOD
  validation, `yt-dlp` replay manifest and recording pairing.

## Verification engineering

- [verification-harness](verification-harness.md): `verify/` acceptance
  pipeline, guardrails, state model, visual gate, evidence/proof-carrying merge
  and this skill's doctor/fast entries.

## Multi-surface journeys

- [multi-surface-journeys](multi-surface-journeys.md): CLI→GUI upload, live
  capture→overlay/companion/feedback→VOD queue, recording timeline, live layout,
  support logs, PR acceptance and kernel/golden replay.

## Entry contract

Every feature leaf uses the same four H2s, in order:

1. `Sub-features`
2. `How to get to it (user POV)`
3. `Driving it with verify-s3si`
4. `Gotchas`

`multi-surface-journeys.md` is a journey file (free-form H2s), linked last from
this README. `deno task verify:features` (`verify/feature-skill.ts`) enforces
that this index and the leaf files match 1-to-1, that every leaf carries the
four H2s with non-empty bodies, and that `AGENTS.md` links this skill.
