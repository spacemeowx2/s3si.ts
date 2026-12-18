# Agent Engineering Guide — `s3si.ts`

This repository invests in **executable constraints and automated verification**
rather than long prose rules.

## Core Rule

> Every time an agent makes a mistake or a review catches a recurring bug,
> encode it as a deterministic check in `verify/` (or fix the API/architecture
> so the bug is unrepresentable) instead of adding another bullet here.

## Repo Layers

- `src/`, `s3si.ts`, `initRank.ts`: Core Deno uploader CLI & SplatNet 3 / nxapi
  client.
- `video-analyzer/live_next/`: Real-time 5-model ONNX + OCR + HMM overlay server
  & `overlay.html`.
- `gui/`: MyGo desktop shell whose main window is native UI written in Go
  (`ui_*.go`): profiles, battle history, diagnostics, ⌘K palette and the live
  workspace. Only the OBS overlay preview surfaces load a page in a `ui.WebView`
  (the layout editor and the file-replay player, which composites the analyzer
  HUD over the recording); there is no React, Vite or generated TypeScript
  client.
- `verify/`: Automated acceptance pipeline, deterministic guardrails,
  state-machine model checker, native `ui.Tester` view checks, and the CDP
  verifier for the OBS browser source.
- `.t3/workflows/`: Durable T3 outer-loop workflows. `lib/pr-triage-lib.mjs` is
  the unit-tested Tier 1/Tier 2 decision logic the running bot uses; install
  with `deno task workflows:install`.

## Verification Entry Points

- Feature map (shared user-facing vocabulary): `verify/feature-map.json`
- Full PR acceptance (creates isolated worktree, runs static + formal
  state-machine + CDP runtime + property fuzzing + visual artifacts):
  ```bash
  deno task accept run --pr <NUMBER>
  ```
- Local workspace checks:
  ```bash
  deno task verify:static
  deno task verify:model
  deno task verify:runtime
  deno task verify:self
  ```
- PR acceptance skill for review/QA agents:
  `.agents/skills/pr-acceptance/SKILL.md`
- Project verification skill + behavior-level Feature Map tree:
  `.agents/skills/verify-s3si/SKILL.md`
  (`launch / doctor / drive / prove /
  clean up`). Run `deno task doctor`
  before driving a build, `deno task verify:features` for tree drift, and
  `deno task verify:fast` for the fast pre-PR gate (tree check + live lint +
  Deno/analyzer tests + `go test ./...` + strict golden-observation kernel
  replay). Maintain the Feature Map leaf in the same PR as a user-visible
  behavior change.

## PR Evidence & Tiered Merge

- `deno task verify:ui` — FeatureMap-driven fixed-viewport screenshots. Native
  GUI scenarios render through `ui.Tester` (`kind: native`) and compare with a
  same-runner `origin/main` capture when that checkout has native UI; the OBS
  overlay and LAN companion still compare their real pages. No OS-specific
  baseline files are committed.
- `deno task verify:perf` — live_next HMM frame throughput, RSS and bundle bytes
  vs `origin/main` (`artifacts/perf.json`), prepared before timing and compared
  as alternating paired rounds (median of 6 rounds x median of 5 timed passes
  over 30,000 frames; 15% duration / 20% RSS / 2% bundle thresholds).
- `deno task evidence --pr <N>` — writes `artifacts/pr-evidence.json`: changed
  file classes, FeatureMap nodes, checks, perf, visual diffs, risk tier.
- `deno task preview:r2` — builds the single-PR interactive review page
  (`artifacts/pr-review-page/index.html`) and publishes it plus its
  before/after/diff PNGs to the **throwaway** public-read R2 bucket
  (`pr-<num>/<short-sha>/`) with a **30-day lifecycle rule**. Needs
  `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_PUBLIC_BASE_URL`, `CLOUDFLARE_API_TOKEN`;
  without them it degrades to the local artifact (fork PRs never turn red).
  Never publish previews into the telemetry bucket.
- `deno task verify:preview` — loads the generated page in Chromium and asserts
  mode switching, slider dragging and zero console errors.
- Linux screenshots need CJK fonts: install `fonts-noto-cjk` and run
  `fc-cache -fv` before capturing. `verify:static` enforces this with the
  `CI-CJK-FONTS` rule — without the package Chinese renders as `□` tofu while
  the visual gate still passes.
- **Tier 1 auto-merge** needs all four: zero UI change, no perf regression, all
  static/lint/unit/invariant checks green, and E2E green. Non-macOS GitHub
  checks must also be green; macOS is post-merge/release signal, never a PR gate
  (`CI-MACOS-PR-ISOLATION` guardrail).
