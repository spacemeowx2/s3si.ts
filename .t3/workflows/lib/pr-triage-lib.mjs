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

const MODEL_WEIGHT_EXTS = [
  ".onnx",
  ".onnx.data",
  ".pt",
  ".pth",
  ".tflite",
  ".mlmodel",
];
const MODEL_WEIGHT_PREFIXES = [
  "video-analyzer/models_b4/",
  "video-analyzer/detect/models/",
  "video-analyzer/recognition/models/",
  "video-analyzer/recognition/gold/",
  "video-analyzer/temporal/models/",
];
const CONTRACT_EXACT = new Set([
  "src/iksmt.ts",
  "src/splatnet3.ts",
  "src/types.ts",
  "src/nsoAppVersion.ts",
]);
const CONTRACT_PREFIXES = ["src/exporters/", "share-receiver-worker/src/"];
const RELEASE_EXACT = new Set([
  "flake.nix",
  "flake.lock",
  "gui/CHANGELOG.md",
  "src/constant.ts",
]);
const PIPELINE_PREFIXES = [
  "video-analyzer/live_next/",
  "video-analyzer/schemas/",
  "video-analyzer/eval/",
  "video-analyzer/classifier/",
  "video-analyzer/detect/",
  "video-analyzer/recognition/",
  "video-analyzer/temporal/",
  "video-analyzer/models_b4/",
];

const under = (path, prefix) =>
  path === prefix.replace(/\/$/, "") || path.startsWith(prefix);

const isDocFile = (path) =>
  /(?:^|\/)README[^/]*\.md$/i.test(path) ||
  path.startsWith("docs/") ||
  /^(?:CHANGELOG|LICENSE|CONTRIBUTING)\.md$/i.test(path) ||
  /^gui\/(?:README|CHANGELOG)/i.test(path) ||
  /^video-analyzer\/README\.md$/i.test(path);

/**
 * Mirror of `verify/proof/boundary.ts` for the durable workflow, which cannot
 * import TypeScript. `verify/triage-workflow.test.ts` asserts parity on a
 * sample file list, so a rule added on one side without the other fails CI.
 */
export function proofRequirements(files) {
  const required = new Set();
  for (const raw of files ?? []) {
    const path = normalizePath(raw);
    if (!path) continue;
    if (isTestFile(path)) continue;
    if (
      under(path, "nix/") || RELEASE_EXACT.has(path)
    ) {
      required.add("release-audit");
      continue;
    }
    if (
      MODEL_WEIGHT_PREFIXES.some((prefix) => under(path, prefix)) ||
      MODEL_WEIGHT_EXTS.some((ext) => path.toLowerCase().endsWith(ext))
    ) {
      required.add("ab-eval");
      continue;
    }
    if (isUiFile(path)) {
      required.add("ui-review");
      continue;
    }
    if (isDocFile(path)) continue;
    if (PIPELINE_PREFIXES.some((prefix) => under(path, prefix))) {
      required.add("ab-eval");
      continue;
    }
    if (
      CONTRACT_EXACT.has(path) ||
      CONTRACT_PREFIXES.some((prefix) => under(path, prefix))
    ) {
      required.add("contract-audit");
    }
  }
  const order = ["ab-eval", "release-audit", "ui-review", "contract-audit"];
  const sorted = order.filter((kind) => required.has(kind));
  return {
    boundary: sorted.length > 0
      ? "requires-external-evidence"
      : "proven-internal",
    required: sorted,
  };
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

export function parseProofMarker(body, headSha) {
  const match = /<!-- s3si-proof:v1 (\{.*?\}) -->/.exec(String(body ?? ""));
  if (!match) {
    return {
      marker: false,
      unlocked: false,
      boundary: null,
      required: [],
      satisfied: [],
      head: "",
      stale: true,
      humanApproved: false,
    };
  }
  let data = {};
  try {
    data = JSON.parse(match[1]);
  } catch {
    return {
      marker: true,
      invalid: true,
      unlocked: false,
      boundary: null,
      required: [],
      satisfied: [],
      head: "",
      stale: true,
      humanApproved: false,
    };
  }
  const head = String(data.head_sha ?? "");
  return {
    marker: true,
    unlocked: data.unlocked === true,
    boundary: typeof data.boundary === "string" ? data.boundary : null,
    required: Array.isArray(data.required) ? data.required : [],
    satisfied: Array.isArray(data.satisfied) ? data.satisfied : [],
    head,
    stale: !(head !== "" && String(headSha ?? "").startsWith(head)),
    humanApproved: data.human_approved === true,
  };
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
    proof: parseProofMarker(body, headSha),
  };
}

const HOLD_LABELS = /^(?:hold|do-not-merge|needs-work|needs-ui-review)$/i;

/**
 * Proof-Carrying Merge: an external boundary is Tier 1 only when the sticky
 * comment carries a proof marker for this head saying `unlocked`, with the same
 * boundary the diff implies and every required kind satisfied. Missing marker,
 * stale head or a narrower required set keeps the PR in batch review.
 */
export function proofUnlocked(files, evidence) {
  const external = proofRequirements(files);
  if (external.boundary === "proven-internal") return true;
  const proof = evidence?.proof;
  if (!proof || proof.marker !== true) return false;
  if (proof.invalid === true) return false;
  if (proof.unlocked !== true) return false;
  if (proof.stale === true) return false;
  if (proof.boundary !== external.boundary) return false;
  return external.required.every((kind) =>
    proof.required.includes(kind) && proof.satisfied.includes(kind)
  );
}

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
      proofUnlocked(files, evidence) &&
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
  const external = proofRequirements(files);
  if (
    external.boundary === "requires-external-evidence" &&
    !proofUnlocked(files, evidence)
  ) {
    return `external boundary needs ${
      external.required.join(", ")
    } evidence on this head (deno task evidence:publish)`;
  }
  if (evidence.autoMerge === false) {
    return "evidence heading says auto-merge blocked";
  }
  if (!evidence.gatesGreen) return "E2E/perf/static evidence is not all green";
  return "Tier 1 preconditions not met";
}
