import { assertEquals } from "../dev_deps.ts";
import {
  type ChecksEvidence,
  classifyRisk,
  evaluatePerformance,
  isCoreRiskFile,
  isPerfSensitiveFile,
  isUiFile,
  type PerformanceEvidence,
} from "./risk.ts";
import type { FeatureMap } from "./types.ts";

function assert(cond: boolean, msg?: string): void {
  if (!cond) throw new Error(msg ?? "Assertion failed");
}

const FEATURE_MAP: FeatureMap = {
  version: 1,
  repo: "example/s3si.ts",
  features: [
    {
      id: "cli.uploader",
      title: "Uploader",
      userFacingName: "Uploader",
      area: "cli",
      ownerPaths: ["src/", "s3si.ts"],
      description: "",
      invariants: [],
      verifiers: [],
    },
    {
      id: "gui.profiles",
      title: "Profiles",
      userFacingName: "Profiles",
      area: "gui",
      ownerPaths: ["gui/", "gui/src/"],
      description: "",
      invariants: [],
      uiSelectors: { main: "main.main" },
      verifiers: [],
    },
    {
      id: "analyzer.live-server",
      title: "Live",
      userFacingName: "Live",
      area: "analyzer",
      ownerPaths: ["video-analyzer/live_next/"],
      description: "",
      invariants: [],
      uiSelectors: { hud: "#hud" },
      verifiers: [],
    },
  ],
};

function greenChecks(): ChecksEvidence {
  return {
    static: "pass",
    lint: "pass",
    unit: "pass",
    invariants: "pass",
    e2e: "pass",
  };
}

function flatPerf(): PerformanceEvidence {
  return {
    measured: true,
    verdict: "pass",
    baseline: { durationMs: 1000, memoryMb: 100, binaryBytes: 10_000 },
    current: { durationMs: 1010, memoryMb: 102, binaryBytes: 10_050 },
  };
}

function baseInput(files: string[]) {
  return {
    changedFiles: files,
    featureMap: FEATURE_MAP,
    checks: greenChecks(),
    performance: flatPerf(),
    uiGate: "skipped" as const,
  };
}

Deno.test("Tier 1: backend-only PR with all four gates green is auto-merge eligible", () => {
  const risk = classifyRisk(baseInput(["src/RankTracker.ts"]));
  assertEquals(risk.tier, 1);
  assertEquals(risk.autoMergeEligible, true);
  assertEquals(risk.reasons, []);
  assert(risk.affectedFeatures.includes("cli.uploader"));
});

Deno.test("Tier 2: one CSS line is always a UI change and never auto-merges", () => {
  for (
    const file of [
      "gui/src/style.css",
      "gui/src/App.tsx",
      "gui/live.go",
      "video-analyzer/live_next/overlay.html",
      "video-analyzer/live_next/companion.html",
      "docs/landing.html",
    ]
  ) {
    const risk = classifyRisk(baseInput([file]));
    assertEquals(risk.tier, 2, file);
    assertEquals(risk.autoMergeEligible, false, file);
    assertEquals(risk.touchesUi, true, file);
  }
});

Deno.test("Tier 2: FeatureMap metadata edit is Tier 2 but not a UI change", () => {
  const risk = classifyRisk(baseInput(["verify/feature-map.json"]));
  assertEquals(risk.tier, 2);
  assertEquals(risk.autoMergeEligible, false);
  assertEquals(risk.touchesUi, false);
});

Deno.test("Tier 2: UI change stays blocked even when every check and perf gate is green", () => {
  const risk = classifyRisk(baseInput(["gui/src/style.css"]));
  assertEquals(risk.checks.e2e, "pass");
  assertEquals(risk.performance.verdict, "pass");
  assertEquals(risk.tier, 2);
  assertEquals(risk.autoMergeEligible, false);
  assert(risk.reasons[0].startsWith("UI change:"));
});

Deno.test("Tier 2: performance regression blocks auto-merge", () => {
  const perf: PerformanceEvidence = {
    measured: true,
    baseline: { durationMs: 1000, memoryMb: 100, binaryBytes: 10_000 },
    current: { durationMs: 1200, memoryMb: 100, binaryBytes: 10_000 },
  };
  const risk = classifyRisk({
    ...baseInput(["src/RankTracker.ts"]),
    performance: perf,
  });
  assertEquals(risk.performance.verdict, "fail");
  assertEquals(risk.tier, 2);
  assertEquals(risk.autoMergeEligible, false);
  assert(risk.reasons.some((r) => r.includes("Performance regression")));
});

