---
name: pr-acceptance
description: Run fully automated end-to-end PR acceptance for s3si.ts using the executable verification harness (static guardrails, formal state-machine verification, real Chromium CDP E2E, property-based UI fuzzing, and visual verification artifacts).
---

# Automated PR Acceptance Workflow

Follow this procedure when accepting or reviewing a PR in `s3si.ts`. Do not
trust code reading alone — review **verification artifacts** (guardrail outputs,
state-machine proof & diagram, runtime CDP results, property fuzzing, and
screenshots) alongside targeted inspection of risky diff areas.

## 1. Run the Automated Acceptance CLI

Run the unified harness against the target PR number (it checks out an isolated
worktree under `.accept/worktrees/pr-<N>`, runs all layers, writes artifacts to
`.accept/runs/`, and cleans up the worktree):

```bash
deno task accept run --pr <PR_NUMBER> --keep-worktree
```

Pass `--keep-worktree` if you need to inspect built files or targeted code in
the PR checkout during your review; remove it afterward with:

```bash
deno task accept cleanup --pr <PR_NUMBER>
```

## 2. Inspect Verification Artifacts

Read the generated artifacts under `.accept/runs/pr-<PR_NUMBER>-*/`:

1. `report.md` and `report.json`:
   - Layer 1 & 2 (**Toolchains & Guardrails**): `deno fmt/lint/check/test`,
     `video-analyzer` tests, `gui` `bundle:s3si`, `bundle:live`, `typecheck`,
     `build:web`, `go vet`, `go test -race`, `go build`, plus custom checks
     (`ARCH-BOUNDARY`, `CONTRACT-MYGO-RPC`, `PACKAGING-LIVE-BUNDLE`,
     `I18N-PARITY`, `I18N-BACKEND-COVERAGE`, `ANTI-SLOP-*`).
   - Layer 3A (**Formal State-Machine & Code Audit**): BFS invariant proof
     (`INV-1`..`INV-7`), Go concurrency/lifecycle audits, and `state-chart.mmd`.
   - Layer 3B (**Runtime CDP & Property Fuzzing**): `models.ts` local
     mirror/SHA-256 check, synthetic `ffmpeg` `camera.ts` check, headless
     Chromium GUI E2E walkthrough across states & locales (`zh-CN`, `en`, `ja`),
     40-step seeded property-based UI fuzzing, and 1920x1080 `overlay.html`
     WebSocket CDP test.
2. `screenshots/*.png`: inspect visual artifacts (or verify their
   dimensions/integrity) for layout regressions, clipped text, or broken
   translations.
3. Cross-check changed files against `verify/feature-map.json` to confirm every
   impacted user-facing feature has coverage.

## 3. Perform Targeted Semantic Audit (Only What Automation Cannot Prove)

After inspecting the automated evidence:

- Audit every `WARN` / `FAIL` finding in `report.json` against the actual PR
  source in `.accept/worktrees/pr-<PR_NUMBER>/` to verify whether it is a
  genuine defect, an acceptable trade-off, or a harness false positive.
- Check for subtle semantic bugs in the PR diff (race conditions, error
  handling, cross-platform Windows/macOS/Linux edge cases, security/path
  handling, UX glitches).
- Apply the **Inverted Pyramid rule**: for any new bug class you uncover
  manually, recommend the exact deterministic check to add to `verify/` so
  future PRs catch it automatically.

## 4. Produce the Acceptance Decision

Return a concise, evidence-backed Acceptance Report containing:

1. **Verdict**: `APPROVE` / `APPROVE WITH FOLLOW-UPS` / `REQUEST CHANGES`.
2. **Automated Verification Summary**: pass/fail/warn counts across Layer 1-2
   (Static), Layer 3A (State Machine), and Layer 3B (Runtime CDP + Property
   Fuzzing), with clickable links to `report.md`, `viewer.html`,
   `state-chart.mmd`, and key screenshots.
3. **Verified Findings**: concrete bugs or warnings confirmed in the PR code
   (with exact `file:line`), clearly distinguishing blocking issues vs
   non-blocking follow-ups.
4. **Harness Evolution Recommendations**: concrete deterministic rules/tests to
   promote into `verify/` next.
