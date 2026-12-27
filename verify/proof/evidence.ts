import type {
  EvidenceBlock,
  EvidenceBlockSource,
  EvidenceKindStatus,
  ProofKind,
  ProofVerdict,
} from "./types.ts";
import { isProofKind } from "./types.ts";
import {
  expected,
  suiteDigest,
} from "../../video-analyzer/eval/release_suite.ts";

/**
 * Structured cross-machine evidence blocks.
 *
 * A machine that actually ran the real thing (13-disc AB on S8845Box, a
 * packaging audit, a rendered UI review) publishes one marker comment:
 *
 * ```
 * <!-- s3si-evidence:v1 {"kind":"ab-eval","head_sha":"…","machine":"SpaceTB",
 *                      "verdict":"pass","model_sha256":"…","metrics":{…}} -->
 * ```
 *
 * The marker is the machine contract (one line, strict JSON, validated here);
 * the Markdown below it is the human summary. Both are produced by
 * `renderEvidenceComment` and parsed back by `parseEvidenceComments`, so the
 * gate and the publisher can never disagree about the format.
 */

export const EVIDENCE_MARKER_PREFIX = "<!-- s3si-evidence:v1 ";
export const EVIDENCE_MARKER_SUFFIX = " -->";
/** Deliberately broad prefix used to find candidate comments via the API. */
export const EVIDENCE_MARKER_SEARCH = "<!-- s3si-evidence:v1";

const MARKER_RE = /<!-- s3si-evidence:v1 (\{.*?\}) -->/g;
const HEAD_RE = /^[0-9a-f]{7,40}$/i;
const MACHINE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;

const BLOCK_KEYS = new Set([
  "kind",
  "head_sha",
  "machine",
  "verdict",
  "model_sha256",
  "metrics",
  "generated_at",
  "workflow",
]);

/** Kinds whose proof is meaningless without the artifact hash it ran against. */
const REQUIRE_MODEL_SHA: ReadonlySet<ProofKind> = new Set([
  "ab-eval",
  "release-audit",
]);

const METRIC_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface EvidenceParseIssue {
  message: string;
  raw: string;
}

export interface EvidenceParseResult {
  blocks: EvidenceBlockSource[];
  issues: EvidenceParseIssue[];
}

export interface EvidenceComment {
  id?: number;
  body: string;
}

export class EvidenceValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvidenceValidationError";
  }
}

/** A value that would prematurely close the HTML comment marker. */
function breaksMarker(value: string): boolean {
  return value.includes("-->") || /[\r\n]/.test(value);
}

function isScalar(value: unknown): value is string | number {
  return typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value));
}

/**
 * Strict validation of one decoded marker payload. Returns the normalized
 * block or throws: publishing a block that the gate would reject is worse than
 * failing loudly at publish time.
 */
