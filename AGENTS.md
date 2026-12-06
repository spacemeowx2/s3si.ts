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
