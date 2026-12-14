import { dirname, join, resolve } from "node:path";
import {
  type ChangedFile,
  type ChecksEvidence,
  type CheckState,
  classifyRisk,
  emptyChecks,
  isPerfSensitiveFile,
  isUiFile,
  type PerformanceEvidence,
  type ProofEvidenceInput,
  type RiskAssessment,
  type UiGateState,
} from "./risk.ts";
import type { FeatureMap } from "./types.ts";
import {
  listChangedFiles,
  runUiRegression,
  type UiRegressionReport,
} from "./ui-regression.ts";
import { loadFeatureMap, runCmd } from "./worktree.ts";
import { runStaticGuardrails } from "./guardrails.ts";
import { runModelCheck } from "./state-machine.ts";
import {
  collectTestWeakening,
  summarizeTestWeakening,
  type TestWeakeningReport,
} from "./test-weakening.ts";
import type { LiveNextEvidence } from "./live-next-types.ts";

export interface PrEvidenceContext {
  repository?: string;
  prNumber?: number;
  title?: string;
  url?: string;
  author?: string;
  headBranch?: string;
  baseBranch?: string;
  headSha: string;
  baseSha?: string;
  /**
   * Commit that produced this bundle (`git rev-parse HEAD`). Recorded so a
   * workflow can never publish evidence for a different commit than the PR
   * head — GitHub's `merge_commit_sha` is known to lag behind rapid pushes.
   */
  checkedOutSha?: string;
}

export interface EvidenceScreenshot {
  scenarioId: string;
  title: string;
  status: string;
  beforePath?: string;
  afterPath?: string;
  diffPath?: string;
  diffRatio?: number;
  /** Gate tolerance for this scenario, used to discard AA noise. */
  threshold?: number;
}

/**
 * Public preview published to the throwaway `s3si-pr-previews` R2 bucket.
 * `assets` maps `<scenarioId>:<before|after|diff>` to a public URL so the PR
 * comment and the hub can embed images without knowing local paths.
 */
export interface EvidencePreview {
  url: string;
  expiresAt: string;
  bucket?: string;
  assets?: Record<string, string>;
  generatedBy?: string;
}

export interface PrEvidence {
  schemaVersion: number;
  generatedAt: string;
  context: PrEvidenceContext;
  changes: {
    files: ChangedFile[];
    touchesUi: boolean;
    uiFiles: string[];
    perfSensitiveFiles: string[];
    affectedFeatures: string[];
    uiFeatures: string[];
    categories: Record<string, number>;
  };
  checks: ChecksEvidence;
  performance: PerformanceEvidence;
  ui?: UiRegressionReport;
  uiGate: UiGateState;
  risk: RiskAssessment;
  screenshots: EvidenceScreenshot[];
  knownIssues: string[];
  review?: EvidencePreview;
  /** Test-Weakening Guard diff report (`origin/main...HEAD`). */
  testWeakening?: TestWeakeningReport;
  /**
   * Structured `live_next` workbench data (state chart, trace replay diff,
   * property-based fuzz + mounted AB metrics). Present only when the producer
   * ran (`deno task evidence:live-next`).
   */
  liveNext?: LiveNextEvidence;
}

export interface BuildEvidenceInput {
  context: PrEvidenceContext;
  changedFiles: ChangedFile[];
  featureMap: FeatureMap;
  checks: ChecksEvidence;
  performance: PerformanceEvidence;
  ui?: UiRegressionReport;
  knownIssues?: string[];
  review?: EvidencePreview;
  testWeakening?: TestWeakeningReport;
  liveNext?: LiveNextEvidence;
  /**
   * Structured cross-machine evidence already verified for this head
   * (`artifacts/proof-gate.json`). Absent = nothing mounted, which keeps every
   * requires-external-evidence PR locked.
   */
  proof?: ProofEvidenceInput;
}

