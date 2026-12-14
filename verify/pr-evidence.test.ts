import { assertEquals } from "../dev_deps.ts";
import {
  headMismatchIssue,
  mergeChecks,
  preferExecutedChecks,
  refreshChecks,
  summarizeGithubChecks,
} from "./pr-evidence.ts";
import type { ChecksEvidence } from "./risk.ts";

function assert(cond: boolean, msg?: string): void {
  if (!cond) throw new Error(msg ?? "Assertion failed");
}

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
