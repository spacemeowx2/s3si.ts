import {
  isCoreRiskFile,
  isPerfSensitiveFile,
  isUiFile,
  normalizePath,
} from "./classification.ts";
import { type BoundaryReport, classifyBoundary } from "./proof/boundary.ts";
import {
  type BoundaryClass,
  isProofKind,
  type ProofKind,
} from "./proof/types.ts";
import type { FeatureMap } from "./types.ts";
import { mapChangedFilesToFeatures } from "./worktree.ts";
import {
  summarizeTestWeakening,
  type TestWeakeningReport,
} from "./test-weakening.ts";

/**
 * File-class predicates live in `verify/classification.ts` (shared with the
 * proof boundary classifier without an import cycle); re-exported here so
 * every existing import path keeps working.
 */
export {
  isCoreRiskFile,
  isPerfSensitiveFile,
  isTestFile,
  isUiFile,
  normalizePath,
} from "./classification.ts";

export type CheckState =
  | "pass"
  | "fail"
  | "warn"
  | "skip"
  | "pending"
  | "missing";

export interface CheckItem {
  id: string;
  status: CheckState;
  detail?: string;
}

export interface ChecksEvidence {
  static: CheckState;
  lint: CheckState;
  unit: CheckState;
  invariants: CheckState;
  e2e: CheckState;
  items?: CheckItem[];
}

export interface PerfSample {
  durationMs?: number;
  memoryMb?: number;
  binaryBytes?: number;
  frames?: number;
  perFrameMs?: number;
}

export interface PerformanceEvidence {
  measured: boolean;
  verdict?: "pass" | "fail" | "unknown" | "not-applicable";
  baseline?: PerfSample;
  current?: PerfSample;
  thresholds?: {
    durationPct?: number;
    memoryPct?: number;
    binaryPct?: number;
  };
  regressions?: string[];
  notes?: string;
}

export interface ChangedFile {
  path: string;
  additions?: number;
  deletions?: number;
  changeType?: string;
}

export type UiGateState = "pass" | "fail" | "missing" | "skipped";

export interface RiskInput {
  changedFiles: Array<ChangedFile | string>;
  featureMap: FeatureMap;
  checks: ChecksEvidence;
  performance: PerformanceEvidence;
  uiGate?: UiGateState;
  knownIssues?: string[];
  /**
   * Test-Weakening Guard findings for `origin/main...HEAD`.  Any finding is a
   * manual-review signal: deleting an assertion or shrinking a stimulus makes
   * a green suite less meaningful, so it can never be Tier 1.
   */
  testWeakening?: TestWeakeningReport;
  /**
   * Structured external evidence mounted on the PR head (`evidence:verify`
   * output). Absent means nothing is mounted, which is exactly the fail-closed
   * default for an external boundary.
   */
  proof?: ProofEvidenceInput;
  /** Current PR head, used only in human-facing reason strings. */
  headSha?: string;
}

export interface RiskAssessment {
  tier: 1 | 2;
  autoMergeEligible: boolean;
  reasons: string[];
  touchesUi: boolean;
  uiFiles: string[];
  uiFeatures: string[];
  perfSensitiveFiles: string[];
  affectedFeatures: string[];
  checks: ChecksEvidence;
  performance: {
    verdict: "pass" | "fail" | "unknown" | "not-applicable";
    regressions: string[];
    measured: boolean;
  };
  coreRiskFiles: string[];
  /** Proof-Carrying Merge boundary + mounted evidence. */
  proof: ProofStatus;
}

/**
 * Evidence kinds mounted on the current head, as parsed by the evidence bus.
 *
 * Only `satisfied` is read, and only for kinds this classifier derives itself:
 * the boundary is always recomputed from the changed files, so a stale or
 * hand-written JSON bundle cannot declare a PR "internal" or unlock a kind it
 * never required.
 */
export interface ProofEvidenceInput {
  satisfied?: string[];
  humanApproved?: boolean;
}

export interface ProofStatus {
  boundary: BoundaryClass;
  required: ProofKind[];
  satisfied: ProofKind[];
  missing: ProofKind[];
  humanApproved: boolean;
  /** True when every required kind passed on this head (vacuously for internal). */
  unlocked: boolean;
  unlockedBy: "evidence" | "human-approval" | null;
  /** `required kind -> files that demanded it`, for the PR comment. */
  filesByKind: Record<string, string[]>;
}