export function headMismatchIssue(
  context: PrEvidenceContext,
): string | null {
  if (!context.checkedOutSha || !context.headSha) return null;
  const checked = context.checkedOutSha.trim().toLowerCase();
  const head = context.headSha.trim().toLowerCase();
  if (!checked || !head) return null;
  if (checked.startsWith(head) || head.startsWith(checked)) return null;
  return `Evidence was generated from ${
    checked.slice(0, 12)
  } but the PR head is ${
    head.slice(0, 12)
  }: the checked-out commit is stale, so these results describe different code`;
}

export function buildPrEvidence(input: BuildEvidenceInput): PrEvidence {
  const files = input.changedFiles.map((f) => ({
    ...f,
    path: f.path.replaceAll("\\", "/"),
  }));
  let uiGate: UiGateState = "missing";
  if (!input.ui) {
    uiGate = "missing";
  } else if (input.ui.status === "pass") {
    uiGate = "pass";
  } else if (input.ui.status === "skip") {
    uiGate = "skipped";
  } else {
    uiGate = "fail";
  }

  const risk = classifyRisk({
    changedFiles: files,
    featureMap: input.featureMap,
    checks: input.checks,
    performance: input.performance,
    uiGate,
    knownIssues: input.knownIssues,
    testWeakening: input.testWeakening,
    proof: input.proof,
    headSha: input.context.headSha,
  });

  const categories: Record<string, number> = {};
  for (const file of files) {
    const category = categorize(file.path);
    categories[category] = (categories[category] ?? 0) + 1;
  }

  return {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    context: input.context,
    changes: {
      files,
      touchesUi: risk.touchesUi,
      uiFiles: risk.uiFiles,
      perfSensitiveFiles: risk.perfSensitiveFiles,
      affectedFeatures: risk.affectedFeatures,
      uiFeatures: risk.uiFeatures,
      categories,
    },
    checks: input.checks,
    performance: input.performance,
    ui: input.ui,
    uiGate,
    risk,
    screenshots: (input.ui?.scenarios ?? []).map((s) => ({
      scenarioId: s.id,
      title: s.title,
      status: s.status,
      beforePath: s.beforePath,
      afterPath: s.afterPath,
      diffPath: s.diffPath,
      diffRatio: s.diffRatio,
      threshold: s.threshold,
    })),
    knownIssues: input.knownIssues ?? [],
    review: input.review,
    testWeakening: input.testWeakening,
    liveNext: input.liveNext,
  };
}

export function categorize(path: string): string {
  const norm = path.replaceAll("\\", "/");
  if (norm.startsWith("gui/")) return "gui";
  if (norm.startsWith("video-analyzer/")) return "analyzer";
  if (norm.startsWith("src/") || norm.startsWith("share-receiver/")) {
    return "core";
  }
  if (norm.startsWith("verify/") || norm.startsWith("scripts/")) {
    return "verify";
  }
  if (norm.startsWith(".github/")) return "ci";
  if (/\.(md|txt)$/i.test(norm) || norm.startsWith("docs/")) return "docs";
  return "other";
}

interface GhCheck {
  name?: string;
  state?: string;
  bucket?: string;
  workflow?: string;
  link?: string;
}

const CHECK_WORST: CheckState[] = [
  "fail",
  "warn",
  "pending",
  "pass",
  "skip",
  "missing",
];

function worst(states: CheckState[]): CheckState {
  if (states.length === 0) return "missing";
  for (const candidate of CHECK_WORST) {
    if (states.includes(candidate)) return candidate;
  }
  return "missing";
}

function mapBucket(bucket?: string, state?: string): CheckState {
  const value = (bucket ?? state ?? "").toLowerCase();
  if (["pass", "success", "completed"].includes(value)) return "pass";
  if (
    ["fail", "failure", "error", "cancelled", "cancel", "timed_out"].includes(
      value,
    )
  ) {
    return "fail";
  }
  if (
    ["pending", "queued", "in_progress", "inprogress", "waiting"].includes(
      value,
    )
  ) {
    return "pending";
  }
  if (["skipping", "skipped", "neutral"].includes(value)) return "skip";
  return "missing";
}