- **Tier 2** is anything else — even a one-line CSS/HTML/TSX edit — and is
  blocked from auto-merge for batch human review. Core algorithm and governance
  red lines (`.github/workflows/`, `.t3/workflows/`, `verify/`, `AGENTS.md`,
  `deno.json`/`deno.lock`, `gui/*.go` core, live pipeline/server) are always
  Tier 2. Test-only edits are unit tests, not governance.
- `.github/workflows/pr-evidence.yaml` posts the sticky evidence comment, labels
  UI PRs `needs-ui-review`, and enables squash auto-merge only for Tier 1. The
  T3 `pr-triage-batch-review` workflow squash-merges the same Tier 1 set
  directly, re-checks the head with `--match-head-commit`, then deletes the
  merged branch.

## Proof-Carrying Merge (external boundaries)

See `docs/proof-carrying-merge.md`. Green checks are not proof: a PR touching
the inference pipeline (`video-analyzer/live_next/**`, schemas, model weights)
needs `ab-eval`, a release artifact (`nix/**`, `gui/CHANGELOG.md`,
`src/constant.ts`) needs `release-audit`, a UI/visual file needs `ui-review`,
and an external wire contract (`src/splatnet3.ts`, `src/exporters/**`, …) needs
`contract-audit`.

- Boundary classification is deterministic and unit-tested
  (`verify/proof/boundary.ts`); it is recomputed from the diff on every run, so
  no label, comment or agent memory can mark an external PR "internal".
- Auto-merge stays **locked by default** for those boundaries. It unlocks only
  when the current `head_sha` carries a `verdict: pass` block of every required
  kind, published by the machine that ran the real thing:
  `deno task evidence:publish --pr <N> --kind <kind> --machine <name> --verdict pass …`
- `deno task evidence:verify --pr <N> --files-from artifacts/pr-evidence.json`
  is fail-closed: stale `head_sha`, `verdict: fail`, malformed markers and
  missing kinds all keep the gate locked. A human approval lets someone merge by
  hand; it never re-enables automation.
- Blocks are `<!-- s3si-evidence:v1 {…} -->` comments, one per (kind, machine),
  rewritten in place. The T3 bot reads the hidden `<!-- s3si-proof:v1 {…} -->`
  marker so it refuses the same PRs the CI gate refuses.
- Never work around the gate by relabeling a file, splitting an external change
  into an "internal" PR, or publishing a block for a head you did not test.
- **Golden & validation video A/B host**: always run heavy golden / validation
  video replays and `ab-eval` on **`S8845Box`** (using its local
  `s3si-golden-media/` mirror holding both the 13-clip `golden_clips.json` suite
  and new validation sets such as `val_2026-12-15.json`). Keep heavy full-suite
  replays off Mac mini (reserve Mac mini for quick targeted probes), and
  **never** run golden video testing or heavy offline evaluation on
  `SpaceI5-950` (that machine is the user's live gaming/streaming host).
- **Cross-machine transfer hygiene**: never leave
  `python3 -m http.server --bind 0.0.0.0` running to transfer datasets or model
  weights. Use a one-shot `scp` or Taildrop push instead. If a temporary HTTP
  server is truly required, wrap it in `timeout 600` and clean it up explicitly
  when the transfer finishes.

## Subagent Model Routing

- Coding/implementation subagents default to DeepSeek
  (`opencode / magpie/auto/deepseek-v4.1-flash`, or `deepseek-v4-pro` for harder
  work). Do not dispatch implementation work to Google models by default.

## Release Policy (ship promptly)

- Do not let merged user-facing fixes or features pile up unreleased on `main`:
  once a user-facing fix (especially a live performance, recognition, or GUI bug
  fix) lands on `main`, cut a patch/minor GUI release promptly by default
  instead of waiting to batch many changes.
- Follow the documented single-PR release flow in `gui/README.md`: update
  `gui/CHANGELOG.md`, run `prepare-release.yaml` on the release branch, pin the
  prepared `.deb` with
  `npm run prepare:release -- --version <ver> --run-id <id>`, merge the release
  PR, and push the lightweight `shell-v<ver>` tag.
- Write `gui/CHANGELOG.md` strictly for players (it is shown verbatim in the
  in-app update popup), following the Bad/Good examples in `gui/README.md` —
  enforced deterministically by `CHANGELOG-USER-FACING` in `verify:static`.
- If `share-receiver-worker/` changed, deploy the Worker before tagging the GUI
  release.
