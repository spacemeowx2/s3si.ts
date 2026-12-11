// deno-lint-ignore-file no-undef
/**
 * Pure decision logic for `pr-triage-batch-review`.
 *
 * Kept dependency-free so the installed workflow under `~/.t3/workflows` can
 * import it directly, and so `deno task verify:self` can test the exact code
 * the running bot uses (see `verify/triage-workflow.test.ts`).
 *
 * The Tier boundary here must mirror `verify/risk.ts`:
 * - any UI file (even one CSS line) -> Tier 2;
 * - core algorithm / governance red lines -> Tier 2;
 * - tests-only changes are unit tests, not governance;
 * - every non-macOS gate green, no perf regression, no known issue -> Tier 1.
 */

const MACOS_CHECK = /macos-(?:latest|\d+)/i;

const UI_FILE =
  /(^gui\/|^verify\/feature-map\.json$|\.(?:html?|css|scss|sass|less|tsx|jsx|vue|svelte|astro)$)/i;
const UI_EXEMPT =
  /(?:^gui\/(?:README|CHANGELOG)|^gui\/(?:docs?|\.github)\/|\.(?:test|spec)\.[cm]?[jt]sx?$)/i;
const TEST_FILE =
  /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.go$/i;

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

export function normalizePath(path) {
  return String(path ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
}

export function isTestFile(path) {
  return TEST_FILE.test(normalizePath(path));
}

export function isUiFile(path) {
  const norm = normalizePath(path);
  if (!norm) return false;
  if (isTestFile(norm)) return false;

  if (norm === "verify/feature-map.json") return true;
  if (norm.startsWith("gui/")) {
    if (/^gui\/(?:README|CHANGELOG)/i.test(norm)) return false;
    if (/^gui\/(?:docs?|\.github)\//i.test(norm)) return false;
    return true;
  }

  if (UI_FILE.test(norm) && !UI_EXEMPT.test(norm)) return true;

  const base = norm.split("/").pop().toLowerCase();
  if (/^overlay[^/]*\.(?:ts|js)$/.test(base)) return true;
  if (/^companion[^/]*\.(?:html?|tsx?|jsx?)$/.test(base)) return true;
  return false;
}

export function isCoreRiskFile(path) {
  const norm = normalizePath(path);
  if (!norm) return false;
  if (isTestFile(norm)) return false;
  if (CORE_RISK_EXACT.has(norm)) return true;
  return CORE_RISK_PREFIXES.some((prefix) => norm.startsWith(prefix));
}

export function isMacosCheck(name) {
  return MACOS_CHECK.test(String(name ?? ""));
}

/**
 * macOS runners are scarce/queued. They never run on PRs (see ci.yaml), but a
 * stale rollup can still contain one from an older workflow version, so keep
 * them out of the T3 verdict. Linux/Windows, check, E2E and evidence decide.
 */
export function latestChecks(rollup) {
  const byName = new Map();
  for (const check of rollup ?? []) {
    const name = check.name ?? check.context ?? check.workflowName ?? "check";
    if (isMacosCheck(name)) continue;
    const states = byName.get(name) ?? [];
    states.push({
      conclusion: String(check.conclusion ?? "").toUpperCase(),
      state: String(check.state ?? "").toUpperCase(),
      status: String(check.status ?? "").toUpperCase(),
    });
    byName.set(name, states);
  }
  const failing = [];
  const pending = [];
  const cancelled = [];
  for (const [name, states] of byName) {
    const hardFail = states.some((check) =>
      ["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]
        .includes(check.conclusion) ||
      ["FAILURE", "ERROR"].includes(check.state)
    );
    const waiting = states.some((check) =>
      ["IN_PROGRESS", "QUEUED", "PENDING", "WAITING", "REQUESTED"]
        .includes(check.status) || check.state === "PENDING"
    );
    const succeeded = states.some((check) =>
      check.conclusion === "SUCCESS" || check.conclusion === "NEUTRAL" ||
      check.conclusion === "SKIPPED" || check.state === "SUCCESS"
    );
    if (hardFail) failing.push(name);
    else if (waiting) pending.push(name);
    else if (!succeeded) cancelled.push(name);
  }
  return {
    total: byName.size,
    failing,
    pending,
    cancelled,
    green: byName.size > 0 && failing.length === 0 && pending.length === 0 &&
      cancelled.length === 0,
  };
}

function gateState(value) {
  const text = String(value ?? "").toLowerCase();
  if (text.includes("fail")) return "fail";
  // `unmeasured` is only safe when the comment renders it as `n/a` (no
  // perf-sensitive files); otherwise it must not count as green.
  if (text.includes("pending") || text.includes("unmeasured")) return "pending";
  if (
    text.includes("n/a") || text.includes("skipped") ||
    text.includes("missing")
  ) {
    return "n/a";
  }
  if (text.includes("pass")) return "pass";
  return "unknown";
}

export function parseEvidence(body, headSha) {
  if (!body || !body.includes("<!-- s3si-pr-evidence -->")) return null;
  const tier = Number(/Tier\s+(\d)/i.exec(body)?.[1] ?? NaN);
  const ui = (/\*\*UI\*\*\s*(yes|no)/i.exec(body)?.[1] ?? "").toLowerCase();
  const head = /\*\*Head\*\*\s+`([0-9a-f]{7,40})`/i.exec(body)?.[1] ?? "";
  const r2 = /(https?:\/\/[^)\s]+r2\.dev[^)\s]*)/i.exec(body)?.[1] ?? null;
  const autoMerge = /auto-merge\s+(eligible|blocked)/i.exec(body)?.[1]
    ?.toLowerCase() ?? null;
  const gates = {};
  for (
    const match of body.matchAll(
      /^\|\s*(static|lint|unit|invariants|E2E|performance|visual)\s*\|\s*([^|]+)\|/gmi,
    )
  ) {
    gates[match[1].toLowerCase()] = gateState(match[2]);
  }
  const why = [];
  const whyAt = body.indexOf("**Why not auto-merge**");
  if (whyAt >= 0) {
    for (const line of body.slice(whyAt).split("\n").slice(1)) {
      if (line.startsWith("###") || line.startsWith("**")) break;
      if (line.trim().startsWith("- ")) why.push(line.trim().slice(2));
    }
  }
  const gatesGreen = ["static", "lint", "unit", "invariants", "e2e"]
    .every((key) => gates[key] === "pass") &&
    ["pass", "n/a"].includes(gates.performance) &&
    ["pass", "n/a"].includes(gates.visual);
  return {
    tier: Number.isFinite(tier) ? tier : null,
    ui: ui === "yes" ? true : ui === "no" ? false : null,
    autoMerge: autoMerge === "eligible"
      ? true
      : autoMerge === "blocked"
      ? false
      : null,
    head,
    r2,
    gates,
    gatesGreen,
    why,
    stale: head !== "" && !String(headSha ?? "").startsWith(head),
  };
}

const HOLD_LABELS = /^(?:hold|do-not-merge|needs-work|needs-ui-review)$/i;

export function tier1Eligible(pr, files, evidence) {
  const reviewDecision = String(pr.reviewDecision ?? "").toUpperCase();
  const holdLabel = (pr.labels ?? []).some((label) =>
    HOLD_LABELS.test(String(label))
  );
  return Boolean(
    evidence &&
      evidence.tier === 1 &&
      evidence.ui === false &&
      // Fall back to the gate table for comments written before the heading
      // exposed auto-merge state, but never override an explicit "blocked".
      evidence.autoMerge !== false &&
      evidence.stale === false &&
      evidence.gatesGreen &&
      evidence.head !== "" &&
      String(pr.headRefOid ?? "").startsWith(evidence.head) &&
      pr.checks.green &&
      pr.mergeable === "MERGEABLE" &&
      !pr.isDraft &&
      reviewDecision !== "CHANGES_REQUESTED" &&
      !holdLabel &&
      files.length > 0 &&
      !files.some(isUiFile) &&
      !files.some(isCoreRiskFile) &&
      evidence.why.length === 0,
  );
}

export function tier2Reason(files, evidence) {
  if (!evidence) return "missing PR Evidence comment (no E2E/perf/UI evidence)";
  if (evidence.stale) return "PR Evidence is stale for the current head";
  if (evidence.tier !== 1) {
    return evidence.why.length > 0
      ? evidence.why.slice(0, 3).join("; ")
      : "Tier 2 evidence";
  }
  if (evidence.ui !== false || files.some(isUiFile)) {
    return "UI change (forced human review)";
  }
  const coreRisk = files.filter(isCoreRiskFile);
  if (coreRisk.length > 0) {
    return `Core architecture/governance risk: ${
      coreRisk.slice(0, 3).join(", ")
    }`;
  }
  if (evidence.autoMerge === false) {
    return "evidence heading says auto-merge blocked";
  }
  if (!evidence.gatesGreen) return "E2E/perf/static evidence is not all green";
  return "Tier 1 preconditions not met";
}