function categorizeCheck(
  check: GhCheck,
): "static" | "lint" | "unit" | "invariants" | "e2e" {
  const name = (check.name ?? "").toLowerCase();
  if (/\be2e\b|playwright|runtime|cdp|visual/.test(name)) return "e2e";
  if (/lint|fmt|format|eslint|prettier/.test(name)) return "lint";
  if (/model|state|invariant|guardrail/.test(name)) return "invariants";
  if (/\b(?:unit|test)s?\b|vitest|jest|go test/.test(name)) return "unit";
  return "static";
}

const LINT_COMMANDS = ["deno-fmt", "deno-lint"];
const UNIT_COMMANDS = [
  "deno-test-core",
  "deno-test-analyzer",
  "gui-go-test-race",
];

/**
 * Run the same deterministic toolchains the acceptance harness uses, so the
 * evidence pack contains step-level lint/unit/static results instead of only
 * the coarse GitHub job names.
 */
export async function collectLocalChecks(
  targetDir: string,
): Promise<ChecksEvidence> {
  const [staticReport, modelReport] = await Promise.all([
    runStaticGuardrails(targetDir),
    runModelCheck(targetDir),
  ]);
  const stateOf = (id: string): CheckState => {
    const command = staticReport.commands.find((c) => c.id === id);
    return (command?.status ?? "missing") as CheckState;
  };
  const aggregate = (ids: string[]): CheckState =>
    worst(ids.map((id) => stateOf(id)));

  const unit = aggregate(UNIT_COMMANDS);
  const lint = aggregate(LINT_COMMANDS);
  const staticIds = staticReport.commands
    .map((c) => c.id)
    .filter((id) => !LINT_COMMANDS.includes(id) && !UNIT_COMMANDS.includes(id));
  let staticState = aggregate(staticIds);
  if (staticReport.findings.some((f) => f.severity === "error")) {
    staticState = "fail";
  } else if (
    staticState === "pass" &&
    staticReport.findings.some((f) => f.severity === "warn")
  ) {
    staticState = "warn";
  }

  const items = [
    ...staticReport.commands.map((c) => ({
      id: c.id,
      status: c.status as CheckState,
      detail: c.command,
    })),
    ...staticReport.findings.map((f) => ({
      id: f.ruleId,
      status: (f.severity === "error" ? "fail" : "warn") as CheckState,
      detail: f.message,
    })),
    ...modelReport.invariants.map((inv) => ({
      id: inv.id,
      status: (inv.passed ? "pass" : "fail") as CheckState,
      detail: inv.name,
    })),
  ];

  return {
    static: staticState,
    lint,
    unit,
    invariants: modelReport.status as CheckState,
    e2e: "missing",
    items,
  };
}

export function mergeChecks(
  primary: ChecksEvidence,
  secondary: ChecksEvidence,
): ChecksEvidence {
  const pick = (a: CheckState, b: CheckState): CheckState => worst([a, b]);
  return {
    static: pick(primary.static, secondary.static),
    lint: pick(primary.lint, secondary.lint),
    unit: pick(primary.unit, secondary.unit),
    invariants: pick(primary.invariants, secondary.invariants),
    e2e: pick(primary.e2e, secondary.e2e),
    items: [...(primary.items ?? []), ...(secondary.items ?? [])],
  };
}

/**
 * Keep evidence that this run actually executed over GitHub job names.
 *
 * GitHub check names are coarse — a queued `build (macos-latest, 2.x)` job
 * lands in the "static" bucket and can stay `pending` long after `deno fmt`,
 * `deno lint` and `deno test` already ran locally. Reporting "pending" there
 * makes the review page lie about the toolchains we did run, so executed
 * results win; a GitHub `fail` still wins, and E2E stays GitHub-authoritative
 * because it needs the runtime job.
 */