Deno.test("Tier 2: missing E2E, failing lint, or a known issue blocks auto-merge", () => {
  const missingE2e = classifyRisk({
    ...baseInput(["src/RankTracker.ts"]),
    checks: { ...greenChecks(), e2e: "missing" },
  });
  assertEquals(missingE2e.tier, 2);
  assertEquals(missingE2e.autoMergeEligible, false);

  const lintWarn = classifyRisk({
    ...baseInput(["src/RankTracker.ts"]),
    checks: { ...greenChecks(), lint: "warn" },
  });
  assertEquals(lintWarn.tier, 2);
  assertEquals(lintWarn.autoMergeEligible, false);

  const known = classifyRisk({
    ...baseInput(["src/RankTracker.ts"]),
    knownIssues: ["Flaky cancellation under Windows"],
  });
  assertEquals(known.tier, 2);
  assertEquals(known.autoMergeEligible, false);
});

Deno.test("Tier 2: missing perf evidence for perf-sensitive code is not auto-mergeable", () => {
  const risk = classifyRisk({
    ...baseInput(["video-analyzer/live_next/temporal.ts"]),
    performance: { measured: false, verdict: "unknown" },
  });
  assertEquals(risk.tier, 2);
  assertEquals(risk.autoMergeEligible, false);
  assert(
    risk.perfSensitiveFiles.includes("video-analyzer/live_next/temporal.ts"),
  );
});

Deno.test("Tier 2: visual regression failure is surfaced in the reasons", () => {
  const risk = classifyRisk({
    ...baseInput(["gui/src/style.css"]),
    uiGate: "fail",
  });
  assertEquals(risk.tier, 2);
  assert(risk.reasons.some((r) => r.includes("visual regression")));
});

Deno.test("UI classification is exact for UI, backend, and FeatureMap UI layers", () => {
  assert(isUiFile("gui/src/App.tsx", FEATURE_MAP));
  assert(isUiFile("gui/src/style.css", FEATURE_MAP));
  assert(isUiFile("gui/live.go", FEATURE_MAP));
  assert(isUiFile("video-analyzer/live_next/overlay.html", FEATURE_MAP));
  assert(isUiFile("video-analyzer/live_next/companion.html", FEATURE_MAP));
  assert(isUiFile("video-analyzer/live_next/overlay-layout.ts", FEATURE_MAP));
  assert(!isUiFile("verify/feature-map.json", FEATURE_MAP));
  assert(!isUiFile("video-analyzer/live_next/companion.test.ts", FEATURE_MAP));
  assert(
    !isUiFile("video-analyzer/live_next/overlay-layout.test.ts", FEATURE_MAP),
  );
  assert(!isUiFile("video-analyzer/live_next/temporal.ts", FEATURE_MAP));
  assert(!isUiFile("src/RankTracker.ts", FEATURE_MAP));
  assert(!isUiFile("gui/README.md", FEATURE_MAP));
});

Deno.test("Tier 2: core algorithm and governance red lines never auto-merge", () => {
  for (
    const file of [
      ".github/workflows/ci.yaml",
      ".t3/workflows/pr-triage-batch-review.mjs",
      "verify/guardrails.ts",
      "scripts/pr-evidence-gate.ts",
      "AGENTS.md",
      "deno.json",
      "video-analyzer/live_next/pipeline.ts",
      "video-analyzer/live_next/server.ts",
      "gui/core.go",
    ]
  ) {
    assert(isCoreRiskFile(file), `${file} should be core risk`);
    const risk = classifyRisk(baseInput([file]));
    assertEquals(risk.tier, 2, file);
    assertEquals(risk.autoMergeEligible, false, file);
  }
});

Deno.test("Tier 1: test-only edits under governance directories are unit tests", () => {
  const risk = classifyRisk(baseInput(["verify/risk.test.ts"]));
  assertEquals(risk.coreRiskFiles, []);
  assertEquals(risk.tier, 1);
  assertEquals(risk.autoMergeEligible, true);
});

Deno.test("Tier 1: non-governance infrastructure scripts stay auto-mergeable", () => {
  const risk = classifyRisk(baseInput(["scripts/delete.ts"]));
  assertEquals(risk.coreRiskFiles, []);
  assertEquals(risk.tier, 1);
  assertEquals(risk.autoMergeEligible, true);
});