function uiFeatureIds(
  uiFiles: string[],
  featureMap: FeatureMap,
): string[] {
  const ids = new Set<string>();
  for (const file of uiFiles) {
    const norm = normalizePath(file);
    for (const feature of featureMap.features) {
      const isUiFeature = feature.id.startsWith("gui.") ||
        (feature.uiSelectors !== undefined &&
          Object.keys(feature.uiSelectors).length > 0);
      if (!isUiFeature) continue;
      for (const owner of feature.ownerPaths) {
        const owned = owner.endsWith("/")
          ? norm.startsWith(owner)
          : norm === normalizePath(owner);
        if (owned) ids.add(feature.id);
      }
      // A page/component can be shared across UI features (e.g. the OBS
      // overlay is referenced by both live-server and live-layout).
      if (
        /(?:^|\/)(?:overlay|companion)[^/]*\.(?:html?|tsx?|jsx?|css)$/i
          .test(norm)
      ) {
        ids.add(feature.id);
      }
    }
  }
  return Array.from(ids).sort();
}

export function evaluatePerformance(
  perf: PerformanceEvidence,
): {
  verdict: "pass" | "fail" | "unknown" | "not-applicable";
  regressions: string[];
  measured: boolean;
} {
  const regressions = [...(perf.regressions ?? [])];
  if (!perf.measured) {
    return {
      verdict: perf.verdict === "not-applicable" ? "not-applicable" : "unknown",
      regressions,
      measured: false,
    };
  }
  if (perf.verdict === "fail") {
    return { verdict: "fail", regressions, measured: true };
  }
  if (perf.verdict === "not-applicable") {
    return { verdict: "not-applicable", regressions, measured: true };
  }

  const baseline = perf.baseline;
  const current = perf.current;
  if (!baseline || !current) {
    return {
      verdict: "unknown",
      regressions: regressions.length ? regressions : [
        "performance evidence is measured but baseline/current samples are missing",
      ],
      measured: false,
    };
  }

  const thresholds = {
    durationPct: perf.thresholds?.durationPct ?? 5,
    memoryPct: perf.thresholds?.memoryPct ?? 10,
    binaryPct: perf.thresholds?.binaryPct ?? 2,
  };
  const compare = (
    metric: keyof PerfSample,
    label: string,
    limitPct: number,
  ) => {
    const before = baseline[metric];
    const after = current[metric];
    if (
      typeof before !== "number" || typeof after !== "number" || before <= 0
    ) {
      return;
    }
    const deltaPct = ((after - before) / before) * 100;
    if (deltaPct > limitPct) {
      regressions.push(
        `${label} regressed ${
          deltaPct.toFixed(1)
        }% (${before} -> ${after}, limit ${limitPct}%)`,
      );
    }
  };
  compare("durationMs", "duration", thresholds.durationPct);
  compare("memoryMb", "memory", thresholds.memoryPct);
  compare("binaryBytes", "binary size", thresholds.binaryPct);

  return {
    verdict: regressions.length > 0 ? "fail" : "pass",
    regressions,
    measured: true,
  };
}

const CHECK_LABELS: Array<[keyof ChecksEvidence, string]> = [
  ["static", "static checks"],
  ["lint", "lint/format"],
  ["unit", "unit tests"],
  ["invariants", "invariant checks"],
  ["e2e", "E2E"],
];

/**
 * Single source of truth for the Tier 1 boundary.
 *
 * Tier 1 requires ALL of: zero UI change, no performance regression, every
 * static/lint/unit/invariant check green with no open warnings, and E2E green.
 * Everything else is Tier 2 and must pass through the batch review hub.
 */
