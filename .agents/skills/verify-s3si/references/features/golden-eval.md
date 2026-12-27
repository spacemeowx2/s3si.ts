# Golden evaluation and truth contracts

Offline visual-model evaluation: truth schemas, event-level evaluation,
golden-clip A/B gate, LOMO reports and model manifest contracts.

## Sub-features

- truth-schema: `video-analyzer/eval/truth_schema.ts` separates `splatnet_truth`
  (independent pure kills/assists/deaths) from `scoreboard_truth` (only combined
  `k_plus_a` and deaths; pure K/A rejected by type and parser); recall helpers
  accept only valid truth shapes.
- event-eval: `video-analyzer/eval/events.py` matches predicted JSONL events to
  truth with role-specific tolerance (default kill 3.0 s / death 1.0 s, victim
  aware), emits precision/recall/F1 per role, count errors/exact_count,
  per-match table, optional JSON report; supports one pair or `--pred-dir` +
  `--truth-dir` LOMO.
- eval-report-contract: `video-analyzer/eval/eval_report.ts` (`auditEvalReport`
  / `assertEvalReportAdmissible`) requires a passing report to include
  `metrics.precision`/`recall` in `[0,1]`, confidence jitter stats or ≥2 raw
  samples, and non-empty hits + missed-enemy-death-window image galleries with
  existing image files.
- golden-clips: The committed example manifest is for development. The release
  suite binds the external media and labels to 12 complete games, a separate
  mid-match clip and four validation games. The mid-match clip has no observable
  full-game count. Preserve its baseline segment counts. Performance uses
  complete elapsed time divided by all decoded frames.
- golden-quality-gate: `video-analyzer/eval/golden_quality.ts` reports
  `match_detected_rate` (exactly one battle session) separately from
  `exact_kad_rate` (all labelled K/A/D fields exact; the partial clip is not in
  this denominator). `golden_known_failures.json` is the numbered (`KF-001`,
  …) + reason allowlist; any unregistered failure or rate below the absolute
  floor (`--min-exact-kad-rate`, default 0.90; `--min-match-detected-rate`,
  default 1.00) makes the verdict fail even when relative parity is
  `delta == 0`.
- lomo-eval: `eval_lomo.ts` / `docs/lomo-eval.md` document leave-one-match-out
  wiring checks and held-out count-level results (m0536/m0810/m0643, including
  the known failing m0643 case); `video-analyzer/eval/README.md` records truth
  provenance, caveats and the in-sample m1129 wiring check.
- model-manifest: schema at `video-analyzer/schemas/model_manifest.schema.json`
  shared by TypeScript loader and Python helper; canonical task `assist-marker`;
  loader verifies SHA-256/geometry/audit flags before inference;
  `model_manifest_schema.test.ts` enforces TS↔schema parity.
- golden-guard: `video-analyzer/detect/golden_guard.py` +
  `golden_eval_blocklist.json` prevent golden-clip leakage into training;
  `verify/guardrails.ts` `DETECT-GOLDEN-GUARD` ensures train scripts call the
  guard and forbids `allow_eval_only=True` bypasses.

## How to get to it (user POV)

Developers/agents run evaluation commands; players see the accuracy results in
the live overlay and feedback loop. Golden-clip gate is a maintainer A/B check,
not an end-user screen.

## Driving it with verify-s3si

```bash
# pure contracts (no media/models needed)
deno task verify:self
deno test video-analyzer/eval/

# Both release runs on S8845Box, from the head checkout
deno task golden --release --main-dir "$BASE" --out "$OUT/low"
deno task golden --release --main-dir "$BASE" --out "$OUT/desktop" --fps 10 --team --validation-manifest "$S3SI_GOLDEN_MEDIA_ROOT/val_2026-12-15.json"
```

- Golden media may be present at `/Volumes/SSD/s3si-golden-media` (or via
  `S3SI_GOLDEN_MEDIA_ROOT`) on a workstation; a full 13-clip A/B is heavy and
  should be reserved for the designated golden-eval host. For a quick local
  check, rely on manifest/truth resolution unit tests (`golden_gate.test.ts`)
  and the state-machine/trace gates; or run a single clip slice with
  `run_file.ts` if models are present.
- Event evaluation requires Python + predictions/truth; if predictions aren't
  available, cover `eval_report`/`truth_schema` tests and state the Python eval
  path as not run.
- When a report claims pass, validate it through `auditEvalReport` /
  `assertEvalReportAdmissible` (tests cover incomplete reports being rejected).
- Guardrail proof: `deno task verify:static` runs `DETECT-GOLDEN-GUARD`; unit
  tests in `verify/verify.test.ts` show unguarded script and bypass failures.

## Gotchas

- Frame accuracy is not the product metric; event-level matching with tolerance
  is. Tolerance is an evaluation parameter, not a recognition threshold — never
  tune the pipeline on the same matches used for the gate.
- `scoreboard_truth` cannot masquerade as pure kills/assists; do not "fix" a
  type error by casting/renaming fields.
- m1129 is in-sample (HMM/context trained on it); it proves wiring, not
  generalization. m0643 is a known LOMO failure registered as `KF-001`; don't
  quote partial results as a full pass and don't add unnumbered allowlist
  entries. A `delta == 0` validation match still fails the absolute gate unless
  fixed or explicitly registered.
- `match_detected_rate` and `exact_kad_rate` are different claims; never report
  one "accuracy" number that mixes session detection with exact K/A/D. The
  mid-match partial clip is a relative-segment check, not an exact match.
- Golden media is deliberately absent from git. On a machine without media,
  `missing_local_media`/`missing_truth` is expected; `--strict` exits non-zero
  for incomplete coverage — that is not a product failure, declare it.
- Golden-clip leakage guard is a hard gate: new training/eval scripts must use
  `assert_not_golden`; never add `allow_eval_only=True` in train paths.
- Model manifest schema is a two-language contract; update TS constants, Python
  helper, schema and `model_manifest_schema.test.ts` together.