export function preferExecutedChecks(
  executed: ChecksEvidence,
  merged: ChecksEvidence,
): ChecksEvidence {
  const pick = (local: CheckState, remote: CheckState): CheckState => {
    if (remote === "fail") return "fail";
    return local === "missing" ? remote : local;
  };
  return {
    static: pick(executed.static, merged.static),
    lint: pick(executed.lint, merged.lint),
    unit: pick(executed.unit, merged.unit),
    invariants: pick(executed.invariants, merged.invariants),
    e2e: merged.e2e,
    items: merged.items,
  };
}

/**
 * Refresh a previous evidence bundle with the current GitHub rollup.
 *
 * The evidence job captures checks while `Build` is still running, so its
 * bundle can legitimately say `pending`. The `gate` job re-runs this command
 * with `--checks-json <that bundle>` once the other jobs settled. Merging with
 * `mergeChecks()` (worst state wins) kept that stale `pending` forever, which
 * made every Tier 1 PR look like it still had red/pending checks and pushed
 * the T3 triage workflow into asking a human for a decision.
 *
 * Rules:
 * - a `fail`/`warn` from either side always sticks (never launder a real
 *   failure into green);
 * - a fresh state wins over a stale one (`pending` -> `pass` is a refresh);
 * - a category with no fresh check falls back to the previous value;
 * - E2E stays GitHub-authoritative: a runtime job that disappears must block,
 *   not silently reuse the previous bundle.
 */
export function refreshChecks(
  previous: ChecksEvidence,
  fresh: ChecksEvidence,
): ChecksEvidence {
  const pick = (freshState: CheckState, prior: CheckState): CheckState => {
    if (prior === "fail" || prior === "warn") return prior;
    if (freshState === "fail" || freshState === "warn") return freshState;
    if (freshState === "missing") return prior;
    if (prior === "missing") return freshState;
    return freshState;
  };
  return {
    static: pick(fresh.static, previous.static),
    lint: pick(fresh.lint, previous.lint),
    unit: pick(fresh.unit, previous.unit),
    invariants: pick(fresh.invariants, previous.invariants),
    e2e: fresh.e2e,
    items: [...(fresh.items ?? []), ...(previous.items ?? [])],
  };
}

export function summarizeGithubChecks(
  checks: GhCheck[],
  exclude: string[] = [],
): ChecksEvidence {
  const filtered = checks.filter((check) => {
    const name = (check.name ?? "").toLowerCase();
    return !exclude.some((ex) => ex && name === ex.toLowerCase());
  });
  const groups: Record<
    "static" | "lint" | "unit" | "invariants" | "e2e",
    CheckState[]
  > = {
    static: [],
    lint: [],
    unit: [],
    invariants: [],
    e2e: [],
  };
  // GitHub can return several runs of the same check name, including a stale
  // queued run from a previous workflow run alongside the current success.
  // Resolve one state per name: a real failure wins, then success, then
  // pending/skip, so a retired queued duplicate cannot hold the gate open.
  const byName = new Map<string, { check: GhCheck; states: CheckState[] }>();
  for (const check of filtered) {
    const name = check.name ?? "check";
    const entry = byName.get(name) ?? { check, states: [] };
    entry.states.push(mapBucket(check.bucket, check.state));
    byName.set(name, entry);
  }
  const resolve = (states: CheckState[]): CheckState => {
    for (const candidate of ["fail", "pass", "pending", "skip", "missing"]) {
      if (states.includes(candidate as CheckState)) {
        return candidate as CheckState;
      }
    }
    return "missing";
  };
  const items = [...byName].map(([name, { check, states }]) => {
    const state = resolve(states);
    groups[categorizeCheck({ ...check, name })].push(state);
    return {
      id: name,
      status: state,
      detail: check.workflow,
    };
  });
  return {
    static: worst(groups.static),
    lint: worst(groups.lint),
    unit: worst(groups.unit),
    invariants: worst(groups.invariants),
    e2e: worst(groups.e2e),
    items,
  };
}

