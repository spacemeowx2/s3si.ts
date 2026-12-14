import { assertEquals } from "../dev_deps.ts";
import {
  isCoreRiskFile as riskIsCoreRiskFile,
  isUiFile as riskIsUiFile,
} from "./risk.ts";
import { buildPrEvidence } from "./pr-evidence.ts";
import { renderEvidenceComment } from "./pr-comment.ts";
import type { ChecksEvidence, PerformanceEvidence } from "./risk.ts";
import type { FeatureMap } from "./types.ts";
import {
  isCoreRiskFile,
  isUiFile,
  latestChecks,
  parseEvidence,
  parseProofMarker,
  proofRequirements,
  proofUnlocked,
  tier1Eligible,
  tier2Reason,
} from "../.t3/workflows/lib/pr-triage-lib.mjs";
import { classifyBoundary, classifyFile } from "./proof/boundary.ts";

function assert(cond: boolean, msg?: string): asserts cond {
  if (!cond) throw new Error(msg ?? "Assertion failed");
}

interface ParsedEvidence {
  tier: number | null;
  ui: boolean | null;
  autoMerge: boolean | null;
  head: string;
  r2: string | null;
  gates: Record<string, string>;
  gatesGreen: boolean;
  why: string[];
  stale: boolean;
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
      ownerPaths: ["gui/"],
      description: "",
      invariants: [],
      uiSelectors: { main: "main.main" },
      verifiers: [],
    },
  ],
};

