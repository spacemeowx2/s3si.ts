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
- `gui/`: MyGo (Go backend + React frontend) desktop shell (`gui/src/` is
  browser renderer only; direct `useEffect`/`useLayoutEffect` is forbidden in
  product code and allowed only inside `gui/src/framework/`).
- `verify/`: Automated acceptance pipeline, deterministic guardrails,
  state-machine model checker, and CDP runtime verifier.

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

## PR Evidence & Tiered Merge

- `deno task verify:ui` — FeatureMap-driven fixed-viewport screenshots compared
  with a same-runner `origin/main` capture (no OS-specific baseline files).
- `deno task verify:perf` — live_next HMM frame throughput, RSS and bundle bytes
  vs `origin/main` (`artifacts/perf.json`).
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
- `deno task review:hub` — aggregates every open PR into
  `artifacts/pr-review-hub.html` with before/after sliders and batch commands.
- **Tier 1 auto-merge** needs all four: zero UI change, no perf regression, all
  static/lint/unit/invariant checks green, and E2E green.
- **Tier 2** is anything else — even a one-line CSS/HTML/TSX edit — and is
  blocked from auto-merge for batch human review.
- `.github/workflows/pr-evidence.yaml` posts the sticky evidence comment, labels
  UI PRs `needs-ui-review`, and enables squash auto-merge only for Tier 1.
