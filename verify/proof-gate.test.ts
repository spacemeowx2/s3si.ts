import { assertEquals } from "../dev_deps.ts";
import { buildPrEvidence } from "./pr-evidence.ts";
import { checkProofGate } from "../scripts/pr-evidence-gate.ts";
import type { ProofGate } from "./proof/gate.ts";
import type { ChecksEvidence, PerformanceEvidence } from "./risk.ts";
import type { FeatureMap } from "./types.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const OLD_HEAD = "ffffffffffffffffffffffffffffffffffffffff";

const FEATURE_MAP: FeatureMap = {
  version: 1,
  repo: "example/s3si.ts",
  features: [],
};

const GREEN: ChecksEvidence = {
  static: "pass",
  lint: "pass",
  unit: "pass",
  invariants: "pass",
  e2e: "pass",
};

const FLAT_PERF: PerformanceEvidence = {
  measured: true,
  verdict: "pass",
  baseline: { durationMs: 1000 },
  current: { durationMs: 1005 },
};

function evidence(files: string[], satisfied?: string[]) {
  return buildPrEvidence({
    context: { prNumber: 900, headSha: HEAD },
    changedFiles: files.map((path) => ({ path })),
    featureMap: FEATURE_MAP,
    checks: GREEN,
    performance: FLAT_PERF,
    proof: satisfied ? { satisfied } : undefined,
  });
}

function gate(overrides: Partial<ProofGate> = {}): ProofGate {
  return {
    headSha: HEAD,
    boundary: "requires-external-evidence",
    required: ["ab-eval"],
    evidence: [],
    satisfied: ["ab-eval"],
    missing: [],
    unlocked: true,
    unlockedBy: "evidence",
    humanApproved: false,
    reasons: [],
    state: "satisfied",
    boundaryReport: {
      boundary: "requires-external-evidence",
      required: ["ab-eval"],
      files: [],
      externalFiles: [],
      byKind: {},
      rules: {},
    },
    issues: [],
    ...overrides,
  };
}

Deno.test("gate CLI: internal PRs pass without a proof artifact", () => {
  const result = checkProofGate(evidence(["src/RankTracker.ts"]), null);
  assertEquals(result.ok, true);
});

Deno.test("gate CLI: external PRs fail without a proof artifact", () => {
  const result = checkProofGate(
    evidence(["video-analyzer/live_next/temporal.ts"]),
    null,
  );
  assertEquals(result.ok, false);
  assertEquals(result.reason.includes("ab-eval"), true);
});

Deno.test("gate CLI: satisfied proof on the same head passes", () => {
  const result = checkProofGate(
    evidence(["video-analyzer/live_next/temporal.ts"], ["ab-eval"]),
    gate(),
  );
  assertEquals(result.ok, true);
});

Deno.test("gate CLI: a proof gate for another head is rejected", () => {
  const result = checkProofGate(
    evidence(["video-analyzer/live_next/temporal.ts"], ["ab-eval"]),
    gate({ headSha: OLD_HEAD }),
  );
  assertEquals(result.ok, false);
  assertEquals(result.reason.includes("the PR head is"), true);
});

Deno.test("gate CLI: approved-manual never unlocks automation", () => {
  const result = checkProofGate(
    evidence(["video-analyzer/live_next/temporal.ts"]),
    gate({
      state: "approved-manual",
      unlocked: false,
      unlockedBy: "human-approval",
      humanApproved: true,
      satisfied: [],
      missing: ["ab-eval"],
    }),
  );
  assertEquals(result.ok, false);
  assertEquals(result.reason.includes("manually"), true);
});

Deno.test("gate CLI: a stale artifact cannot unlock a newer head", () => {
  // The bundle was built for HEAD but the artifact claims a pass from an older
  // head; the sha guard rejects it before the state is even considered.
  const result = checkProofGate(
    evidence(["video-analyzer/live_next/temporal.ts"]),
    gate({ headSha: OLD_HEAD, state: "satisfied" }),
  );
  assertEquals(result.ok, false);
});
