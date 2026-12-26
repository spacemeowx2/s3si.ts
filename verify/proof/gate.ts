import type { FeatureMap } from "../types.ts";
import { type BoundaryReport, classifyBoundary } from "./boundary.ts";
import {
  evaluateEvidence,
  type EvidenceComment,
  parseEvidenceComments,
} from "./evidence.ts";
import type {
  EvidenceBlockSource,
  EvidenceKindStatus,
  ProofGateResult,
  ProofKind,
} from "./types.ts";

/**
 * Proof-Carrying Merge gate.
 *
 * Combines the deterministic boundary classifier with the structured evidence
 * blocks published by remote machines (see `verify/proof/evidence.ts`):
 *
 * | Boundary                  | Evidence on current head            | Auto-merge |
 * | ------------------------- | ----------------------------------- | ---------- |
 * | proven-internal           | not needed                          | normal Tier 1 rules |
 * | requires-external-evidence| every required kind `pass`          | unlocked (proof-carrying) |
 * | requires-external-evidence| nothing / stale only                | locked, fail-closed |
 * | requires-external-evidence| a `fail` on the current head         | locked, even with an approval |
 * | requires-external-evidence| missing/stale + explicit human approval | manual merge by that human, never automatic |
 *
 * The last row is the escape hatch: a person can take responsibility for an
 * unproven external change, but they merge it themselves. Automation only ever
 * runs on evidence, which is exactly what PR #167 lacked.
 */

export type ProofGateState =
  | "not-required"
  | "satisfied"
  | "missing"
  | "stale"
  | "failed"
  | "approved-manual";

export interface ProofGateInput {
  headSha: string;
  files: Array<string | { path: string }>;
  /** PR comments (or any comment-shaped list) to scan for markers. */
  comments?: EvidenceComment[];
  /** Pre-parsed blocks; when given, `comments` is ignored. */
  blocks?: EvidenceBlockSource[];
  /** A human approved this exact head (GitHub review state APPROVED). */
  humanApproved?: boolean;
  featureMap?: FeatureMap;
}

export interface ProofGate extends ProofGateResult {
  state: ProofGateState;
  /** Boundary report, kept for the comment and the evidence JSON. */
  boundaryReport: BoundaryReport;
  issues: string[];
}

function worstState(
  statuses: EvidenceKindStatus[],
): "satisfied" | "missing" | "stale" | "failed" {
  if (statuses.some((status) => status.state === "fail")) return "failed";
  if (statuses.some((status) => status.state === "stale")) return "stale";
  if (statuses.some((status) => status.state === "missing")) return "missing";
  return "satisfied";
}

export function evaluateProofGate(input: ProofGateInput): ProofGate {
  const boundaryReport = classifyBoundary(input.files, input.featureMap);
  const parsed = input.blocks
    ? { blocks: input.blocks, issues: [] as Array<{ message: string }> }
    : parseEvidenceComments(input.comments ?? []);
  const issues = parsed.issues.map((issue) => issue.message);

  const evidence = evaluateEvidence({
    headSha: input.headSha,
    required: boundaryReport.required,
    blocks: parsed.blocks,
  });

  const required: ProofKind[] = boundaryReport.required;
  const satisfied = evidence
    .filter((status) => status.state === "pass")
    .map((status) => status.kind);
  const missing = required.filter((kind) => !satisfied.includes(kind));
  const humanApproved = input.humanApproved === true;

  if (required.length === 0) {
    return {
      headSha: input.headSha,
      boundary: boundaryReport.boundary,
      required,
      evidence,
      satisfied,
      missing,
      unlocked: true,
      unlockedBy: null,
      humanApproved,
      reasons: [],
      state: "not-required",
      boundaryReport,
      issues,
    };
  }

  const worst = worstState(evidence);
  const reasons: string[] = [];
  let state: ProofGateState;
  if (worst === "satisfied") {
    state = "satisfied";
  } else if (worst === "failed") {
    // A failing run on this exact head is a hard stop: an approval cannot turn
    // a red real-world result into a merge.
    state = "failed";
    reasons.push(
      ...evidence
        .filter((status) => status.state === "fail")
        .map((status) => status.detail),
    );
  } else if (humanApproved) {
    state = "approved-manual";
    reasons.push(
      `External boundary requires ${
        required.join(", ")
      } evidence (currently ${worst}); a human approved head ${
        input.headSha.slice(0, 12)
      }, so this must be merged manually — automation stays off.`,
    );
  } else {
    state = worst;
    for (const status of evidence.filter((entry) => entry.state !== "pass")) {
      reasons.push(`${status.kind}: ${status.detail}`);
    }
  }

  return {
    headSha: input.headSha,
    boundary: boundaryReport.boundary,
    required,
    evidence,
    satisfied,
    missing,
    unlocked: state === "satisfied",
    unlockedBy: state === "satisfied"
      ? "evidence"
      : state === "approved-manual"
      ? "human-approval"
      : null,
    humanApproved,
    reasons,
    state,
    boundaryReport,
    issues,
  };
}

/** One-line gate summary for CLI output and the PR comment. */
export function describeProofGate(gate: ProofGate): string {
  switch (gate.state) {
    case "not-required":
      return "proven-internal — no external evidence required";
    case "satisfied":
      return `proof mounted — ${gate.required.join(", ")} pass on head ${
        gate.headSha.slice(0, 12)
      }`;
    case "failed":
      return `blocked — ${
        gate.evidence.filter((entry) => entry.state === "fail")
          .map((entry) => entry.kind).join(", ")
      } evidence reports fail`;
    case "stale":
      return `blocked — ${
        gate.required.join(", ")
      } evidence is for another head`;
    case "missing":
      return `blocked — missing ${gate.required.join(", ")} evidence`;
    case "approved-manual":
      return `approved by a human — merge manually (${
        gate.required.join(", ")
      } evidence absent)`;
  }
}
