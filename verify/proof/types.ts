/**
 * Shared vocabulary for the Proof-Carrying Merge gate.
 *
 * This module is a leaf: it imports nothing. Every other proof module, the
 * risk classifier (`verify/risk.ts`), the PR comment renderer and the T3
 * triage mirror all speak these exact names, so a boundary or evidence kind
 * can never drift between the CI gate, the bot and the cross-machine bus.
 */

/**
 * Evidence kinds a PR boundary can require.
 *
 * - `ab-eval` — a real recording / 13-disc AB evaluation through the actual
 *   inference pipeline. Unit tests and scripted fixtures cannot prove model
 *   compatibility (see PR #167: green unit tests, two duplicate-counting bugs
 *   on real footage).
 * - `release-audit` — a packaged release artifact was built, hashed and
 *   inspected (`nix/**`, `gui/CHANGELOG.md`, `src/constant.ts`).
 * - `ui-review` — the visual layer was rendered and reviewed (screenshots,
 *   FeatureMap scenarios) rather than merely type-checked.
 * - `contract-audit` — an external wire contract (SplatNet 3 / stat.ink /
 *   nxapi payloads) was exercised against the real service or a recorded
 *   capture.
 */
export type ProofKind =
  | "ab-eval"
  | "release-audit"
  | "ui-review"
  | "contract-audit";

export const PROOF_KINDS: readonly ProofKind[] = [
  "ab-eval",
  "release-audit",
  "ui-review",
  "contract-audit",
];

export function isProofKind(value: unknown): value is ProofKind {
  return typeof value === "string" &&
    (PROOF_KINDS as readonly string[]).includes(value);
}

export type ProofVerdict = "pass" | "fail";

/**
 * `proven-internal` changes can be fully proven inside CI: pure logic, unit
 * tests, trace replay. `requires-external-evidence` changes cross a boundary
 * CI cannot observe on its own.
 */
export type BoundaryClass = "proven-internal" | "requires-external-evidence";

/** One structured evidence block as published by a remote machine. */
export interface EvidenceBlock {
  kind: ProofKind;
  /** Full (or ≥7 char) commit sha the evidence was produced against. */
  head_sha: string;
  /** Machine that produced the evidence, e.g. `SpaceTB` / `SpaceI5-950`. */
  machine: string;
  verdict: ProofVerdict;
  /** sha256 of the model weights the run loaded, when the kind needs one. */
  model_sha256?: string;
  /** Free-form scalar metrics (macro F1, disc count, frames …). */
  metrics: Record<string, string | number>;
  /** ISO timestamp of the run, when the publisher records one. */
  generated_at?: string;
  /** Workflow / command that produced the evidence, for provenance. */
  workflow?: string;
}

/** Evidence block plus the PR comment it came from. */
export interface EvidenceBlockSource {
  block: EvidenceBlock;
  commentId?: number;
  /** Marker payload verbatim, useful for diagnostics. */
  raw?: string;
}

export type EvidenceState = "pass" | "fail" | "stale" | "missing";

export interface EvidenceKindStatus {
  kind: ProofKind;
  state: EvidenceState;
  detail: string;
  /** Machines whose block decided the state, sorted. */
  machines: string[];
  /** Head shas that carried a block for this kind, newest first. */
  heads: string[];
}

export interface ProofGateResult {
  headSha: string;
  boundary: BoundaryClass;
  required: ProofKind[];
  evidence: EvidenceKindStatus[];
  satisfied: ProofKind[];
  missing: ProofKind[];
  /** True only when every required kind has a `pass` block on this head. */
  unlocked: boolean;
  unlockedBy: "evidence" | "human-approval" | null;
  humanApproved: boolean;
  reasons: string[];
}