export function validateEvidenceBlock(input: unknown): EvidenceBlock {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new EvidenceValidationError("evidence payload must be a JSON object");
  }
  const raw = input as Record<string, unknown>;
  const unknown = Object.keys(raw).filter((key) => !BLOCK_KEYS.has(key));
  if (unknown.length > 0) {
    throw new EvidenceValidationError(
      `unknown evidence field(s): ${unknown.sort().join(", ")}`,
    );
  }

  const kind = raw.kind;
  if (!isProofKind(kind)) {
    throw new EvidenceValidationError(
      `evidence kind must be one of ab-eval | release-audit | ui-review | contract-audit (got ${
        JSON.stringify(kind)
      })`,
    );
  }

  const headSha = typeof raw.head_sha === "string" ? raw.head_sha.trim() : "";
  if (!HEAD_RE.test(headSha)) {
    throw new EvidenceValidationError(
      `head_sha must be 7-40 hex characters (got ${
        JSON.stringify(raw.head_sha)
      })`,
    );
  }

  const machine = typeof raw.machine === "string" ? raw.machine.trim() : "";
  if (!MACHINE_RE.test(machine)) {
    throw new EvidenceValidationError(
      `machine must match ${MACHINE_RE.source} (got ${
        JSON.stringify(raw.machine)
      })`,
    );
  }

  const verdict = raw.verdict;
  if (verdict !== "pass" && verdict !== "fail") {
    throw new EvidenceValidationError(
      `verdict must be "pass" or "fail" (got ${JSON.stringify(verdict)})`,
    );
  }

  let modelSha256: string | undefined;
  if (raw.model_sha256 !== undefined && raw.model_sha256 !== null) {
    if (
      typeof raw.model_sha256 !== "string" || !SHA256_RE.test(raw.model_sha256)
    ) {
      throw new EvidenceValidationError(
        "model_sha256 must be 64 hex characters (sha256 of the artifact the run used)",
      );
    }
    modelSha256 = raw.model_sha256.toLowerCase();
  }
  if (REQUIRE_MODEL_SHA.has(kind) && !modelSha256) {
    throw new EvidenceValidationError(
      `${kind} evidence must carry model_sha256 so the proof is tied to an artifact`,
    );
  }

  const provenance = (
    field: "generated_at" | "workflow",
  ): string | undefined => {
    const value = raw[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string" || breaksMarker(value)) {
      throw new EvidenceValidationError(
        `${field} must be a single-line string without "-->"`,
      );
    }
    return value;
  };

  const metrics: Record<string, string | number> = {};
  if (raw.metrics !== undefined) {
    if (
      !raw.metrics || typeof raw.metrics !== "object" ||
      Array.isArray(raw.metrics)
    ) {
      throw new EvidenceValidationError("metrics must be an object of scalars");
    }
    for (const [key, value] of Object.entries(raw.metrics)) {
      if (!METRIC_KEY_RE.test(key)) {
        throw new EvidenceValidationError(
          `metrics key ${
            JSON.stringify(key)
          } must match ${METRIC_KEY_RE.source}`,
        );
      }
      if (!isScalar(value)) {
        throw new EvidenceValidationError(
          `metrics.${key} must be a string or a finite number`,
        );
      }
      if (typeof value === "string" && breaksMarker(value)) {
        throw new EvidenceValidationError(
          `metrics.${key} must not contain "-->" or a newline (it would end the marker comment early)`,
        );
      }
      metrics[key] = value;
    }
  }

  return {
    kind,
    head_sha: headSha.toLowerCase(),
    machine,
    verdict: verdict as ProofVerdict,
    model_sha256: modelSha256,
    metrics,
    ...(provenance("generated_at")
      ? { generated_at: provenance("generated_at") }
      : {}),
    ...(provenance("workflow") ? { workflow: provenance("workflow") } : {}),
  };
}

