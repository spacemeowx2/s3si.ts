import { strictGolden } from "./test-fixtures.ts";
import { assert, assertEquals } from "../../dev_deps.ts";
import { renderEvidenceComment } from "./evidence.ts";
import {
  describeProofGate,
  evaluateProofGate,
  type ProofGate,
} from "./gate.ts";
import type { EvidenceBlock } from "./types.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const OLD_HEAD = "ffffffffffffffffffffffffffffffffffffffff";
const MODEL = "b".repeat(64);

function block(overrides: Partial<EvidenceBlock> = {}): EvidenceBlock {
  return {
    kind: "ab-eval",
    head_sha: HEAD,
    machine: "SpaceI5-950",
    verdict: "pass",
    model_sha256: MODEL,
    metrics: { macro_f1: 0.931 },
    ...overrides,
  };
}

function gate(
  files: string[],
  options: {
    blocks?: EvidenceBlock[];
    humanApproved?: boolean;
    headSha?: string;
  } = {},
): ProofGate {
  return evaluateProofGate({
    headSha: options.headSha ?? HEAD,
    files,
    comments: (options.blocks ?? []).map((entry) => ({
      id: 1,
      body: renderEvidenceComment(entry),
    })),
    humanApproved: options.humanApproved,
  });
}

Deno.test("gate: internal diff needs no proof and stays open", () => {
  const result = gate(["src/RankTracker.ts", "verify/risk.test.ts"]);
  assertEquals(result.state, "not-required");
  assertEquals(result.required, []);
  assertEquals(result.unlocked, true);
  assertEquals(result.unlockedBy, null);
  assertEquals(result.reasons, []);
  assertEquals(
    describeProofGate(result),
    "proven-internal — no external evidence required",
  );
});

Deno.test("gate: model pipeline without evidence is locked by default", () => {
  const result = gate(["video-analyzer/live_next/temporal.ts"]);
  assertEquals(result.boundary, "requires-external-evidence");
  assertEquals(result.required, ["ab-eval"]);
  assertEquals(result.state, "missing");
  assertEquals(result.unlocked, false);
  assertEquals(result.unlockedBy, null);
  assert(result.reasons.some((reason) => reason.includes("ab-eval")));
  assertEquals(
    describeProofGate(result),
    "blocked — missing ab-eval evidence",
  );
});

Deno.test("gate: a pass block on the current head unlocks automation", () => {
  const result = gate(["video-analyzer/live_next/temporal.ts"], {
    blocks: [block()],
  });
  assertEquals(result.state, "satisfied");
  assertEquals(result.unlocked, true);
  assertEquals(result.unlockedBy, "evidence");
  assertEquals(result.satisfied, ["ab-eval"]);
  assertEquals(result.missing, []);
  assert(describeProofGate(result).startsWith("proof mounted"));
});

Deno.test("gate: stale head evidence keeps the gate locked", () => {
  const result = gate(["video-analyzer/live_next/temporal.ts"], {
    blocks: [block({ head_sha: OLD_HEAD })],
  });
  assertEquals(result.state, "stale");
  assertEquals(result.unlocked, false);
  assert(result.reasons.some((reason) => reason.includes("ab-eval")));
});

Deno.test("gate: fail verdict locks the gate even with a human approval", () => {
  const result = gate(["video-analyzer/live_next/temporal.ts"], {
    blocks: [block({ verdict: "fail" })],
    humanApproved: true,
  });
  assertEquals(result.state, "failed");
  assertEquals(result.unlocked, false);
  assertEquals(result.unlockedBy, null);
  assertEquals(result.humanApproved, true);
  assert(result.reasons.some((reason) => reason.includes("failing")));
});

Deno.test("gate: approval without evidence allows a manual merge only", () => {
  const result = gate(["video-analyzer/live_next/temporal.ts"], {
    humanApproved: true,
  });
  assertEquals(result.state, "approved-manual");
  assertEquals(result.unlocked, false);
  assertEquals(result.unlockedBy, "human-approval");
  assert(result.reasons[0].includes("merged manually"));
  assert(describeProofGate(result).includes("merge manually"));
});

Deno.test("gate: every required kind must pass for multiple boundaries", () => {
  const files = [
    "video-analyzer/live_next/temporal.ts",
    "src/constant.ts",
    "gui/src/style.css",
    "src/splatnet3.ts",
  ];
  const partial = gate(files, {
    blocks: [
      block({ metrics: strictGolden }),
      block({ kind: "ui-review", model_sha256: undefined }),
    ],
  });
  assertEquals(partial.required, [
    "ab-eval",
    "release-audit",
    "ui-review",
    "contract-audit",
  ]);
  assertEquals(partial.satisfied, ["ab-eval", "ui-review"]);
  assertEquals(partial.missing, ["release-audit", "contract-audit"]);
  assertEquals(partial.unlocked, false);

  const complete = gate(files, {
    blocks: [
      block({ metrics: strictGolden }),
      block({ kind: "ui-review", model_sha256: undefined }),
      block({ kind: "release-audit" }),
      block({ kind: "contract-audit", model_sha256: undefined }),
    ],
  });
  assertEquals(complete.state, "satisfied");
  assertEquals(complete.missing, []);
  assertEquals(complete.unlocked, true);
});

