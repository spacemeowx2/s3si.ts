import {
  EVIDENCE_MARKER_SEARCH,
  type EvidenceComment,
  selectEvidenceCommentToUpdate,
  validateEvidenceBlock,
} from "./evidence.ts";
import type { EvidenceBlock, ProofKind, ProofVerdict } from "./types.ts";
import { PROOF_KINDS } from "./types.ts";

/**
 * Pure helpers for `scripts/pr-evidence-bus.ts`.
 *
 * Everything here is network-free and unit-tested, so the CLI is a thin shell
 * around `gh` and the exact same parsing/validation runs in tests.
 */

export interface BusPublishArgs {
  command: "publish";
  pr: number;
  repo?: string;
  kind: ProofKind;
  machine: string;
  verdict: ProofVerdict;
  /** Defaults to the PR's current head, resolved by the CLI. */
  headSha?: string;
  modelSha256?: string;
  metrics: Record<string, string | number>;
  workflow?: string;
  generatedAt?: string;
  dryRun: boolean;
  json: boolean;
}

export interface BusVerifyArgs {
  command: "verify";
  pr: number;
  repo?: string;
  /** Defaults to the PR's current head, resolved by the CLI. */
  headSha?: string;
  /** Evidence bundle to read changed files from (`--files-from`). */
  filesFrom?: string;
  /** Explicit comma-separated changed files (`--files`). */
  files?: string[];
  /** Read the review state and treat APPROVED as an explicit human approval. */
  humanApproval: boolean;
  out?: string;
  json: boolean;
}

export type BusArgs = BusPublishArgs | BusVerifyArgs;

export class BusUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BusUsageError";
  }
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined || value.startsWith("--")) {
    throw new BusUsageError(`${flag} requires a value`);
  }
  return value;
}

function requireNumber(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new BusUsageError(`${flag} must be a positive integer`);
  }
  return parsed;
}

/**
 * `--metric key=value` with numeric coercion, so `recall=0.931` renders as a
 * number and `disc=13` stays an integer in the marker payload.
 */
export function parseMetric(raw: string): [string, string | number] {
  const index = raw.indexOf("=");
  if (index <= 0) {
    throw new BusUsageError(`--metric expects key=value (got "${raw}")`);
  }
  const key = raw.slice(0, index).trim();
  const value = raw.slice(index + 1).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(key)) {
    throw new BusUsageError(`invalid metric key "${key}"`);
  }
  if (value === "") throw new BusUsageError(`metric "${key}" has no value`);
  const numeric = Number(value);
  return [key, value !== "" && Number.isFinite(numeric) ? numeric : value];
}

export function parseBusArgs(argv: string[]): BusArgs {
  let command = "";
  const rest: string[] = [];
  for (const arg of argv) {
    if (!command && !arg.startsWith("-")) {
      command = arg;
      continue;
    }
    rest.push(arg);
  }
  if (command === "publish") return parsePublishArgs(rest);
  if (command === "verify") return parseVerifyArgs(rest);
  throw new BusUsageError(
    `expected a subcommand: publish | verify (got "${command || "nothing"}")`,
  );
}

function commonPrArgs(
  argv: string[],
): {
  pr?: number;
  repo?: string;
  headSha?: string;
  json: boolean;
  indexes: Set<number>;
} {
  let pr: number | undefined;
  let repo: string | undefined;
  let headSha: string | undefined;
  let json = false;
  const indexes = new Set<number>();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (
      flag !== "--pr" && flag !== "--repo" && flag !== "--head-sha" &&
      flag !== "--json"
    ) {
      continue;
    }
    indexes.add(i);
    if (flag === "--json") {
      json = true;
      continue;
    }
    const value = requireValue(argv, i + 1, flag);
    indexes.add(i + 1);
    i += 1;
    if (flag === "--pr") {
      pr = requireNumber(value, "--pr");
    } else if (flag === "--repo") {
      repo = value;
    } else {
      headSha = value;
    }
  }
  return { pr, repo, headSha, json, indexes };
}