const GREEN_CHECKS: ChecksEvidence = {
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

const HEAD = "0123456789abcdef0123456789abcdef01234567";

function evidenceFor(files: string[], performance?: PerformanceEvidence) {
  return buildPrEvidence({
    context: { prNumber: 900, title: "triage fixture", headSha: HEAD },
    changedFiles: files.map((path) => ({ path })),
    featureMap: FEATURE_MAP,
    checks: GREEN_CHECKS,
    performance: performance ?? FLAT_PERF,
  });
}

function pr(headSha = HEAD, overrides: Record<string, unknown> = {}) {
  return {
    headRefOid: headSha,
    mergeable: "MERGEABLE",
    isDraft: false,
    reviewDecision: "APPROVED",
    labels: [],
    checks: { green: true },
    ...overrides,
  };
}

function parsed(
  files: string[],
  performance?: PerformanceEvidence,
): ParsedEvidence | null {
  return parseEvidence(
    renderEvidenceComment(evidenceFor(files, performance)),
    HEAD,
  ) as ParsedEvidence | null;
}

Deno.test("zero-UI Tier 1 comment parses back to an auto-mergeable verdict", () => {
  const evidence = parsed(["src/RankTracker.ts"]);
  assert(evidence !== null);
  assertEquals(evidence.tier, 1);
  assertEquals(evidence.ui, false);
  assertEquals(evidence.autoMerge, true);
  assertEquals(evidence.stale, false);
  assertEquals(evidence.gatesGreen, true);
  assertEquals(evidence.why, []);
  assertEquals(
    tier1Eligible(pr(), ["src/RankTracker.ts"], evidence),
    true,
  );
});

Deno.test("non-perf Tier 1 PR renders n/a gates instead of a false blocker", () => {
  const evidence = parsed(["docs/guide.md"], {
    measured: false,
    verdict: "not-applicable",
  });
  assert(evidence !== null);
  assertEquals(evidence.tier, 1);
  assertEquals(evidence.gates.performance, "n/a");
  assertEquals(evidence.gates.visual, "n/a");
  assertEquals(evidence.gatesGreen, true);
  assertEquals(tier1Eligible(pr(), ["docs/guide.md"], evidence), true);
});

Deno.test("one-line UI change stays Tier 2 and never auto-merges", () => {
  const files = ["gui/src/style.css"];
  const evidence = parsed(files);
  assert(evidence !== null);
  assertEquals(evidence.tier, 2);
  assertEquals(evidence.ui, true);
  assertEquals(evidence.autoMerge, false);
  assertEquals(tier1Eligible(pr(), files, evidence), false);
  assert(tier2Reason(files, evidence).includes("UI change"));
});

Deno.test("core algorithm and governance files stay Tier 2 even when green", () => {
  for (
    const file of [
      ".github/workflows/ci.yaml",
      ".t3/workflows/pr-triage-batch-review.mjs",
      "verify/guardrails.ts",
      "video-analyzer/live_next/pipeline.ts",
      "AGENTS.md",
    ]
  ) {
    const files = [file];
    const evidence = parsed(files);
    assert(evidence !== null, file);
    assertEquals(evidence.tier, 2, file);
    assertEquals(evidence.gatesGreen, true, file);
    assertEquals(tier1Eligible(pr(), files, evidence), false, file);
    assert(
      tier2Reason(files, evidence).includes("Core architecture/governance"),
      file,
    );
  }
});

Deno.test("tests-only changes are unit tests, not a governance red line", () => {
  const files = ["verify/risk.test.ts"];
  const evidence = parsed(files);
  assert(evidence !== null);
  assertEquals(evidence.tier, 1);
  assertEquals(tier1Eligible(pr(), files, evidence), true);
});

Deno.test("stale evidence, requested changes, hold labels and blocked headings veto Tier 1", () => {
  const files = ["src/RankTracker.ts"];
  const evidence = parsed(files);
  assert(evidence !== null);

  assertEquals(
    tier1Eligible(
      pr("ffffffffffffffffffffffffffffffffffffffff"),
      files,
      evidence,
    ),
    false,
    "stale head must not merge",
  );
  assertEquals(
    tier1Eligible(
      pr(HEAD, { reviewDecision: "CHANGES_REQUESTED" }),
      files,
      evidence,
    ),
    false,
  );
  assertEquals(
    tier1Eligible(pr(HEAD, { labels: ["hold"] }), files, evidence),
    false,
  );
  assertEquals(
    tier1Eligible(pr(HEAD, { checks: { green: false } }), files, evidence),
    false,
  );

  const blocked = {
    ...evidence,
    autoMerge: false,
  };
  assertEquals(tier1Eligible(pr(), files, blocked), false);
});

Deno.test("macOS checks never decide the triage verdict", () => {
  const onlyMacos = latestChecks([
    {
      name: "build (macos-latest, 2.x)",
      status: "IN_PROGRESS",
      conclusion: "",
    },
  ]);
  assertEquals(onlyMacos.total, 0);
  assertEquals(onlyMacos.green, false);

  const linuxGreen = latestChecks([
    {
      name: "build (macos-latest, 2.x)",
      status: "QUEUED",
      conclusion: "",
    },
    {
      name: "build (ubuntu-latest, 2.x)",
      status: "COMPLETED",
      conclusion: "SUCCESS",
    },
    { name: "e2e", status: "COMPLETED", conclusion: "SUCCESS" },
  ]);
  assertEquals(linuxGreen.pending, []);
  assertEquals(linuxGreen.failing, []);
  assertEquals(linuxGreen.green, true);
});

Deno.test("triage UI/core classification mirrors verify/risk.ts", () => {
  for (
    const file of [
      "gui/src/App.tsx",
      "gui/live.go",
      "gui/README.md",
      "video-analyzer/live_next/overlay.html",
      "video-analyzer/live_next/overlay-layout.ts",
      "video-analyzer/live_next/temporal.ts",
      "verify/feature-map.json",
      "verify/risk.test.ts",
      "src/RankTracker.ts",
      "docs/landing.html",
    ]
  ) {
    assertEquals(isUiFile(file), riskIsUiFile(file, FEATURE_MAP), file);
  }
  for (
    const file of [
      ".github/workflows/ci.yaml",
      ".t3/workflows/pr-triage-batch-review.mjs",
      "verify/guardrails.ts",
      "verify/guardrails.test.ts",
      "scripts/pr-evidence-gate.ts",
      "scripts/delete.ts",
      "AGENTS.md",
      "src/RankTracker.ts",
    ]
  ) {
    assertEquals(isCoreRiskFile(file), riskIsCoreRiskFile(file), file);
  }
});

const EXTERNAL_SAMPLES = [
  "video-analyzer/live_next/temporal.ts",
  "video-analyzer/live_next/overlay.html",
  "video-analyzer/detect/models/x.onnx",
  "video-analyzer/schemas/feed.json",
  "nix/s3si-gui.nix",
  "gui/CHANGELOG.md",
  "src/constant.ts",
  "src/splatnet3.ts",
  "src/exporters/statink.ts",
  "share-receiver-worker/src/index.ts",
  "gui/src/style.css",
  "verify/feature-map.json",
  "src/RankTracker.ts",
  "verify/risk.test.ts",
  "docs/guide.md",
  "README.md",
  "video-analyzer/README.md",
  "scripts/delete.ts",
];

Deno.test("triage proof mirror matches the TypeScript boundary classifier", () => {
  for (const file of EXTERNAL_SAMPLES) {
    const expected = classifyFile(file, FEATURE_MAP);
    const actual = proofRequirements([file]);
    assertEquals(actual.boundary, expected.boundary, file);
    assertEquals(actual.required, expected.required, file);
  }

  const combined = EXTERNAL_SAMPLES.filter((file) =>
    classifyFile(file, FEATURE_MAP).boundary === "requires-external-evidence"
  );
  const ts = classifyBoundary(combined, FEATURE_MAP);
  const js = proofRequirements(combined);
  assertEquals(js.boundary, ts.boundary);
  assertEquals(js.required, ts.required);
});

Deno.test("triage: external boundary without a proof marker is never Tier 1", () => {
  const files = ["video-analyzer/live_next/temporal.ts"];
  const evidence = parsed(files);
  assert(evidence !== null);
  assertEquals(evidence.tier, 2);
  assertEquals(tier1Eligible(pr(), files, evidence), false);
  assert(
    tier2Reason(files, evidence).includes("Requires external evidence"),
    tier2Reason(files, evidence),
  );

  // Even a hand-written "Tier 1 / auto-merge eligible" comment cannot bypass
  // the bot's own boundary derivation.
  const forged = {
    ...evidence,
    tier: 1,
    ui: false,
    autoMerge: true,
    gatesGreen: true,
    why: [],
    stale: false,
  };
  assertEquals(tier1Eligible(pr(), files, forged), false);
  assert(
    tier2Reason(files, forged).includes("external boundary needs ab-eval"),
    tier2Reason(files, forged),
  );
});

Deno.test("triage: mounted ab-eval unlocks the bot for the same head", () => {
  const files = ["video-analyzer/live_next/temporal.ts"];
  const evidence = parseEvidence(
    renderEvidenceComment(
      buildPrEvidence({
        context: { prNumber: 901, title: "assist yolo", headSha: HEAD },
        changedFiles: files.map((path) => ({ path })),
        featureMap: FEATURE_MAP,
        checks: GREEN_CHECKS,
        performance: FLAT_PERF,
        proof: { satisfied: ["ab-eval"] },
      }),
    ),
    HEAD,
  ) as ParsedEvidence | null;
  assert(evidence !== null);
  assertEquals(evidence.tier, 1);
  assertEquals(evidence.autoMerge, true);
  assertEquals(proofUnlocked(files, evidence), true);
  assertEquals(tier1Eligible(pr(), files, evidence), true);

  // A head move invalidates the mounted proof.
  assertEquals(
    tier1Eligible(
      pr("ffffffffffffffffffffffffffffffffffffffff"),
      files,
      evidence,
    ),
    false,
  );
});

Deno.test("triage: a proof marker claiming the wrong boundary is rejected", () => {
  const files = ["video-analyzer/live_next/temporal.ts"];
  const body = [
    "<!-- s3si-pr-evidence -->",
    '<!-- s3si-proof:v1 {"head_sha":"' + HEAD +
    '","boundary":"proven-internal","required":[],"satisfied":[],"unlocked":true,"unlocked_by":"evidence","human_approved":false} -->',
    "## PR Evidence — Tier 1 · ✅ auto-merge eligible",
  ].join("\n");
  const evidence = parseEvidence(body, HEAD) as ParsedEvidence | null;
  assert(evidence !== null);
  assertEquals(proofUnlocked(files, evidence), false);
  assertEquals(proofRequirements(files).required, ["ab-eval"]);
});

Deno.test("triage: proof marker parsing is fail-closed", () => {
  const missing = parseProofMarker("no marker here", HEAD);
  assertEquals(missing.marker, false);
  assertEquals(missing.unlocked, false);
  assertEquals(missing.stale, true);

  const broken = parseProofMarker(
    "<!-- s3si-proof:v1 {oops} -->",
    HEAD,
  );
  assertEquals(broken.invalid, true);
  assertEquals(broken.unlocked, false);

  const stale = parseProofMarker(
    '<!-- s3si-proof:v1 {"head_sha":"ffffffff","boundary":"requires-external-evidence","required":["ab-eval"],"satisfied":["ab-eval"],"unlocked":true} -->',
    HEAD,
  );
  assertEquals(stale.unlocked, true);
  assertEquals(stale.stale, true);
});