Deno.test("gate: identical A/B output cannot certify a release against truth", () => {
  const pipeline = "video-analyzer/live_next/pipeline.ts";
  const files = [pipeline, "gui/CHANGELOG.md"];
  const audit = block({ kind: "release-audit" });
  const parity = block({
    metrics: {
      clips: 17,
      golden: 13,
      val: 4,
      kda_equal_clips: 17,
      regression_clips: 0,
      truth_exact_clips: 11,
    },
  });
  assertEquals(gate([pipeline], { blocks: [parity] }).unlocked, true);
  const release = gate(files, { blocks: [parity, audit], humanApproved: true });
  assertEquals(release.unlocked, false);
  assertEquals(release.state, "failed");
  assertEquals(
    describeProofGate(release),
    "blocked — ab-eval evidence reports fail",
  );
  assert(release.reasons.some((r) => r.includes("golden_gate")));
  const contradictory = block({
    metrics: { clips: 13, truth_exact_clips: 7, release_gate: "fail" },
  });
  assertEquals(gate([pipeline], { blocks: [contradictory] }).state, "failed");
  const checked = block({ metrics: strictGolden });
  assertEquals(gate(files, { blocks: [checked, audit] }).unlocked, true);
  const incorrectMetrics: EvidenceBlock["metrics"][] = [
    { golden_gate_pass: 7, golden_gate_fail: 6 },
    { golden_suite_sha256: "0".repeat(64) },
    { golden_partial_pass: 0 },
    { desktop_full_exact: 11 },
    { desktop_partial_pass: 0 },
    { validation_checked: 3 },
    { validation_regression_clips: 1 },
    { golden_gate_clips: 7, golden_gate_pass: 7 },
    { golden_gate_pass: "13/13" },
    { golden_gate_verdict: "incomplete" },
    { golden_gate_status: "fail" },
    { release_gate: "fail" },
    { golden_gate_strict: 0 },
    { golden_quality_pass: 0 },
    { golden_quality_failures: 1 },
    { desktop_quality_pass: 0 },
    { desktop_quality_failures: 1 },
    { golden_gate_coverage_complete: 0 },
    { golden_gate_run_error: 1 },
    { golden_gate_exit_code: 1 },
    { golden_gate_perf_pass: 0 },
    { desktop_gate_perf_pass: 0 },
    { desktop_gate_fail: 1 },
    { desktop_gate_run_error: 1 },
    { desktop_gate_pass: 11 },
    { desktop_gate_verdict: "fail" },
    { desktop_gate_exit_code: 1 },
    { desktop_gate_coverage_complete: 0 },
    { desktop_gate_fps: 5 },
    { desktop_gate_team: 0 },
    { desktop_gate_strict: 0 },
    { golden_gate_team: 1 },
    { golden_gate_fps: 10 },
  ];
  for (const bad of incorrectMetrics) {
    const inconsistent = block({
      machine: "second",
      metrics: { ...strictGolden, ...bad },
    });
    const result = gate(files, { blocks: [checked, inconsistent, audit] });
    assertEquals(result.state, "failed", JSON.stringify(bad));
    assertEquals(result.evidence[0].machines, ["second"]);
    assertEquals(result.unlocked, false);
    inconsistent.head_sha = OLD_HEAD;
    assertEquals(
      gate(files, { blocks: [checked, inconsistent, audit] }).unlocked,
      true,
    );
  }
});

Deno.test("gate: marker JSON round-trips through the comment path", () => {
  const result = gate(["video-analyzer/live_next/temporal.ts"], {
    blocks: [block({ machine: "SpaceTB", metrics: { discs: 13, fps: 58.7 } })],
  });
  assertEquals(result.evidence[0].machines, ["SpaceTB"]);
  assertEquals(result.boundaryReport.byKind["ab-eval"], [
    "video-analyzer/live_next/temporal.ts",
  ]);
  assertEquals(result.issues, []);
});

Deno.test("gate: malformed marker blocks are reported, not trusted", () => {
  const result = evaluateProofGate({
    headSha: HEAD,
    files: ["video-analyzer/live_next/temporal.ts"],
    comments: [
      {
        id: 5,
        body:
          '<!-- s3si-evidence:v1 {"kind":"ab-eval","head_sha":"0123456"} -->',
      },
    ],
  });
  assertEquals(result.unlocked, false);
  assertEquals(result.state, "missing");
  assertEquals(result.issues.length, 1);
});