Deno.test("perf-sensitive classification excludes docs, tests, and UI files", () => {
  assert(isPerfSensitiveFile("src/RankTracker.ts", FEATURE_MAP));
  assert(
    isPerfSensitiveFile("video-analyzer/live_next/temporal.ts", FEATURE_MAP),
  );
  assert(!isPerfSensitiveFile("src/RankTracker.test.ts", FEATURE_MAP));
  assert(
    !isPerfSensitiveFile("video-analyzer/live_next/overlay.html", FEATURE_MAP),
  );
  assert(!isPerfSensitiveFile("README.md", FEATURE_MAP));
});

Deno.test("evaluatePerformance honors per-metric thresholds", () => {
  const perf = evaluatePerformance({
    measured: true,
    baseline: { durationMs: 100, memoryMb: 100, binaryBytes: 100 },
    current: { durationMs: 104, memoryMb: 109, binaryBytes: 103 },
    thresholds: { durationPct: 5, memoryPct: 10, binaryPct: 2 },
  });
  assertEquals(perf.verdict, "fail");
  assertEquals(perf.regressions.length, 1);
  assert(perf.regressions[0].includes("binary size"));
});

Deno.test("proof: an external boundary is locked without structured evidence", () => {
  const risk = classifyRisk(
    baseInput([
      "video-analyzer/live_next/temporal.ts",
      "video-analyzer/detect/models/assist-yolo.onnx",
    ]),
  );
  assertEquals(risk.proof.boundary, "requires-external-evidence");
  assertEquals(risk.proof.required, ["ab-eval"]);
  assertEquals(risk.proof.satisfied, []);
  assertEquals(risk.proof.missing, ["ab-eval"]);
  assertEquals(risk.proof.unlocked, false);
  assertEquals(risk.proof.unlockedBy, null);
  assertEquals(risk.tier, 2);
  assertEquals(risk.autoMergeEligible, false);
  assert(
    risk.reasons.some((reason) =>
      reason.startsWith("Requires external evidence")
    ),
    risk.reasons.join("; "),
  );
});

Deno.test("proof: mounted ab-eval on the head restores Tier 1 for the pipeline", () => {
  const files = ["video-analyzer/live_next/temporal.ts"];
  const risk = classifyRisk({
    ...baseInput(files),
    proof: { satisfied: ["ab-eval"] },
  });
  assertEquals(risk.proof.unlocked, true);
  assertEquals(risk.proof.unlockedBy, "evidence");
  assertEquals(risk.tier, 1);
  assertEquals(risk.autoMergeEligible, true);
  assertEquals(risk.reasons, []);
});

Deno.test("proof: release artifacts need release-audit, not ab-eval", () => {
  const risk = classifyRisk({
    ...baseInput(["src/constant.ts", "gui/CHANGELOG.md", "nix/s3si-gui.nix"]),
    proof: { satisfied: ["ab-eval"] },
  });
  assertEquals(risk.proof.required, ["release-audit"]);
  assertEquals(risk.proof.satisfied, []);
  assertEquals(risk.autoMergeEligible, false);
  assert(
    risk.reasons.some((reason) => reason.includes("release-audit")),
    risk.reasons.join("; "),
  );
});

Deno.test("proof: human approval allows a manual merge, never automation", () => {
  const risk = classifyRisk({
    ...baseInput(["video-analyzer/live_next/temporal.ts"]),
    headSha: "0123456789abcdef0123456789abcdef01234567",
    proof: { humanApproved: true },
  });
  assertEquals(risk.proof.unlockedBy, "human-approval");
  assertEquals(risk.proof.unlocked, false);
  assertEquals(risk.tier, 2);
  assertEquals(risk.autoMergeEligible, false);
  assert(
    risk.reasons.some((reason) => reason.includes("merged manually")),
    risk.reasons.join("; "),
  );
});

Deno.test("proof: internal logic needs no evidence and stays auto-mergeable", () => {
  const risk = classifyRisk(baseInput(["src/RankTracker.ts"]));
  assertEquals(risk.proof.boundary, "proven-internal");
  assertEquals(risk.proof.required, []);
  assertEquals(risk.proof.unlocked, true);
  assertEquals(risk.proof.unlockedBy, null);
  assertEquals(risk.autoMergeEligible, true);
});
