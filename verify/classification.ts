import { basename } from "node:path";
import type { FeatureMap } from "./types.ts";

/**
 * File-class predicates shared by the risk classifier and the proof boundary
 * classifier.
 *
 * They live in their own module so `verify/risk.ts` and `verify/proof/*` can
 * both import them without an import cycle. `verify/risk.ts` re-exports every
 * symbol here, so existing call sites keep working unchanged; the T3 mirror in
 * `.t3/workflows/lib/pr-triage-lib.mjs` is kept in parity by
 * `verify/triage-workflow.test.ts`.
 */

export const UI_EXTENSIONS = [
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
  "scripts/pr-evidence-bus.ts",
  "scripts/r2-preview.ts",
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

export function isTestFile(path: string): boolean {
  return /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.go$/i
    .test(normalizePath(path));
}

/**
 * A UI file is anything a person can see or the build that renders it:
 * GUI renderer/CSS/Go shell, overlay + companion pages, any HTML/CSS/JSX/TSX
 * page, and FeatureMap owner paths that expose selectors.
 *
 * Deliberately over-inclusive: one CSS line is still a UI change, so Tier 2.
 * `verify/feature-map.json` itself is not UI: it is a governance/config file
 * under `verify/`, and editing its metadata renders nothing.
 */
export function isUiFile(
  path: string,
  featureMap?: FeatureMap,
): boolean {
  const norm = normalizePath(path);
  if (!norm) return false;
  if (isTestFile(norm)) return false;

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
