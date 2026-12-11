import { assertEquals } from "../dev_deps.ts";
import {
  buildPrEvidence,
  headMismatchIssue,
  mergeChecks,
  preferExecutedChecks,
  refreshChecks,
  summarizeGithubChecks,
} from "./pr-evidence.ts";
import {
  buildHubPr,
  renderReviewHub,
  selfCheckHub,
} from "../scripts/batch-review-hub.ts";
import type { ChecksEvidence, PerformanceEvidence } from "./risk.ts";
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
      ownerPaths: ["src/"],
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

Deno.test("hub renders Tier 1 and Tier 2 cards with screenshot compare markup", () => {
  const tier1Evidence = buildPrEvidence({
    context: {
      prNumber: 201,
      title: "Backend cache fix",
      url: "https://example.test/pull/201",
      headSha: "abc201",
    },
    changedFiles: [{ path: "src/RankTracker.ts", additions: 12, deletions: 2 }],
    featureMap: FEATURE_MAP,
    checks: GREEN_CHECKS,
    performance: FLAT_PERF,
  });
  assert(tier1Evidence.risk.autoMergeEligible);

  const tier2Evidence = buildPrEvidence({
    context: {
      prNumber: 202,
      title: "Tweak overlay spacing",
      url: "https://example.test/pull/202",
      headSha: "abc202",
    },
    changedFiles: [{ path: "gui/src/style.css", additions: 1, deletions: 1 }],
    featureMap: FEATURE_MAP,
    checks: GREEN_CHECKS,
    performance: FLAT_PERF,
    ui: {
      schemaVersion: 1,
      generatedAt: "2026-01-01T00:00:00.000Z",
      status: "pass",
      touchesUi: true,
      changedFiles: ["gui/src/style.css"],
      consoleErrors: [],
      pageErrors: [],
      scenarios: [{
        id: "gui.upload.auth",
        title: "Upload · auth",
        featureId: "gui.profiles",
        status: "pass",
        durationMs: 10,
        details: "Visual diff 0.010% within 0.150%",
        beforePath: "/tmp/before.png",
        afterPath: "/tmp/after.png",
        diffPath: "/tmp/diff.png",
        diffRatio: 0.0001,
        threshold: 0.0015,
      }],
    },
  });
  assertEquals(tier2Evidence.risk.tier, 2);
  assertEquals(tier2Evidence.risk.autoMergeEligible, false);

  const prs = [
    buildHubPr({
      number: 201,
      title: "Backend cache fix",
      url: "https://example.test/pull/201",
      author: "inkling",
      headRefName: "fix/cache",
      baseRefName: "main",
      headSha: "abc201",
      isDraft: false,
      labels: [],
      files: tier1Evidence.changes.files,
      checks: GREEN_CHECKS,
      evidence: tier1Evidence,
    }, FEATURE_MAP),
    buildHubPr({
      number: 202,
      title: "Tweak overlay spacing",
      url: "https://example.test/pull/202",
      author: "squid",
      headRefName: "ui/spacing",
      baseRefName: "main",
      headSha: "abc202",
      isDraft: false,
      labels: ["needs-ui-review"],
      files: tier2Evidence.changes.files,
      checks: GREEN_CHECKS,
      evidence: tier2Evidence,
    }, FEATURE_MAP),
  ];
  assertEquals(prs[0].tier, 1);
  assertEquals(prs[1].tier, 2);

  const model = {
    generatedAt: "2026-01-01T00:00:00.000Z",
    repo: "example/s3si.ts",
    prs,
  };
  const html = renderReviewHub(model);
  assertEquals(selfCheckHub(html, model), []);
  assert(html.includes('data-pr="201"'));
  assert(html.includes('data-pr="202"'));
  assert(html.includes("data-compare"));
  assert(html.includes("Tier 1 · auto-merge eligible"));
  assert(html.includes("Tier 2 · batch human review"));
  assert(html.includes('id="gen-merge"'));
  assert(html.includes("needs-ui-review"));
});

Deno.test("hub marks stale evidence as Tier 2 even when the old bundle was green", () => {
  const evidence = buildPrEvidence({
    context: {
      prNumber: 203,
      title: "Backend fix",
      headSha: "oldsha",
    },
    changedFiles: [{ path: "src/RankTracker.ts" }],
    featureMap: FEATURE_MAP,
    checks: GREEN_CHECKS,
    performance: FLAT_PERF,
  });
  const pr = buildHubPr({
    number: 203,
    title: "Backend fix",
    url: "https://example.test/pull/203",
    author: "inkling",
    headRefName: "fix/old",
    baseRefName: "main",
    headSha: "newsha",
    isDraft: false,
    labels: [],
    files: evidence.changes.files,
    checks: GREEN_CHECKS,
    evidence,
  }, FEATURE_MAP);
  assertEquals(pr.staleEvidence, true);
  assertEquals(pr.tier, 2);
  assertEquals(pr.autoMergeEligible, false);
});

