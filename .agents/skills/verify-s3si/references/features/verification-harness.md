# Verification harness and PR acceptance

The repository's executable verification toolchain under `verify/`, `scripts/`
and CI workflows: static guardrails, formal state model, runtime/CDP and visual
gates, PR evidence/risk tiers, proof-carrying merge and the verify-s3si
doctor/fast entries.

## Sub-features

- static-guardrails: `deno task verify:static` runs toolchains
  (`deno fmt/lint/check/test`, analyzer tests, GUI npm bundles, `go vet`,
  `go test -race`, `go build`) plus custom rules (`ARCH-BOUNDARY`,
  `NATIVE-UI-*`, `PACKAGING-LIVE-BUNDLE`, `I18N-*`, `ANTI-SLOP-*`,
  `CI-CJK-FONTS`, `CI-MACOS-PR-ISOLATION`, `EVIDENCE-GATE-*`,
  `LIVE-KERNEL-BOUNDARY`, `LIVE-ASSIST-TICK`, `LIVE-PIXEL-ANCHOR`,
  `MODEL-MANIFEST-BYPASS`, `CHANGELOG-USER-FACING`, `DETECT-GOLDEN-GUARD`,
  `GUI-NO-SYNC-WEBVIEW-EVAL`, `GUI-ATOMIC-DATA-WRITE` when present).
- state-model: `deno task verify:model` / `verify/state-machine.ts` BFS proofs
  LiveManager invariants (`INV-1`..`INV-7`) and audits Go transitions; report
  includes states/transitions graph (`state-chart.mmd` in acceptance runs).
- runtime-and-ui: `deno task verify:runtime` runs model downloader SHA-256
  mirror, synthetic ffmpeg camera, native `ui.Tester` views
  (`go test -run
  TestNative`) and overlay.html CDP; `deno task verify:ui`
  captures FeatureMap-driven native screenshots and overlay/companion pages,
  comparing same-runner origin/main baseline (no committed OS baselines);
  `verify:preview` checks the generated PR review page in Chromium;
  `verify:perf` prepares both bundles before timing and measures live_next
  throughput/RSS/bundle bytes as median of 6 alternating paired rounds (each a
  median of 5 timed passes after 3 warm-ups over 30,000 frames; thresholds stay
  duration 15% / RSS 20% / bundle 2%). `verify/perf.test.ts` pins preparation
  before sampling, symmetric-order pass, and >15% regression rejection.
- evidence: `deno task evidence --pr <N>` writes `artifacts/pr-evidence.json`
  with changed file classes, FeatureMap nodes, checks, perf, visual diffs and
  risk tier; `preview:r2` publishes throwaway interactive review page to R2 with
  30-day lifecycle (never telemetry bucket); `scripts/live-next-evidence.ts`
  builds kernel/trace/fuzz workbench; `verify:feature-map.json` is the
  machine-readable feature vocabulary.
- proof-carrying-merge: `verify/proof/{types,boundary,evidence,gate,bus}.ts`
  classify external boundaries (`ab-eval`, `release-audit`, `ui-review`,
  `contract-audit`), parse/publish idempotent `s3si-evidence:v1` comments, gate
  auto-merge fail-closed until required proof passes on current head;
  `evidence:publish` / `evidence:verify` CLI wrappers.
- acceptance-cli: `deno task accept run --pr <N>` creates an isolated worktree
  under `.accept/worktrees/pr-<N>`, runs static + model + runtime suites, writes
  `.accept/runs/pr-<N>-*/report.{md,json}`, viewer and screenshots;
  `accept
  cleanup --pr <N>` removes worktree; `verify/cli.ts` supports
  `static|model-check|runtime|feature-map|ui|prepare|cleanup`.
- verify-skill-tools: `deno task verify:features` checks the verify-s3si Feature
  Map tree (README index ↔ leaves 1-to-1, four H2s, AGENTS.md entry);
  `deno task doctor` checks environment/build freshness/golden assets/live port;
  `deno task verify:fast` chains support checks + tree check + live lint + Deno
  tests + analyzer tests + Go tests + strict golden-observation replay.
- support follow-up: `deno task verify:support` validates the anonymous case
  register in `verify:fast`, `verify:static` and CI. The shell release workflow
  checks same-version claims against the downloaded Windows installer before
  publishing. See `multi-surface-journeys.md` for the review procedure.