export function classifyRisk(input: RiskInput): RiskAssessment {
  const files = input.changedFiles.map((f) =>
    typeof f === "string" ? normalizePath(f) : normalizePath(f.path)
  ).filter(Boolean);

  const uiFiles = files.filter((f) => isUiFile(f, input.featureMap));
  const touchesUi = uiFiles.length > 0;
  const coreRiskFiles = files.filter(isCoreRiskFile);
  const perfSensitiveFiles = files.filter((f) =>
    isPerfSensitiveFile(f, input.featureMap)
  );
  const affectedFeatures = mapChangedFilesToFeatures(files, input.featureMap);
  const uiFeatures = uiFeatureIds(uiFiles, input.featureMap);
  const perf = evaluatePerformance(input.performance);

  // The boundary is always derived from the diff, never from the evidence JSON:
  // an externally supplied "internal" claim must not weaken the gate.
  const boundary: BoundaryReport = classifyBoundary(files, input.featureMap);
  const mounted = (input.proof?.satisfied ?? []).filter(isProofKind);
  const required = boundary.required;
  const satisfied = required.filter((kind) => mounted.includes(kind));
  const missing = required.filter((kind) => !satisfied.includes(kind));
  const humanApproved = input.proof?.humanApproved === true;
  const proof: ProofStatus = {
    boundary: boundary.boundary,
    required,
    satisfied,
    missing,
    humanApproved,
    unlocked: missing.length === 0,
    unlockedBy: required.length === 0
      ? null
      : missing.length === 0
      ? "evidence"
      : humanApproved
      ? "human-approval"
      : null,
    filesByKind: boundary.byKind,
  };

  const reasons: string[] = [];
  if (touchesUi) {
    reasons.push(
      `UI change: ${uiFiles.length} file(s) touched — ${
        uiFiles.slice(0, 5).join(", ")
      }` +
        (uiFiles.length > 5 ? ` (+${uiFiles.length - 5} more)` : ""),
    );
  }
  if (coreRiskFiles.length > 0) {
    reasons.push(
      `Core architecture/governance risk: ${
        coreRiskFiles.slice(0, 5).join(", ")
      }`,
    );
  }
  if (perf.verdict === "fail") {
    reasons.push(
      `Performance regression: ${
        perf.regressions.join("; ") || "threshold exceeded"
      }`,
    );
  } else if (perf.verdict === "unknown" && perfSensitiveFiles.length > 0) {
    reasons.push(
      `Missing performance evidence for ${perfSensitiveFiles.length} performance-sensitive file(s)`,
    );
  }

  const failingChecks = CHECK_LABELS.filter(([key]) =>
    input.checks[key] !== "pass"
  );
  for (const [key, label] of failingChecks) {
    const state = input.checks[key];
    reasons.push(
      state === "missing"
        ? `Missing ${label} evidence`
        : `${label} not green (${state})`,
    );
  }
  if (input.uiGate === "fail") {
    reasons.push("UI visual regression gate is red");
  } else if (input.uiGate === "missing" && touchesUi) {
    reasons.push("UI change has no visual regression evidence");
  }

  for (const issue of input.knownIssues ?? []) {
    if (issue.trim()) reasons.push(`Known issue: ${issue.trim()}`);
  }

  if (
    boundary.boundary === "requires-external-evidence" && missing.length > 0
  ) {
    const head = input.headSha ? ` on head ${input.headSha.slice(0, 12)}` : "";
    const files = missing.flatMap((kind) => boundary.byKind[kind] ?? []);
    const examples = files.slice(0, 3).join(", ") +
      (files.length > 3 ? ` (+${files.length - 3} more)` : "");
    if (humanApproved) {
      reasons.push(
        `External boundary approved by a human${head}: ${
          missing.join(", ")
        } evidence is not mounted, so this PR must be merged manually — auto-merge stays off.`,
      );
    } else {
      reasons.push(
        `Requires external evidence${head}: ${missing.join(", ")}${
          examples ? ` (affected: ${examples})` : ""
        }. Publish a pass block with \`deno task evidence:publish\`.`,
      );
    }
  }

  const weakening = input.testWeakening;
  if (weakening && weakening.findings.length > 0) {
    const examples = weakening.findings.slice(0, 3).map((finding) =>
      finding.message
    );
    reasons.push(
      `Test weakening: ${summarizeTestWeakening(weakening)} — ${
        examples.join("; ")
      }${weakening.findings.length > 3 ? "; …" : ""}`,
    );
  }

  const allChecksGreen = CHECK_LABELS.every(([key]) =>
    input.checks[key] === "pass"
  );
  const tier: 1 | 2 = reasons.length === 0 ? 1 : 2;
  const autoMergeEligible = tier === 1 &&
    !touchesUi &&
    !coreRiskFiles.length &&
    proof.unlocked &&
    (perf.verdict === "pass" || perf.verdict === "not-applicable") &&
    allChecksGreen &&
    input.checks.e2e === "pass" &&
    (input.uiGate === undefined || input.uiGate === "pass" ||
      input.uiGate === "skipped" ||
      (input.uiGate === "missing" && !touchesUi)) &&
    (input.knownIssues ?? []).length === 0;

  return {
    tier,
    autoMergeEligible,
    reasons,
    touchesUi,
    uiFiles,
    uiFeatures,
    perfSensitiveFiles,
    affectedFeatures,
    checks: input.checks,
    performance: perf,
    coreRiskFiles,
    proof,
  };
}

export function emptyChecks(state: CheckState = "missing"): ChecksEvidence {
  return {
    static: state,
    lint: state,
    unit: state,
    invariants: state,
    e2e: state,
    items: [],
  };
}