export function parsePublishArgs(argv: string[]): BusPublishArgs {
  const common = commonPrArgs(argv);
  let kind: ProofKind | undefined;
  let machine: string | undefined;
  let verdict: ProofVerdict | undefined;
  let modelSha256: string | undefined;
  let workflow: string | undefined;
  let generatedAt: string | undefined;
  let dryRun = false;
  const metrics: Record<string, string | number> = {};

  for (let i = 0; i < argv.length; i++) {
    if (common.indexes.has(i)) continue;
    switch (argv[i]) {
      case "--kind": {
        const value = requireValue(argv, ++i, "--kind");
        if (!(PROOF_KINDS as readonly string[]).includes(value)) {
          throw new BusUsageError(
            `--kind must be one of ${PROOF_KINDS.join(" | ")}`,
          );
        }
        kind = value as ProofKind;
        break;
      }
      case "--machine":
        machine = requireValue(argv, ++i, "--machine");
        break;
      case "--verdict": {
        const value = requireValue(argv, ++i, "--verdict");
        if (value !== "pass" && value !== "fail") {
          throw new BusUsageError('--verdict must be "pass" or "fail"');
        }
        verdict = value;
        break;
      }
      case "--model-sha256":
        modelSha256 = requireValue(argv, ++i, "--model-sha256");
        break;
      case "--metric": {
        const [key, value] = parseMetric(requireValue(argv, ++i, "--metric"));
        metrics[key] = value;
        break;
      }
      case "--workflow":
        workflow = requireValue(argv, ++i, "--workflow");
        break;
      case "--generated-at":
        generatedAt = requireValue(argv, ++i, "--generated-at");
        break;
      case "--dry-run":
        dryRun = true;
        break;
      default:
        throw new BusUsageError(`unknown publish option: ${argv[i]}`);
    }
  }

  if (!common.pr) throw new BusUsageError("publish requires --pr <number>");
  if (!kind) throw new BusUsageError("publish requires --kind <proof kind>");
  if (!machine) throw new BusUsageError("publish requires --machine <name>");
  if (!verdict) {
    throw new BusUsageError("publish requires --verdict pass|fail");
  }

  return {
    command: "publish",
    pr: common.pr,
    repo: common.repo,
    kind,
    machine,
    verdict,
    headSha: common.headSha,
    modelSha256,
    metrics,
    workflow,
    generatedAt,
    dryRun,
    json: common.json,
  };
}

export function parseVerifyArgs(argv: string[]): BusVerifyArgs {
  const common = commonPrArgs(argv);
  let filesFrom: string | undefined;
  let files: string[] | undefined;
  let humanApproval = false;
  let out: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    if (common.indexes.has(i)) continue;
    switch (argv[i]) {
      case "--files-from":
        filesFrom = requireValue(argv, ++i, "--files-from");
        break;
      case "--files": {
        const value = requireValue(argv, ++i, "--files");
        files = value.split(",").map((entry) => entry.trim()).filter(Boolean);
        break;
      }
      case "--human-approval":
        humanApproval = true;
        break;
      case "--out":
        out = requireValue(argv, ++i, "--out");
        break;
      default:
        throw new BusUsageError(`unknown verify option: ${argv[i]}`);
    }
  }

  if (!common.pr) throw new BusUsageError("verify requires --pr <number>");
  return {
    command: "verify",
    pr: common.pr,
    repo: common.repo,
    headSha: common.headSha,
    filesFrom,
    files,
    humanApproval,
    out,
    json: common.json,
  };
}

export interface PublishPlan {
  block: EvidenceBlock;
  action: "create" | "update";
  commentId?: number;
}

/**
 * Decide what publishing this block does. The block is validated first, so an
 * invalid payload fails before any GitHub call is made.
 */
export function planPublish(input: {
  block: Partial<EvidenceBlock> & Record<string, unknown>;
  comments: EvidenceComment[];
}): PublishPlan {
  const block = validateEvidenceBlock(input.block);
  const existing = selectEvidenceCommentToUpdate(input.comments, block);
  const commentId = existing?.id;
  return commentId === undefined
    ? { block, action: "create" }
    : { block, action: "update", commentId };
}

/** Extract changed file paths from a `pr-evidence.json` bundle or an array. */
export function filesFromEvidenceBundle(raw: unknown): string[] {
  const collect = (value: unknown): string[] => {
    if (Array.isArray(value)) {
      return value
        .map((entry) => {
          if (typeof entry === "string") return entry;
          if (entry && typeof entry === "object") {
            const path = (entry as { path?: unknown }).path;
            return typeof path === "string" ? path : "";
          }
          return "";
        })
        .filter(Boolean);
    }
    return [];
  };
  if (!raw || typeof raw !== "object") return [];
  if (Array.isArray(raw)) return collect(raw);
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.changedFiles)) return collect(obj.changedFiles);
  const changes = obj.changes;
  if (changes && typeof changes === "object") {
    return collect((changes as { files?: unknown }).files);
  }
  return collect(obj.files);
}

/** True when the comment body already carries our marker prefix. */
export function looksLikeEvidenceComment(body: string): boolean {
  return String(body ?? "").includes(EVIDENCE_MARKER_SEARCH);
}