- pr-acceptance-skill: `.agents/skills/pr-acceptance/SKILL.md` defines the
  review loop over acceptance artifacts and semantic audit; this `verify-s3si`
  skill defines feature-level driving and proof.

## How to get to it (user POV)

This is a developer/agent surface, not an end-user screen. Run
`deno task
doctor` and `deno task verify:fast` locally; run
`deno task accept run --pr
<N>` to accept a PR; CI (`ci.yaml`,
`pr-evidence.yaml`, `gui.yaml`) posts evidence comments, labels and gates
auto-merge; maintainers publish proof blocks from the machine that ran the real
check.

## Driving it with verify-s3si

```bash
deno task doctor
deno task verify:support
deno task verify:features
deno task verify:fast

# full static / state model / runtime / UI gates
deno task verify:static
deno task verify:model
deno task verify:runtime --out artifacts/e2e-runtime
deno task verify:ui

# targeted self tests for verify/
deno task verify:self
deno test verify/feature-skill.test.ts verify/doctor.test.ts verify/fast.test.ts verify/perf.test.ts

# PR acceptance (isolated worktree) and cleanup
deno task accept run --pr <N> --keep-worktree
deno task accept cleanup --pr <N>
```

- When adding a guardrail, add positive/negative unit tests in
  `verify/verify.test.ts` or a dedicated `verify/*.test.ts`, keep the rule in
  `runStaticGuardrails`, and prove it on a fixture temp dir. For a recurring
  review bug, promote it to `verify/` in the same change.
- New deterministic checks should be wired into a task CI actually runs and
  documented here/feature map; `deno task verify:features` and
  `verify/doctor.test.ts` cover the skill tree checker.
- `verify:ui` and `verify:runtime` need Chromium (set `CHROME_BIN` or install
  Playwright chromium); CJK fonts (`fonts-noto-cjk`) are required on Linux for
  screenshots — `CI-CJK-FONTS` enforces workflow installation. If no Chromium is
  available, record the skipped browser scenario and run the native/Go and Deno
  portions.
- For proof-carrying changes, run the real external check on the right machine
  and publish a verdict block for the current head; never publish for an
  untested head or relabel a boundary.
- For changes requiring both `ab-eval` and `release-audit`, include the
  [strict golden results](../../../../../docs/proof-carrying-merge.md#inference-releases)
  from the same head in the A/B evidence. The gate checks label accuracy and
  coverage separately from comparisons with the previous release.

## Gotchas

- `verify/feature-map.json` and the new `verify-s3si` markdown tree serve
  different layers: the JSON drives risk/visual/evidence mapping; the markdown
  tree drives human/agent behavior verification. Keep both updated when a
  feature boundary changes.
- Tier 1 auto-merge requires zero UI change, no perf regression, all checks
  green, E2E green; governance/core/pipeline/verify/AGENTS/deno.json changes are
  always Tier 2. Don't expect this skill/governance PR to auto-merge.
- Do not weaken tests or delete assertions; test-weakening reports block Tier 1
  (see `verify/test-weakening.ts`). Prefer adding checks over loosening.
- `verify:fast` is a fast pre-PR subset, not a replacement for `verify:static`
  or `verify:runtime` when the change touches those boundaries.
- `open` and `changed` support cases list missing evidence without blocking
  unrelated releases. In ordinary CI, `verified` and `recovered` claims require
  the matching public GitHub release. Only `recovered` requires confirmation
  from the affected player. The owner records replies and review times manually.
- Acceptance runs create `.accept/worktrees`; always clean up with
  `accept cleanup` or `git worktree remove` so doctor/next runs aren't confused.
- macOS is post-merge/release signal only; PR workflows intentionally exclude
  macOS jobs (`CI-MACOS-PR-ISOLATION`). Local macOS proof is still valid
  evidence when reported with environment details.
- Screenshot capture freezes clocks/timers/canvas text to avoid false diffs;
  don't add nondeterministic animations/text to visual scenarios without
  handling that harness.
- Capture `profile:empty` before adding any fixture accounts. Compare both
  revisions at 880 × 600, 1120 × 760 and 1440 × 900 so the first-launch layout
  stays visible in the PR review.
