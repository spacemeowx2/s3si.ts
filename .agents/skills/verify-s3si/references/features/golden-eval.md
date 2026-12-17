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
- golden-clips: `video-analyzer/eval/golden_clips.json` holds 13 clips across
  zh-Hans/zh-Hant/ja/en and four ranked modes; `golden_gate.ts` resolves media
  from env/local persistent dir/LAN mirror and truth from manifest/persistent
  dirs; missing media -> `missing_local_media`, missing truth -> `missing_truth`
  (neither is a pass); `--main-dir` runs main vs current, per-clip K/A/D exact
  matches, four-mode coverage and median ms/frame redline (`--max-ms-per-frame`,
  `--max-regression`).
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

# golden gate on committed manifest/truth resolution
deno task golden --no-main --strict

# full A/B against a main worktree (HEAVY: dedicated golden-eval host only)
git worktree add .accept/golden-main main
deno task golden --main-dir .accept/golden-main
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
  generalization. m0643 is a known LOMO failure; don't quote partial results as
  a full pass.
- Golden media is deliberately absent from git. On a machine without media,
  `missing_local_media`/`missing_truth` is expected; `--strict` exits non-zero
  for incomplete coverage — that is not a product failure, declare it.
- Golden-clip leakage guard is a hard gate: new training/eval scripts must use
  `assert_not_golden`; never add `allow_eval_only=True` in train paths.
- Model manifest schema is a two-language contract; update TS constants, Python
  helper, schema and `model_manifest_schema.test.ts` together.