export async function fetchGithubChecks(
  prNumber: number,
  excludeChecks: string[] = [],
  repo?: string,
): Promise<ChecksEvidence> {
  const args = [
    "pr",
    "checks",
    String(prNumber),
    "--json",
    "name,state,bucket,workflow,link",
  ];
  if (repo) args.push("--repo", repo);
  const res = await runCmd("gh", args, Deno.cwd());
  if (!res.ok) {
    return {
      ...emptyChecks("missing"),
      items: [{
        id: "gh-pr-checks",
        status: "missing",
        detail: (res.stderr || res.stdout).trim().slice(0, 500),
      }],
    };
  }
  try {
    return summarizeGithubChecks(
      JSON.parse(res.stdout) as GhCheck[],
      excludeChecks,
    );
  } catch (err) {
    return {
      ...emptyChecks("missing"),
      items: [{
        id: "gh-pr-checks",
        status: "missing",
        detail: `Unable to parse gh pr checks JSON: ${err}`,
      }],
    };
  }
}

interface GhPrView {
  number?: number;
  title?: string;
  url?: string;
  author?: { login?: string };
  headRefName?: string;
  baseRefName?: string;
  headRefOid?: string;
  baseRefOid?: string;
  files?: Array<{
    path?: string;
    additions?: number;
    deletions?: number;
    changeType?: string;
  }>;
}

export async function fetchPrContext(
  prNumber: number,
  repo?: string,
): Promise<{ context: PrEvidenceContext; files: ChangedFile[] }> {
  const args = [
    "pr",
    "view",
    String(prNumber),
    "--json",
    "number,title,url,author,headRefName,baseRefName,headRefOid,baseRefOid,files",
  ];
  if (repo) args.push("--repo", repo);
  const res = await runCmd("gh", args, Deno.cwd());
  if (!res.ok) {
    throw new Error(
      `gh pr view ${prNumber} failed: ${(res.stderr || res.stdout).trim()}`,
    );
  }
  const data = JSON.parse(res.stdout) as GhPrView;
  const files = (data.files ?? [])
    .filter((f) => f.path)
    .map((f) => ({
      path: f.path as string,
      additions: f.additions,
      deletions: f.deletions,
      changeType: f.changeType,
    }));
  return {
    context: {
      repository: repo,
      prNumber: data.number ?? prNumber,
      title: data.title,
      url: data.url,
      author: data.author?.login,
      headBranch: data.headRefName,
      baseBranch: data.baseRefName,
      headSha: data.headRefOid ?? "",
      baseSha: data.baseRefOid,
    },
    files,
  };
}

async function localContext(
  targetDir: string,
  baseRef: string,
): Promise<{ context: PrEvidenceContext; files: ChangedFile[] }> {
  const head = await runCmd("git", ["rev-parse", "HEAD"], targetDir);
  const branch = await runCmd(
    "git",
    ["rev-parse", "--abbrev-ref", "HEAD"],
    targetDir,
  );
  const files = await listChangedFiles(targetDir, baseRef);
  return {
    context: {
      headBranch: branch.ok ? branch.stdout.trim() : undefined,
      baseBranch: baseRef.replace(/^origin\//, ""),
      headSha: head.ok ? head.stdout.trim() : "",
      checkedOutSha: head.ok ? head.stdout.trim() : undefined,
    },
    files: files.map((path) => ({ path })),
  };
}

async function readJsonIfExists<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await Deno.readTextFile(path)) as T;
  } catch {
    return null;
  }
}

/**
 * Read the `preview:r2` publish manifest and turn it into the evidence link.
 * Missing file / failed upload / dry run all resolve to `undefined`, which is
 * exactly the fork-PR degradation path.
 */