/** Canonical, stable key order: identical blocks render identical comments. */
export function serializeEvidenceBlock(block: EvidenceBlock): string {
  const ordered: Record<string, unknown> = {
    kind: block.kind,
    head_sha: block.head_sha.toLowerCase(),
    machine: block.machine,
    verdict: block.verdict,
  };
  if (block.model_sha256) ordered.model_sha256 = block.model_sha256;
  // Sorted metric keys keep the marker byte-identical across runs, so an
  // idempotent re-publish produces no spurious timeline churn.
  ordered.metrics = Object.fromEntries(
    Object.entries(block.metrics).sort((
      [a],
      [b],
    ) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  if (block.generated_at) ordered.generated_at = block.generated_at;
  if (block.workflow) ordered.workflow = block.workflow;
  return JSON.stringify(ordered);
}

export function evidenceMarker(block: EvidenceBlock): string {
  return `${EVIDENCE_MARKER_PREFIX}${
    serializeEvidenceBlock(block)
  }${EVIDENCE_MARKER_SUFFIX}`;
}

/**
 * Identity of an evidence comment. One comment per (kind, machine) per PR:
 * a second AB run on the same machine rewrites that comment instead of
 * appending another marker and flooding the timeline.
 */
export function evidenceIdentity(
  block: Pick<EvidenceBlock, "kind" | "machine">,
): string {
  return `${block.kind}\u0000${block.machine.toLowerCase()}`;
}

export function headMatches(blockHead: string, headSha: string): boolean {
  const a = blockHead.trim().toLowerCase();
  const b = headSha.trim().toLowerCase();
  if (!a || !b) return false;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ").trim();
}

function verdictIcon(verdict: ProofVerdict): string {
  return verdict === "pass" ? "🟢 pass" : "🔴 fail";
}

/** Marker + human-readable summary table. Pure: no clock, no network. */
export function renderEvidenceComment(
  block: EvidenceBlock,
  opts: { generatedAt?: string } = {},
): string {
  const lines: string[] = [];
  lines.push(evidenceMarker(block));
  lines.push("");
  lines.push(
    `### 🧾 External evidence — \`${block.kind}\` · ${
      verdictIcon(block.verdict)
    }`,
  );
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Kind | \`${block.kind}\` |`);
  lines.push(`| Head | \`${block.head_sha.slice(0, 12)}\` |`);
  lines.push(`| Machine | \`${escapeCell(block.machine)}\` |`);
  lines.push(`| Verdict | ${verdictIcon(block.verdict)} |`);
  if (block.model_sha256) {
    lines.push(`| Artifact sha256 | \`${block.model_sha256}\` |`);
  }
  const generatedAt = block.generated_at ?? opts.generatedAt;
  if (generatedAt) lines.push(`| Generated | ${escapeCell(generatedAt)} |`);
  if (block.workflow) {
    lines.push(`| Workflow | \`${escapeCell(block.workflow)}\` |`);
  }
  lines.push("");

  const metrics = Object.entries(block.metrics).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  if (metrics.length > 0) {
    lines.push("| Metric | Value |");
    lines.push("| --- | --- |");
    for (const [key, value] of metrics) {
      lines.push(`| \`${escapeCell(key)}\` | ${escapeCell(String(value))} |`);
    }
    lines.push("");
  }

  lines.push(
    `<sub>Published by \`deno task evidence:publish\` · one comment per (kind, machine): a re-run rewrites this block. The gate only accepts a \`pass\` block whose \`head_sha\` is the current PR head.</sub>`,
  );
  return lines.join("\n") + "\n";
}

/**
 * Parse every marker in a comment body. Invalid JSON / invalid fields become
 * issues instead of blocks: a malformed block must never satisfy the gate.
 */
export function parseEvidenceBlocks(body: string): EvidenceParseResult {
  const blocks: EvidenceBlockSource[] = [];
  const issues: EvidenceParseIssue[] = [];
  for (const match of String(body ?? "").matchAll(MARKER_RE)) {
    const raw = match[1] ?? "";
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch (error) {
      issues.push({
        message: `marker payload is not valid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
        raw,
      });
      continue;
    }
    try {
      blocks.push({ block: validateEvidenceBlock(decoded), raw });
    } catch (error) {
      issues.push({
        message: error instanceof Error ? error.message : String(error),
        raw,
      });
    }
  }
  return { blocks, issues };
}

export function parseEvidenceComments(
  comments: EvidenceComment[],
): EvidenceParseResult {
  const blocks: EvidenceBlockSource[] = [];
  const issues: EvidenceParseIssue[] = [];
  for (const comment of comments) {
    const body = String(comment.body ?? "");
    if (!body.includes(EVIDENCE_MARKER_SEARCH)) continue;
    const parsed = parseEvidenceBlocks(body);
    for (const block of parsed.blocks) {
      blocks.push({ ...block, commentId: comment.id });
    }
    issues.push(...parsed.issues);
  }
  return { blocks, issues };
}

/**
 * Pick the comment a publish should edit: the newest comment already holding a
 * block with the same (kind, machine). `null` means "create a new comment".
 */
export function selectEvidenceCommentToUpdate(
  comments: EvidenceComment[],
  block: Pick<EvidenceBlock, "kind" | "machine">,
): EvidenceComment | null {
  const identity = evidenceIdentity(block);
  let found: EvidenceComment | null = null;
  for (const comment of comments) {
    const body = String(comment.body ?? "");
    if (!body.includes(EVIDENCE_MARKER_SEARCH)) continue;
    const { blocks } = parseEvidenceBlocks(body);
    if (blocks.some((entry) => evidenceIdentity(entry.block) === identity)) {
      found = comment;
    }
  }
  return found;
}

const KIND_ORDER: ProofKind[] = [
  "ab-eval",
  "release-audit",
  "ui-review",
  "contract-audit",
];

// Relative parity can reproduce the baseline's mistakes. An inference release
// must also attest to a complete, strict run against the independent labels.
const strictGoldenChecks: EvidenceBlock["metrics"] = {
  golden_suite_sha256: suiteDigest,
  golden_gate_fps: 5,
  golden_gate_team: 0,
  desktop_gate_fps: 10,
  desktop_gate_team: 1,
  desktop_gate_strict: 1,
  desktop_gate_coverage_complete: 1,
  desktop_gate_verdict: "pass",
  desktop_gate_exit_code: 0,
  desktop_gate_perf_pass: 1,
  desktop_gate_fail: 0,
  desktop_gate_run_error: 0,
  desktop_gate_clips: expected.full,
  desktop_gate_pass: expected.full,
  golden_gate_strict: 1,
  golden_quality_pass: 1,
  golden_quality_failures: 0,
  desktop_quality_pass: 1,
  desktop_quality_failures: 0,
  golden_partial_pass: expected.partial,
  desktop_full_exact: expected.full,
  desktop_partial_pass: expected.partial,
  validation_checked: expected.validation,
  validation_regression_clips: 0,
  golden_gate_verdict: "pass",
  golden_gate_coverage_complete: 1,
  golden_gate_clips: expected.full,
  golden_gate_pass: expected.full,
  golden_gate_fail: 0,
  golden_gate_run_error: 0,
  golden_gate_exit_code: 0,
  golden_gate_perf_pass: 1,
};

function goldenProblem(
  metrics: EvidenceBlock["metrics"],
  releasing: boolean,
): string | undefined {
  for (const key of ["release_gate", "golden_gate_status"]) {
    if (Object.hasOwn(metrics, key) && metrics[key] !== "pass") return key;
  }
  for (const [key, expected] of Object.entries(strictGoldenChecks)) {
    if (!releasing && !Object.hasOwn(metrics, key)) continue;
    if (metrics[key] !== expected) return key;
  }
}

/**
 * Reduce every block to a per-kind verdict for one head.
 *
 * Fail-closed rules:
 * - a `fail` on the current head always wins, even next to a `pass`;
 * - a block for another head is `stale`, never `pass`;
 * - an unparsable block never counts as evidence.
 */
export function evaluateEvidence(input: {
  headSha: string;
  required: ProofKind[];
  blocks: EvidenceBlockSource[];
}): EvidenceKindStatus[] {
  const required = KIND_ORDER.filter((kind) => input.required.includes(kind));
  return required.map((kind) => {
    const ofKind = input.blocks.filter((entry) => entry.block.kind === kind);
    const current = ofKind.filter((entry) =>
      headMatches(entry.block.head_sha, input.headSha)
    );
    const machines = (list: EvidenceBlockSource[]) =>
      Array.from(new Set(list.map((entry) => entry.block.machine))).sort();
    const heads = Array.from(
      new Set(ofKind.map((entry) => entry.block.head_sha)),
    );

    const failing = current.filter((entry) => entry.block.verdict === "fail");
    if (failing.length > 0) {
      return {
        kind,
        state: "fail",
        detail: `failing ${kind} evidence from ${
          machines(failing).join(", ")
        } on head ${input.headSha.slice(0, 12)}`,
        machines: machines(failing),
        heads,
      };
    }
    if (kind === "ab-eval") {
      const releasing = required.includes("release-audit");
      const problems = current.flatMap((entry) => {
        const key = goldenProblem(entry.block.metrics, releasing);
        return key ? [{ entry, key }] : [];
      });
      if (problems.length) {
        const details = problems.map(({ entry, key }) =>
          `${entry.block.machine}: missing or invalid ${key}`
        );
        return {
          kind,
          state: "fail",
          detail: `ab-eval golden_gate check failed (${details.join(", ")})`,
          machines: machines(problems.map(({ entry }) => entry)),
          heads,
        };
      }
    }
    const passing = current.filter((entry) => entry.block.verdict === "pass");
    if (passing.length > 0) {
      return {
        kind,
        state: "pass",
        detail: `${kind} evidence from ${
          machines(passing).join(", ")
        } on head ${input.headSha.slice(0, 12)}`,
        machines: machines(passing),
        heads,
      };
    }
    if (ofKind.length > 0) {
      return {
        kind,
        state: "stale",
        detail: `${kind} evidence exists only for other heads (${
          heads.map((head) => head.slice(0, 12)).join(", ")
        }); re-run it on the current head`,
        machines: machines(ofKind),
        heads,
      };
    }
    return {
      kind,
      state: "missing",
      detail: `no ${kind} evidence published for this PR`,
      machines: [],
      heads: [],
    };
  });
}

/** Small helper for CLI output and the PR comment. */
export function summarizeEvidence(statuses: EvidenceKindStatus[]): string {
  if (statuses.length === 0) return "no external evidence required";
  return statuses
    .map((status) => {
      const icon = status.state === "pass"
        ? "🟢"
        : status.state === "missing"
        ? "⚪"
        : status.state === "stale"
        ? "🟡"
        : "🔴";
      return `${icon} ${status.kind}`;
    })
    .join(" · ");
}
