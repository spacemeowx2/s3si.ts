# Proof-Carrying Merge & the PR evidence bus

Two mechanisms keep the outer loop honest after PR #167 (green unit tests, two
duplicate-counting bugs on real footage) and PR #163 (a release PR merged
without a packaging audit):

1. **Evidence-Gated Autonomy** — a deterministic PR boundary classifier that
   decides whether CI alone can prove a change, and locks auto-merge until the
   right structured proof exists on the current `head_sha`.
2. **Structured cross-machine evidence bus** — a CLI that lets each verifying
   machine update its own PR evidence comment in place.

Both are pure, unit-tested TypeScript:

| Module                        | Responsibility                                                                   |
| ----------------------------- | -------------------------------------------------------------------------------- |
| `verify/proof/types.ts`       | shared vocabulary (proof kinds, boundary classes, gate result)                   |
| `verify/proof/boundary.ts`    | deterministic file → boundary classifier                                         |
| `verify/proof/evidence.ts`    | marker serialize/parse/validate, per-kind verdicts, idempotent comment targeting |
| `verify/proof/gate.ts`        | boundary + evidence + human approval → one gate state                            |
| `verify/proof/bus.ts`         | argument parsing and the network-free publish/verify plan                        |
| `scripts/pr-evidence-bus.ts`  | `gh` shell for `publish` / `verify`                                              |
| `scripts/pr-evidence-gate.ts` | final `--gate` check used before `gh pr merge --auto`                            |

The T3 triage mirror `.t3/workflows/lib/pr-triage-lib.mjs` carries the same
rules; `verify/triage-workflow.test.ts` asserts parity, so a rule added on one
side without the other fails `deno task verify:self`.

## 1. Boundary rules

First match wins, evaluated per changed file, unioned across the PR.

| Rule id              | Paths                                                                                                                                                   | Required proof      | Why                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ---------------------------------------------------------------------- |
| `test-only`          | `*.test.ts`, `test/`, `tests/`, `__tests__/`, `*_test.go`                                                                                               | — (proven-internal) | tests cannot change production behaviour                               |
| `release-artifact`   | `nix/**`, `gui/CHANGELOG.md`, `src/constant.ts`, `flake.nix`, `flake.lock`                                                                              | `release-audit`     | the packaged artifact ships to users                                   |
| `model-weights`      | `video-analyzer/{models_b4,detect/models,recognition/models,recognition/gold,temporal/models}/**`, `*.onnx`, `*.onnx.data`, `*.pt`, `*.pth`, `*.tflite` | `ab-eval`           | a different ONNX must be run on real recordings                        |
| `ui-visual`          | `gui/**`, `verify/feature-map.json`, any `.html/.htm/.css/.scss/.sass/.less/.tsx/.jsx/.vue/.svelte`, `overlay*.ts`, `companion*.html`                   | `ui-review`         | rendering needs a rendered review                                      |
| `docs`               | `docs/**`, `README*`, `CHANGELOG.md`, `LICENSE`, `gui/README*`                                                                                          | —                   | no runtime behaviour                                                   |
| `inference-pipeline` | `video-analyzer/live_next/**`, `schemas/**`, `eval/**`, `classifier/**`, `detect/**`, `recognition/**`, `temporal/**`                                   | `ab-eval`           | schema/pipeline changes alter what the model sees                      |
| `external-contract`  | `src/splatnet3.ts`, `src/iksmt.ts`, `src/types.ts`, `src/nsoAppVersion.ts`, `src/exporters/**`, `share-receiver-worker/src/**`                          | `contract-audit`    | wire payloads are consumed outside this repo                           |
| `internal-logic`     | everything else (`src/RankTracker.ts`, `scripts/*.ts`, `verify/*.ts`, …)                                                                                | — (proven-internal) | static checks + unit tests + model checker + trace replay are complete |

`proven-internal` PRs keep today's Tier 1 rules unchanged. A
`requires-external-evidence` PR can never auto-merge on green checks alone.

## 2. Fail-closed unlock matrix

| Boundary                   | Evidence on current head   | Human approval | Result                                                           |
| -------------------------- | -------------------------- | -------------- | ---------------------------------------------------------------- |
| proven-internal            | not required               | –              | normal Tier 1 conditions                                         |
| requires-external-evidence | every required kind `pass` | –              | **unlocked**, auto-merge may run                                 |
| requires-external-evidence | missing / stale head only  | –              | **locked** (fail-closed)                                         |
| requires-external-evidence | any `fail` on this head    | yes            | **locked** (fail beats approval)                                 |
| requires-external-evidence | missing / stale            | yes            | `approved-manual`: a person merges by hand, automation stays off |

The boundary is always recomputed from the diff — `--proof-json` can only add
satisfied _kinds_, never reclassify a PR as internal. `evidence:verify` accepts
a block only when `verdict === "pass"` **and** `head_sha` is the current PR
head, so pushing a new commit re-locks the gate until the proof is re-run.