export async function loadPreviewLink(
  path?: string,
): Promise<EvidencePreview | undefined> {
  if (!path) return undefined;
  const raw = await readJsonIfExists<{
    uploaded?: boolean;
    pageUrl?: string;
    url?: string;
    expiresAt?: string;
    bucket?: string;
    assets?: Record<string, string>;
  }>(resolve(path));
  if (!raw) return undefined;
  const url = raw.pageUrl ?? raw.url;
  if (!raw.uploaded || !url) return undefined;
  return {
    url,
    expiresAt: raw.expiresAt ?? "",
    bucket: raw.bucket,
    assets: raw.assets,
    generatedBy: "preview:r2",
  };
}

/**
 * Read `evidence:verify --out` output and keep only what may unlock this PR.
 *
 * Fail-closed: unless the gate state is `satisfied`, no kind counts as mounted,
 * so a stale, failing or hand-edited bundle can never unlock auto-merge.
 * Approval is recorded for the comment but never enables automation on its own
 * (see `verify/proof/gate.ts`).
 */
export async function loadProofEvidence(
  path?: string,
): Promise<ProofEvidenceInput | undefined> {
  if (!path) return undefined;
  const raw = await readJsonIfExists<Record<string, unknown>>(resolve(path));
  if (!raw) return undefined;
  const state = typeof raw.state === "string" ? raw.state : "";
  const humanApproved = raw.humanApproved === true;
  const satisfied = state === "satisfied" && Array.isArray(raw.satisfied)
    ? raw.satisfied.filter((kind): kind is string => typeof kind === "string")
    : [];
  return { satisfied, humanApproved };
}

function parsePerf(raw: unknown): PerformanceEvidence | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.performance && typeof obj.performance === "object") {
    return parsePerf(obj.performance);
  }
  if (typeof obj.measured !== "boolean") {
    if (obj.baseline && obj.current) {
      return {
        measured: true,
        baseline: obj.baseline as PerformanceEvidence["baseline"],
        current: obj.current as PerformanceEvidence["current"],
        thresholds: obj.thresholds as PerformanceEvidence["thresholds"],
      };
    }
    return null;
  }
  return raw as PerformanceEvidence;
}

interface EvidenceCliArgs {
  pr?: number;
  repo?: string;
  base: string;
  out: string;
  evidenceDir: string;
  checksJson?: string;
  perfJson?: string;
  uiJson?: string;
  reviewJson?: string;
  proofJson?: string;
  liveNextJson?: string;
  runUi: boolean;
  runChecks: boolean;
  buildGui: boolean;
  excludeChecks: string[];
  issues: string[];
  json: boolean;
}

function parseArgs(argv: string[]): EvidenceCliArgs {
  const args: EvidenceCliArgs = {
    base: "origin/main",
    out: "artifacts/pr-evidence.json",
    evidenceDir: "artifacts/pr-evidence",
    liveNextJson: "artifacts/live-next-evidence.json",
    runUi: true,
    runChecks: false,
    buildGui: false,
    excludeChecks: ["gate"],
    issues: [],
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case "--pr":
        args.pr = Number(argv[++i]);
        break;
      case "--repo":
        args.repo = argv[++i];
        break;
      case "--base":
        args.base = argv[++i];
        break;
      case "--out":
        args.out = argv[++i];
        break;
      case "--evidence-dir":
        args.evidenceDir = argv[++i];
        break;
      case "--checks-json":
        args.checksJson = argv[++i];
        break;
      case "--perf-json":
        args.perfJson = argv[++i];
        break;
      case "--ui-json":
        args.uiJson = argv[++i];
        break;
      case "--review-json":
        args.reviewJson = argv[++i];
        break;
      case "--proof-json":
        args.proofJson = argv[++i];
        break;
      case "--live-next-json":
        args.liveNextJson = argv[++i];
        break;
      case "--skip-ui":
        args.runUi = false;
        break;
      case "--run-checks":
        args.runChecks = true;
        break;
      case "--build-gui":
        args.buildGui = true;
        break;
      case "--exclude-check":
        args.excludeChecks.push(argv[++i]);
        break;
      case "--issue":
        args.issues.push(argv[++i]);
        break;
      case "--json":
        args.json = true;
        break;
      case "--help":
      case "-h":
        printEvidenceHelp();
        Deno.exit(0);
        break;
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }
  return args;
}

