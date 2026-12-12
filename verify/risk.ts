import { basename } from "node:path";
import type { FeatureMap } from "./types.ts";
import { mapChangedFilesToFeatures } from "./worktree.ts";
import {
  summarizeTestWeakening,
  type TestWeakeningReport,
} from "./test-weakening.ts";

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
}

const UI_EXTENSIONS = [
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".html",
  ".htm",
  ".tsx",
  ".jsx",
  ".vue",
  ".svelte",
];

const UI_ROOT_EXTENSIONS = [
  ".tsx",
  ".jsx",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".sass",
  ".less",
];

const PERF_PREFIXES = [
  "src/",
  "share-receiver/",
  "video-analyzer/live_next/",
];

const PERF_EXACT = new Set([
  "s3si.ts",
  "initRank.ts",
  "deps.ts",
]);

/**
 * Governance red lines. A change here can weaken or rewrite the very gates
 * that decide whether a PR is safe to merge, so it always needs a human even
 * when every check is green.
 *
 * `.t3/` is included because the durable triage workflow is the auto-merge
 * policy itself: if it were Tier 1, the bot could approve its own new powers.
 */
const CORE_RISK_PREFIXES = [
  ".github/workflows/",
  ".t3/workflows/",
  "verify/",
];

const CORE_RISK_EXACT = new Set([
  "deno.json",
  "deno.lock",
  "AGENTS.md",
  "scripts/install-t3-workflows.ts",
  "scripts/pr-evidence-gate.ts",
  "scripts/r2-preview.ts",
  "scripts/batch-review-hub.ts",
  "video-analyzer/live_next/pipeline.ts",
  "video-analyzer/live_next/server.ts",
  "gui/main.go",
  "gui/core.go",
  "gui/service.go",
  "gui/live.go",
  "gui/runtime.go",
]);

export function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

function isTestFile(path: string): boolean {
  return /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.go$/i
    .test(path);
}

/**
 * A UI file is anything a person can see or the build that renders it:
 * GUI renderer/CSS/Go shell, overlay + companion pages, any HTML/CSS/JSX/TSX
 * page, and the executable FeatureMap that drives the visual gate.
 *
 * Deliberately over-inclusive: one CSS line is still a UI change, so Tier 2.
 */
export function isUiFile(
  path: string,
  featureMap?: FeatureMap,
): boolean {
  const norm = normalizePath(path);
  if (!norm) return false;
  if (isTestFile(norm)) return false;

  if (norm === "verify/feature-map.json") return true;
  if (norm.startsWith("gui/")) {
    if (isTestFile(norm)) return true;
    if (/^gui\/(?:README|CHANGELOG)/i.test(norm)) return false;
    if (/^gui\/(?:docs?|\.github)\//i.test(norm)) return false;
    return true;
  }

  // Anything that renders a page, styles a page, or lives in the live UI layer.
  if (UI_EXTENSIONS.some((ext) => norm.toLowerCase().endsWith(ext))) {
    return true;
  }

  const base = basename(norm).toLowerCase();
  if (/^overlay[^/]*\.(?:ts|js)$/.test(base)) return true;
  if (/^companion[^/]*\.(?:html?|tsx?|jsx?)$/.test(base)) return true;

  // FeatureMap-driven UI layer: owner paths of features that expose selectors,
  // but only files that can actually affect rendering.
  if (featureMap) {
    for (const feature of featureMap.features) {
      if (
        !feature.uiSelectors || Object.keys(feature.uiSelectors).length === 0
      ) {
        continue;
      }
      for (const owner of feature.ownerPaths) {
        const owned = owner.endsWith("/")
          ? norm.startsWith(owner)
          : norm === normalizePath(owner);
        if (
          owned &&
          UI_ROOT_EXTENSIONS.some((ext) => norm.toLowerCase().endsWith(ext)) &&
          !isTestFile(norm)
        ) {
          return true;
        }
      }
    }
  }

  return false;
}

export function isCoreRiskFile(path: string): boolean {
  const norm = normalizePath(path);
  if (!norm) return false;
  // Test-only edits under a governance directory change no gate behaviour;
  // they are unit tests, not the governance red line itself.
  if (isTestFile(norm)) return false;
  if (CORE_RISK_EXACT.has(norm)) return true;
  return CORE_RISK_PREFIXES.some((prefix) => norm.startsWith(prefix));
}

export function isPerfSensitiveFile(
  path: string,
  featureMap?: FeatureMap,
): boolean {
  const norm = normalizePath(path);
  if (!norm || isTestFile(norm)) return false;
  if (isUiFile(norm, featureMap)) return false;
  if (/(?:\.md|\.json|\.png|\.jpg|\.svg|\.yml|\.yaml)$/i.test(norm)) {
    return false;
  }
  if (PERF_EXACT.has(norm)) return true;
  return PERF_PREFIXES.some((prefix) => norm.startsWith(prefix));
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