## 3. Evidence block protocol (`s3si-evidence:v1`)

One marker line per (kind, machine), inside a PR comment:

```text
<!-- s3si-evidence:v1 {"kind":"ab-eval","head_sha":"<40-hex>","machine":"S8845Box","verdict":"pass","model_sha256":"<64-hex>","metrics":{"macro_f1":0.931,"discs":13}} -->
```

Fields:

| Field                      | Required                        | Rules                                                           |
| -------------------------- | ------------------------------- | --------------------------------------------------------------- |
| `kind`                     | yes                             | `ab-eval` \| `release-audit` \| `ui-review` \| `contract-audit` |
| `head_sha`                 | yes                             | 7–40 hex, compared by prefix against the PR head                |
| `machine`                  | yes                             | `[A-Za-z0-9][A-Za-z0-9._-]{0,63}` (no markdown injection)       |
| `verdict`                  | yes                             | `pass` \| `fail`                                                |
| `model_sha256`             | for `ab-eval` / `release-audit` | 64 hex, ties the proof to an artifact                           |
| `metrics`                  | no                              | object of finite numbers / strings, keys `[A-Za-z0-9._-]{1,64}` |
| `generated_at`, `workflow` | no                              | provenance strings                                              |

Unknown fields, unknown kinds, malformed hex, non-scalar metrics and unparsable
JSON are rejected (`parseEvidenceBlocks` reports them as issues, never as
evidence). Publishing validates first, so the bus can never write a block the
gate would silently ignore.

Publishing is **idempotent per (kind, machine)**: the existing comment from that
machine for that kind is rewritten (`PATCH`) instead of appending a new one, so
re-running an AB does not flood the timeline. Comments from other machines or
kinds are never touched.

### Inference releases

When inference and release files change together, run both
[strict passes](../video-analyzer/eval/README.md#golden-clip-ab-gate) on
S8845Box using the exact PR head and baseline. Merge the two reports'
`proof_metrics` into the A/B marker and add the observed process results as
`golden_gate_exit_code` and `desktop_gate_exit_code`. Keep both reports. Each
must show complete coverage, success, and passing performance at the prescribed
FPS and team setting. All 12 complete games must match the labels. The partial
recording is compared separately. Desktop also needs all four validation games
without a per-field regression. Report their actual accuracy.

The tag workflow rechecks the merged tree, the exact audited package digest, and
current evidence from project contributors before publishing. A failed or
incomplete run overrides a declared pass. The checks validate the summaries.
Keep the original videos and detailed reports private on the testing host.

## 4. Commands

Example for a non-release A/B check on S8845Box. Replace the example metrics
with actual measurements and set the head to the tested commit before
publishing.

```bash
deno task evidence:publish \
  --pr 167 --kind ab-eval --machine S8845Box --verdict pass --dry-run \
  --model-sha256 "$(shasum -a 256 video-analyzer/models_b4/assist-yolo.onnx | cut -d' ' -f1)" \
  --metric macro_f1=0.931 --metric discs=13 --metric frames=18421 \
  --workflow live-next-golden-ab
```

`--head-sha` defaults to the PR's current head (`gh pr view --json headRefOid`);
`--dry-run` prints the exact comment without touching GitHub.

CI / local gate:

```bash
deno task evidence:verify --pr 167 \
  --files-from artifacts/pr-evidence.json \
  --human-approval \
  --out artifacts/proof-gate.json
```

Exit `0` only when the diff's required kinds are all `pass` on the current head.
`1` for missing / stale / failing evidence (and for `approved-manual`, because
automation must not proceed). The PR comment gets a hidden marker so the T3 bot
reads the same verdict:

```text
<!-- s3si-proof:v1 {"head_sha":"…","boundary":"requires-external-evidence","required":["ab-eval"],"satisfied":[],"unlocked":false,"unlocked_by":null,"human_approved":false} -->
```

## 5. Workflow wiring (`pr-evidence.yaml`)

- `gate` job runs
  `evidence:verify --head-sha ${{ github.event.pull_request.head.sha }}` into
  `artifacts/proof-gate.json` (read-only, `continue-on-error` so a locked
  external PR does not show a red check that would block a manual merge).
- `evidence` is rebuilt with `--proof-json artifacts/proof-gate.json`, so the
  sticky comment, the risk tier and the hidden marker all agree.
- Labels: `needs-ui-review`, `auto-merge-eligible`,
  `requires-external-evidence`.
- `gh pr merge --auto` runs only when the gate script passes **and** the raw
  proof gate is unlocked for this exact head. When the gate is locked the job
  calls `gh pr merge --disable-auto`, so a push after an earlier unlock cannot
  ride armed auto-merge onto a head with no evidence.