Deno.test("GitHub check summary maps categories and treats missing E2E as missing", () => {
  const checks = summarizeGithubChecks([
    { name: "deno fmt", workflow: "Build", bucket: "pass" },
    { name: "deno lint", workflow: "Build", bucket: "pass" },
    { name: "deno test", workflow: "Build", bucket: "pass" },
    { name: "gui go vet", workflow: "GUI", bucket: "pass" },
    { name: "model invariants", workflow: "Acceptance", bucket: "pass" },
  ]);
  assertEquals(checks.lint, "pass");
  assertEquals(checks.unit, "pass");
  assertEquals(checks.invariants, "pass");
  assertEquals(checks.e2e, "missing");
});

Deno.test("executed checks outrank queued GitHub jobs, but a GitHub fail still wins", () => {
  const executed: ChecksEvidence = {
    static: "pass",
    lint: "pass",
    unit: "pass",
    invariants: "pass",
    e2e: "pending",
  };
  const queued: ChecksEvidence = {
    static: "pending",
    lint: "pending",
    unit: "pending",
    invariants: "pending",
    e2e: "pending",
  };
  const merged = mergeChecks(executed, queued);
  assertEquals(merged.static, "pending");
  const preferred = preferExecutedChecks(executed, merged);
  assertEquals(preferred.static, "pass");
  assertEquals(preferred.lint, "pass");
  assertEquals(preferred.unit, "pass");
  assertEquals(preferred.invariants, "pass");
  // E2E always mirrors the GitHub runtime job, never the local bundle.
  assertEquals(preferred.e2e, "pending");

  const broke = preferExecutedChecks(executed, {
    ...merged,
    static: "fail",
    e2e: "fail",
  });
  assertEquals(broke.static, "fail");
  assertEquals(broke.e2e, "fail");

  const noLocalProof = preferExecutedChecks(
    { ...executed, static: "missing" },
    merged,
  );
  assertEquals(noLocalProof.static, "pending");
});

Deno.test("gate refresh upgrades a stale pending snapshot without laundering failures", () => {
  const pendingSnapshot: ChecksEvidence = {
    static: "pending",
    lint: "pass",
    unit: "pending",
    invariants: "pass",
    e2e: "pass",
  };
  const settled: ChecksEvidence = {
    static: "pass",
    lint: "pass",
    unit: "pass",
    invariants: "pass",
    e2e: "pass",
    items: [{ id: "build (ubuntu-latest, 2.x)", status: "pass" }],
  };
  const refreshed = refreshChecks(pendingSnapshot, settled);
  assertEquals(refreshed.static, "pass");
  assertEquals(refreshed.unit, "pass");

  // A real failure from the captured bundle is never upgraded to green.
  const localFail: ChecksEvidence = { ...pendingSnapshot, static: "fail" };
  assertEquals(refreshChecks(localFail, settled).static, "fail");

  // A fresh pending check is still pending, even if the old bundle passed.
  const freshPending: ChecksEvidence = { ...settled, unit: "pending" };
  assertEquals(refreshChecks(settled, freshPending).unit, "pending");

  // E2E is GitHub-authoritative: it cannot be inherited from the old bundle.
  const noE2e: ChecksEvidence = { ...settled, e2e: "missing" };
  assertEquals(refreshChecks(settled, noE2e).e2e, "missing");
});

Deno.test("stale checkout is flagged instead of publishing evidence for another commit", () => {
  assertEquals(
    headMismatchIssue({
      headSha: "59a0c8dab741fd328bb901f669245c9494a03370",
      checkedOutSha: "59a0c8dab741fd328bb901f669245c9494a03370",
    }),
    null,
  );
  assertEquals(
    headMismatchIssue({
      headSha: "59a0c8dab741fd328bb901f669245c9494a03370",
      checkedOutSha: "59a0c8d",
    }),
    null,
    "short shas must be accepted",
  );
  const issue = headMismatchIssue({
    headSha: "59a0c8dab741fd328bb901f669245c9494a03370",
    checkedOutSha: "b1257c7ea21fd6d4c7712db219654006b817efa1",
  });
  assert(issue !== null && issue.includes("stale"), "mismatch not detected");
  assertEquals(
    headMismatchIssue({ headSha: "abc" }),
    null,
    "missing checkout sha must not warn",
  );
});
Deno.test("GitHub check summary ignores stale duplicate runs and does not treat 'latest' as a test", () => {
  const checks = summarizeGithubChecks([
    {
      name: "build (macos-latest, 2.x)",
      workflow: "Build",
      bucket: "pass",
    },
    {
      name: "build (macos-latest, 2.x)",
      workflow: "Build",
      bucket: "pending",
    },
    { name: "unit tests", workflow: "Build", bucket: "pass" },
  ]);
  assertEquals(checks.static, "pass");
  assertEquals(checks.unit, "pass");

  const onlyQueued = summarizeGithubChecks([
    {
      name: "build (macos-latest, 2.x)",
      workflow: "Build",
      bucket: "pending",
    },
  ]);
  assertEquals(onlyQueued.static, "pending");
  assertEquals(onlyQueued.unit, "missing");
});