function printEvidenceHelp(): void {
  console.log(`PR Evidence Pack

Usage:
  deno task evidence [options]

Options:
  --pr <number>          Collect evidence for a GitHub PR (gh CLI)
  --repo <owner/name>    Repository for gh commands
  --base <ref>           Base ref for local diff (default: origin/main)
  --out <path>           Evidence JSON path (default: artifacts/pr-evidence.json)
  --evidence-dir <dir>   Also write artifacts/pr-evidence/pr-<n>.json
  --checks-json <path>   Reuse static/lint/unit/E2E results
  --perf-json <path>     Reuse performance baseline/current samples
  --ui-json <path>       Reuse a FeatureMap UI regression report
  --review-json <path>   Attach an R2 preview link (written by preview:r2)
  --proof-json <path>    Mount cross-machine evidence (gate written by evidence:verify)
  --live-next-json <path> Attach the kernel workbench JSON (evidence:live-next)
  --run-checks           Run fmt/lint/unit/static/invariant toolchains locally
  --skip-ui              Do not run the visual gate
  --build-gui            Build gui/dist when missing
  --exclude-check <name> Ignore a GitHub check when summarizing (repeatable)
  --issue <text>         Add a known unresolved issue (forces Tier 2)
  --json                 Print evidence JSON to stdout`);
}

function summarizeChecks(checks: ChecksEvidence): string {
  return (["static", "lint", "unit", "invariants", "e2e"] as const)
    .map((key) => `${key}=${checks[key]}`)
    .join(" ");
}

export async function main(argv: string[] = Deno.args): Promise<void> {
  const args = parseArgs(argv);
  const targetDir = resolve(Deno.cwd());
  const featureMap = await loadFeatureMap();

  let context: PrEvidenceContext;
  let files: ChangedFile[];
  if (args.pr !== undefined) {
    const fetched = await fetchPrContext(args.pr, args.repo);
    context = fetched.context;
    files = fetched.files;
    const head = await runCmd("git", ["rev-parse", "HEAD"], targetDir);
    if (head.ok) context.checkedOutSha = head.stdout.trim();
    const mismatch = headMismatchIssue(context);
    if (mismatch) args.issues.push(mismatch);
  } else {
    const local = await localContext(targetDir, args.base);
    context = local.context;
    files = local.files;
  }

  let checks: ChecksEvidence;
  let checksLoaded = false;
  if (args.checksJson) {
    const raw = await readJsonIfExists<unknown>(resolve(args.checksJson));
    const maybe = raw && typeof raw === "object"
      ? (raw as { checks?: ChecksEvidence }).checks ?? raw as ChecksEvidence
      : null;
    checks = maybe && typeof maybe === "object" && "static" in maybe
      ? maybe
      : emptyChecks("missing");
    checksLoaded = true;
  } else {
    checks = emptyChecks("missing");
  }

  if (args.pr !== undefined) {
    const githubChecks = await fetchGithubChecks(
      args.pr,
      args.excludeChecks,
      args.repo,
    );
    checks = checksLoaded ? refreshChecks(checks, githubChecks) : githubChecks;
    checksLoaded = true;
  }

  if (args.runChecks) {
    const localChecks = await collectLocalChecks(targetDir);
    checks = preferExecutedChecks(
      localChecks,
      mergeChecks(checks, localChecks),
    );
  }

  const perfRaw = args.perfJson
    ? await readJsonIfExists<unknown>(resolve(args.perfJson))
    : await readJsonIfExists<unknown>(
      join(targetDir, "artifacts", "perf.json"),
    );
  const perf = parsePerf(perfRaw);

  const touchesUiCandidate = files.some((f) => isUiFile(f.path, featureMap));

  let ui: UiRegressionReport | undefined;
  if (args.uiJson) {
    ui = (await readJsonIfExists<UiRegressionReport>(
      resolve(args.uiJson),
    )) ?? undefined;
  } else if (args.runUi && touchesUiCandidate) {
    ui = await runUiRegression({
      targetDir,
      outDir: join(targetDir, "artifacts", "ui-regression"),
      changedFiles: files.map((f) => f.path),
      buildGui: args.buildGui,
    });
  }

  const performance: PerformanceEvidence = perf ??
    (files.some((f) => isPerfSensitiveFile(f.path, featureMap))
      ? { measured: false, verdict: "unknown" }
      : { measured: false, verdict: "not-applicable" });

  const testWeakening = await collectTestWeakening(targetDir, args.base);
  const liveNext = args.liveNextJson
    ? await readJsonIfExists<LiveNextEvidence>(resolve(args.liveNextJson)) ??
      undefined
    : undefined;

  const evidence = buildPrEvidence({
    context,
    changedFiles: files,
    featureMap,
    checks,
    performance,
    ui,
    knownIssues: args.issues,
    review: await loadPreviewLink(args.reviewJson),
    testWeakening,
    proof: await loadProofEvidence(args.proofJson),
    liveNext,
  });

  const outPath = resolve(args.out);
  await Deno.mkdir(dirname(outPath), { recursive: true });
  await Deno.writeTextFile(outPath, JSON.stringify(evidence, null, 2) + "\n");

  if (evidence.context.prNumber !== undefined) {
    const dir = resolve(args.evidenceDir);
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      join(dir, `pr-${evidence.context.prNumber}.json`),
      JSON.stringify(evidence, null, 2) + "\n",
    );
  }

  if (args.json) {
    console.log(JSON.stringify(evidence, null, 2));
  } else {
    console.log("=== s3si.ts PR Evidence Pack ===");
    console.log(
      `PR:       ${
        evidence.context.prNumber ? `#${evidence.context.prNumber}` : "(local)"
      } ${evidence.context.title ?? ""}`,
    );
    console.log(`Head:     ${evidence.context.headSha.slice(0, 12)}`);
    console.log(
      `Changed:  ${files.length} files (${
        evidence.changes.touchesUi ? "UI" : "no UI"
      })`,
    );
    console.log(
      `Features: ${evidence.risk.affectedFeatures.join(", ") || "(none)"}`,
    );
    console.log(`Checks:   ${summarizeChecks(checks)}`);
    console.log(
      `Perf:     ${evidence.risk.performance.verdict}${
        evidence.risk.performance.regressions.length
          ? ` (${evidence.risk.performance.regressions.join("; ")})`
          : ""
      }`,
    );
    if (ui) {
      console.log(
        `UI gate:  ${ui.status.toUpperCase()}${
          ui.skippedReason ? ` — ${ui.skippedReason}` : ""
        }`,
      );
    }
    console.log(
      `Verdict:  Tier ${evidence.risk.tier} — autoMergeEligible=${evidence.risk.autoMergeEligible}`,
    );
    const proof = evidence.risk.proof;
    console.log(
      `Proof:    ${proof.boundary}${
        proof.required.length > 0
          ? ` required=${proof.required.join(",")} satisfied=${
            proof.satisfied.join(",") || "none"
          }`
          : ""
      }`,
    );
    if (testWeakening.findings.length > 0) {
      console.log(
        `Tests:    🔴 ${
          summarizeTestWeakening(testWeakening)
        } — manual review required`,
      );
    }
    for (const reason of evidence.risk.reasons) {
      console.log(`  - ${reason}`);
    }
    console.log(`Evidence: ${outPath}`);
  }
}

if (import.meta.main) {
  await main();
}
