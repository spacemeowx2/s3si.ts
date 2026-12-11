/**
 * Single-PR interactive review page ("Lauren Tan" style: the reviewer should
 * understand in 30 seconds what changed behaviourally, which boundaries moved,
 * and whether anything regressed — without reading the raw diff).
 *
 * Input is the same `PrEvidence` bundle the hub and the PR comment consume, so
 * the three surfaces can never disagree. Output is a self-contained HTML file
 * (plus PNG sidecars) that is uploaded next to its screenshots on R2.
 */
import type {
  ChangedFile,
  ChecksEvidence,
  PerformanceEvidence,
} from "./risk.ts";
import type { PrEvidence } from "./pr-evidence.ts";
import type { FeatureEntry, FeatureMap } from "./types.ts";
import {
  aggregateChecks,
  categoryOf,
  checkLight,
  COMPARE_CSS,
  CompareShot,
  escapeHtml,
  exceedsNoiseFloor,
  formatBytes,
  formatPercent,
  GATE_LABELS,
  localReproCommand,
  normalizePath,
  pill,
  PREVIEW_RETENTION_DAYS,
  renderCompareFigure,
  shortSha,
  signedPercent,
  statusTone,
} from "./review-shared.ts";

export interface ReviewPageShot extends CompareShot {
  featureId?: string;
  changed: boolean;
  before?: string;
  after?: string;
  diff?: string;
}

export interface ReviewPageGroup {
  name: string;
  files: ChangedFile[];
  additions: number;
  deletions: number;
}

export interface ReviewPageFeature {
  id: string;
  title: string;
  userFacingName: string;
  files: ChangedFile[];
  additions: number;
  deletions: number;
  invariants: string[];
}

export interface ReviewPagePerfRow {
  label: string;
  unit: string;
  before?: number;
  after?: number;
  deltaPct?: number;
  lowerIsBetter: boolean;
}

export interface ReviewPageModel {
  prNumber?: number;
  title: string;
  url?: string;
  author?: string;
  repo?: string;
  headBranch?: string;
  baseBranch?: string;
  headSha: string;
  baseSha?: string;
  tier: 1 | 2;
  autoMergeEligible: boolean;
  reasons: string[];
  gates: Array<{ label: string; state: string }>;
  checks: ChecksEvidence;
  uiGate: string;
  touchesUi: boolean;
  perf: {
    measured: boolean;
    verdict: string;
    rows: ReviewPagePerfRow[];
    regressions: string[];
    notes?: string;
  };
  features: string[];
  uiFeatures: string[];
  groups: ReviewPageGroup[];
  featureGroups: ReviewPageFeature[];
  tests: ChangedFile[];
  invariants: Array<{ id: string; status: string; detail?: string }>;
  shots: ReviewPageShot[];
  changedShots: ReviewPageShot[];
  unchangedShots: ReviewPageShot[];
  narrative: string[];
  generatedAt: string;
  expiresAt: string;
  pageUrl?: string;
  localRepro: string;
  knownIssues: string[];
}

export interface BuildReviewPageInput {
  evidence: PrEvidence;
  featureMap?: FeatureMap;
  /** Public asset URLs keyed `<scenarioId>:<before|after|diff>`. */
  assets?: Record<string, string>;
  /** Public URL of this page once uploaded. */
  pageUrl?: string;
  generatedAt?: string;
  /** Defaults to generatedAt + 30 days (matches the R2 lifecycle rule). */
  expiresAt?: string;
}

function slugify(value: string): string {
  return String(value ?? "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase() || "scenario";
}

export function shotAssetName(scenarioId: string, kind: string): string {
  return `${slugify(scenarioId)}-${kind}.png`;
}

export function buildPerfRows(perf: PerformanceEvidence): ReviewPagePerfRow[] {
  if (!perf.measured || !perf.baseline || !perf.current) return [];
  const before = perf.baseline;
  const after = perf.current;
  const delta = (a?: number, b?: number) => {
    if (typeof a !== "number" || typeof b !== "number" || a <= 0) {
      return undefined;
    }
    return ((b - a) / a) * 100;
  };
  const frameBefore = before.perFrameMs ??
    (before.durationMs !== undefined ? before.durationMs / 3000 : undefined);
  const frameAfter = after.perFrameMs ??
    (after.durationMs !== undefined ? after.durationMs / 3000 : undefined);
  const rows: ReviewPagePerfRow[] = [
    {
      label: "frame time",
      unit: "ms/frame",
      before: frameBefore,
      after: frameAfter,
      deltaPct: delta(frameBefore, frameAfter),
      lowerIsBetter: true,
    },
    {
      label: "RSS",
      unit: "MB",
      before: before.memoryMb,
      after: after.memoryMb,
      deltaPct: delta(before.memoryMb, after.memoryMb),
      lowerIsBetter: true,
    },
    {
      label: "bundle size",
      unit: "bytes",
      before: before.binaryBytes,
      after: after.binaryBytes,
      deltaPct: delta(before.binaryBytes, after.binaryBytes),
      lowerIsBetter: true,
    },
  ];
  return rows.filter((row) =>
    row.before !== undefined || row.after !== undefined
  );
}

function featureGroupsFor(
  files: ChangedFile[],
  featureMap?: FeatureMap,
): ReviewPageFeature[] {
  if (!featureMap) return [];
  const groups = new Map<string, ReviewPageFeature>();
  for (const file of files) {
    const norm = normalizePath(file.path);
    for (const feature of featureMap.features as FeatureEntry[]) {
      const owned = feature.ownerPaths.some((owner) =>
        owner.endsWith("/")
          ? norm.startsWith(normalizePath(owner))
          : norm === normalizePath(owner)
      );
      if (!owned) continue;
      const group = groups.get(feature.id) ?? {
        id: feature.id,
        title: feature.title,
        userFacingName: feature.userFacingName ?? feature.title,
        files: [],
        additions: 0,
        deletions: 0,
        invariants: feature.invariants ?? [],
      };
      if (!group.files.some((f) => f.path === file.path)) {
        group.files.push(file);
        group.additions += file.additions ?? 0;
        group.deletions += file.deletions ?? 0;
      }
      groups.set(feature.id, group);
    }
  }
  return Array.from(groups.values()).sort((a, b) =>
    b.files.length - a.files.length
  );
}

function groupByCategory(files: ChangedFile[]): ReviewPageGroup[] {
  const groups = new Map<string, ReviewPageGroup>();
  for (const file of files) {
    const name = categoryOf(file.path);
    const group = groups.get(name) ??
      { name, files: [], additions: 0, deletions: 0 };
    group.files.push(file);
    group.additions += file.additions ?? 0;
    group.deletions += file.deletions ?? 0;
    groups.set(name, group);
  }
  return Array.from(groups.values()).sort((a, b) =>
    (b.additions + b.deletions) - (a.additions + a.deletions)
  );
}

export function isTestPath(path: string): boolean {
  const norm = normalizePath(path);
  return /(?:^|\/)(?:test|tests|__tests__)\//.test(norm) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(norm) ||
    /_test\.go$/i.test(norm);
}

export function buildReviewPageModel(
  input: BuildReviewPageInput,
): ReviewPageModel {
  const evidence = input.evidence;
  const generatedAt = input.generatedAt ?? evidence.generatedAt;
  const expiresAt = input.expiresAt ??
    new Date(Date.parse(generatedAt) + PREVIEW_RETENTION_DAYS * 86_400_000)
      .toISOString();
  const assets = input.assets ?? {};

  const shots: ReviewPageShot[] = evidence.screenshots.map((shot) => {
    const newlyAdded = Boolean(shot.afterPath && !shot.beforePath);
    const changed = newlyAdded || shot.status === "fail" ||
      exceedsNoiseFloor(shot.diffRatio, shot.threshold);
    return {
      id: shot.scenarioId,
      title: shot.title,
      status: shot.status,
      diffRatio: shot.diffRatio,
      threshold: shot.threshold,
      changed,
      before: assets[`${shot.scenarioId}:before`],
      after: assets[`${shot.scenarioId}:after`],
      diff: assets[`${shot.scenarioId}:diff`],
    };
  });

  const changedShots = shots.filter((shot) => shot.changed);
  const unchangedShots = shots.filter((shot) => !shot.changed);

  const gates = GATE_LABELS.map(([key, label]) => ({
    label,
    state: evidence.checks[key] as string,
  }));
  gates.push({
    label: "performance",
    state: evidence.risk.performance.measured
      ? evidence.risk.performance.verdict ?? "unknown"
      : "unmeasured",
  });
  gates.push({ label: "visual", state: evidence.uiGate });

  const tests = evidence.changes.files.filter((f) => isTestPath(f.path));
  const invariants = (evidence.checks.items ?? [])
    .filter((item) => /^INV-/.test(item.id))
    .map((item) => ({
      id: item.id,
      status: item.status as string,
      detail: item.detail,
    }));

  const perf = {
    measured: evidence.risk.performance.measured,
    verdict: evidence.risk.performance.verdict ?? "unknown",
    rows: buildPerfRows(evidence.performance),
    regressions: evidence.risk.performance.regressions ?? [],
    notes: evidence.performance.notes,
  };

  const files = evidence.changes.files;
  const totalAdds = files.reduce((sum, f) => sum + (f.additions ?? 0), 0);
  const totalDels = files.reduce((sum, f) => sum + (f.deletions ?? 0), 0);
  const groups = groupByCategory(files);
  const featureGroups = featureGroupsFor(files, input.featureMap);

  const narrative: string[] = [];
  narrative.push(
    `${files.length} file(s) changed (+${totalAdds} / −${totalDels}) across ${
      groups.map((g) => g.name).join(", ") || "no domain"
    }.`,
  );
  if (evidence.changes.touchesUi) {
    const worst = changedShots
      .map((shot) => shot.diffRatio ?? 0)
      .sort((a, b) => b - a)[0];
    narrative.push(
      changedShots.length > 0
        ? `UI: ${changedShots.length} of ${shots.length} captured scenario(s) changed pixels (worst ${
          formatPercent(worst)
        }). Review the slider panes first.`
        : `UI files changed but no captured scenario changed pixels beyond the anti-aliasing noise floor.`,
    );
  } else {
    narrative.push(
      "No UI-rendering file changed, so the visual gate was not the deciding factor.",
    );
  }
  if (perf.rows.length > 0) {
    const frame = perf.rows[0];
    narrative.push(
      `Perf: ${perf.verdict}${
        frame.after !== undefined
          ? ` — frame ${frame.before?.toFixed(2)} → ${
            frame.after.toFixed(2)
          } ${frame.unit} (${signedPercent(frame.deltaPct)})`
          : ""
      }.`,
    );
  } else {
    narrative.push(
      `Perf: ${perf.verdict} (no measured sample in this bundle).`,
    );
  }
  const failingGates = gates.filter((gate) => statusTone(gate.state) === "fail")
    .map((gate) => gate.label);
  narrative.push(
    failingGates.length > 0
      ? `Red gates: ${failingGates.join(", ")}.`
      : `All gates reported: ${
        gates.map((g) => `${g.label}=${g.state}`).join(" ")
      }.`,
  );
  if (tests.length > 0) {
    narrative.push(
      `Tests: ${tests.length} test file(s) touched${
        invariants.length > 0
          ? `; ${invariants.length} model invariant(s) checked`
          : ""
      }.`,
    );
  }

  return {
    prNumber: evidence.context.prNumber,
    title: evidence.context.title ?? "(untitled pull request)",
    url: evidence.context.url,
    author: evidence.context.author,
    repo: evidence.context.repository,
    headBranch: evidence.context.headBranch,
    baseBranch: evidence.context.baseBranch,
    headSha: evidence.context.headSha,
    baseSha: evidence.context.baseSha,
    tier: evidence.risk.tier,
    autoMergeEligible: evidence.risk.autoMergeEligible,
    reasons: evidence.risk.reasons,
    gates,
    checks: evidence.checks,
    uiGate: evidence.uiGate,
    touchesUi: evidence.changes.touchesUi,
    perf,
    features: evidence.risk.affectedFeatures,
    uiFeatures: evidence.risk.uiFeatures,
    groups,
    featureGroups,
    tests,
    invariants,
    shots,
    changedShots,
    unchangedShots,
    narrative,
    generatedAt,
    expiresAt,
    pageUrl: input.pageUrl,
    localRepro: localReproCommand(evidence.context.prNumber),
    knownIssues: evidence.knownIssues,
  };
}

function renderFileList(files: ChangedFile[], limit = 40): string {
  const sorted = [...files].sort(
    (a, b) =>
      (b.additions ?? 0) + (b.deletions ?? 0) -
      ((a.additions ?? 0) + (a.deletions ?? 0)),
  );
  const shown = sorted.slice(0, limit);
  const rest = sorted.length - shown.length;
  return `<ul class="filelist">${
    shown.map((file) =>
      `<li><code title="${escapeHtml(file.path)}">${
        escapeHtml(file.path)
      }</code><span class="add">+${
        file.additions ?? 0
      }</span><span class="del">−${file.deletions ?? 0}</span></li>`
    ).join("")
  }${
    rest > 0
      ? `<li class="muted">… ${rest} more file(s), see the Actions artifact</li>`
      : ""
  }</ul>`;
}

function renderPerfCard(row: ReviewPagePerfRow, thresholdsLabel: string) {
  const tone = row.deltaPct === undefined
    ? "warn"
    : (row.lowerIsBetter ? row.deltaPct > 0 : row.deltaPct < 0)
    ? "fail"
    : "pass";
  const fmt = (value?: number) => {
    if (value === undefined) return "—";
    if (row.unit === "bytes") return formatBytes(value);
    return value.toFixed(row.unit === "ms/frame" ? 2 : 1);
  };
  return `<div class="metric metric-${tone}">
    <div class="metric-label">${escapeHtml(row.label)}</div>
    <div class="metric-value">${fmt(row.before)} <span class="arrow">→</span> ${
    fmt(row.after)
  }</div>
    <div class="metric-delta">${
    signedPercent(row.deltaPct)
  } <span class="muted">${escapeHtml(row.unit)}</span></div>
    <div class="metric-note muted">${escapeHtml(thresholdsLabel)}</div>
  </div>`;
}

function renderShotCard(shot: ReviewPageShot): string {
  return `<article class="shot-card${
    shot.changed ? " changed" : ""
  }" data-shot-card="${escapeHtml(shot.id)}" data-changed="${shot.changed}">
  ${
    renderCompareFigure(shot, {
      modes: true,
      captionExtra: shot.changed
        ? `<span class="tag tag-hot">changed</span>`
        : `<span class="tag">pixel-identical</span>`,
    })
  }
</article>`;
}

function renderGroupBar(group: ReviewPageGroup, max: number): string {
  const width = max > 0
    ? Math.max(4, Math.round(((group.additions + group.deletions) / max) * 100))
    : 4;
  return `<div class="bar-row">
    <div class="bar-head"><strong>${escapeHtml(group.name)}</strong>
      <span class="muted">${group.files.length} file(s)</span>
      <span class="add">+${group.additions}</span><span class="del">−${group.deletions}</span>
    </div>
    <div class="bar"><span style="width:${width}%"></span></div>
    <details><summary>files</summary>${
    renderFileList(group.files, 30)
  }</details>
  </div>`;
}

export function renderReviewPage(model: ReviewPageModel): string {
  const verdictTone = model.autoMergeEligible ? "pass" : "warn";
  const maxGroup = Math.max(
    1,
    ...model.groups.map((g) => g.additions + g.deletions),
  );
  const prLabel = model.prNumber ? `#${model.prNumber}` : "(local diff)";
  const expiryDate = model.expiresAt.slice(0, 10);
  const changedShots = model.changedShots.map(renderShotCard).join("");
  const unchangedShots = model.unchangedShots.map(renderShotCard).join("");
  const hasShots = model.shots.length > 0;
  const noShotsReason = model.uiGate === "skipped" || !model.touchesUi
    ? "Visual gate skipped: no UI-rendering files changed."
    : "No before/after capture in this evidence bundle.";
  const perfCards = model.perf.rows.length > 0
    ? model.perf.rows.map((row) => renderPerfCard(row, "limit vs main")).join(
      "",
    )
    : `<div class="empty">No measured performance sample. <code>deno task verify:perf</code> fills this in.</div>`;
  const gateRows = model.gates.map((gate) =>
    `<tr><td>${escapeHtml(gate.label)}</td><td>${pill(gate.state)}</td></tr>`
  ).join("");
  const reasonList = model.reasons.length > 0
    ? `<ul class="reasons">${
      model.reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join("")
    }</ul>`
    : `<p class="ok-line">All Tier 1 conditions satisfied.</p>`;
  const featureChips = model.features.length > 0
    ? model.features.map((id) =>
      `<span class="chip${model.uiFeatures.includes(id) ? " chip-ui" : ""}">${
        escapeHtml(id)
      }${model.uiFeatures.includes(id) ? " · UI" : ""}</span>`
    ).join("")
    : `<span class="muted">No FeatureMap node owns these files.</span>`;
  const featureBlocks = model.featureGroups.length > 0
    ? model.featureGroups.map((feature) =>
      `<div class="feature-block">
        <div class="bar-head"><strong>${
        escapeHtml(feature.userFacingName)
      }</strong>
          <code>${escapeHtml(feature.id)}</code>
          <span class="add">+${feature.additions}</span><span class="del">−${feature.deletions}</span>
        </div>
        ${renderFileList(feature.files, 20)}
        ${
        feature.invariants.length > 0
          ? `<div class="chips">${
            feature.invariants.map((inv) =>
              `<span class="chip chip-ui">${escapeHtml(inv)}</span>`
            ).join("")
          }</div>`
          : ""
      }
      </div>`
    ).join("")
    : `<div class="empty">Changed files are not covered by a FeatureMap owner path (likely infrastructure/CI).</div>`;
  const invariantList = model.invariants.length > 0
    ? `<ul class="filelist">${
      model.invariants.map((inv) =>
        `<li><code>${escapeHtml(inv.id)}</code> ${pill(inv.status)}${
          inv.detail
            ? `<span class="muted">${escapeHtml(inv.detail)}</span>`
            : ""
        }</li>`
      ).join("")
    }</ul>`
    : `<div class="empty">No state-machine invariant results in this bundle.</div>`;
  const testsBlock = model.tests.length > 0
    ? renderFileList(model.tests, 20)
    : `<div class="empty">No test file changed — rely on the invariant/E2E evidence above.</div>`;
  const knownIssues = model.knownIssues.length > 0
    ? `<ul class="reasons">${
      model.knownIssues.map((issue) => `<li>${escapeHtml(issue)}</li>`).join("")
    }</ul>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(prLabel)} · s3si.ts review · ${
    escapeHtml(model.title)
  }</title>
<style>
:root { color-scheme: dark; --bg:#0b0e14; --panel:#121722; --panel2:#171e2c; --line:#263043; --text:#e8eef8; --muted:#94a3b8; --pass:#34d399; --warn:#fbbf24; --fail:#fb7185; --accent:#7dd3fc; }
* { box-sizing:border-box; }
body { margin:0; background:radial-gradient(1200px 600px at 15% -10%, #17233a 0, transparent 60%), var(--bg); color:var(--text); font:14px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; padding-bottom:96px; }
a { color:var(--accent); text-decoration:none; }
a:hover { text-decoration:underline; }
code { background:#1d2637; padding:1px 5px; border-radius:4px; font-size:12px; }
h1 { font-size:22px; margin:0; letter-spacing:-.02em; }
h2 { font-size:17px; margin:0 0 4px; }
h3 { font-size:14px; margin:0 0 6px; }
.muted { color:var(--muted); }
.topbar { position:sticky; top:0; z-index:30; display:flex; gap:12px; align-items:center; flex-wrap:wrap; padding:10px 20px; background:rgba(10,14,22,.92); backdrop-filter:blur(10px); border-bottom:1px solid var(--line); }
.topbar .brand { font-weight:800; letter-spacing:.04em; font-size:11px; text-transform:uppercase; color:var(--muted); }
.topbar .spacer { flex:1; }
main { max-width:1180px; margin:0 auto; padding:22px 20px 40px; }
.hero { display:grid; grid-template-columns:2fr 1fr; gap:16px; margin-bottom:18px; }
@media (max-width:860px) { .hero { grid-template-columns:1fr; } }
.card { background:linear-gradient(180deg,var(--panel2),var(--panel)); border:1px solid var(--line); border-radius:14px; padding:16px; }
.verdict { border-left:4px solid var(--${
    verdictTone === "pass" ? "pass" : "warn"
  }); }
.tier { font-size:10px; font-weight:800; padding:2px 8px; border-radius:999px; letter-spacing:.05em; background:rgba(251,191,36,.16); color:var(--warn); }
.tier-1 { background:rgba(52,211,153,.16); color:var(--pass); }
.meta { display:flex; gap:10px; flex-wrap:wrap; font-size:12px; color:var(--muted); margin-top:6px; }
.chips { display:flex; gap:6px; flex-wrap:wrap; margin-top:8px; }
.chip { background:#0e1420; border:1px solid var(--line); border-radius:999px; padding:2px 9px; font-size:11px; }
.chip-ui { border-color:#3b82f6; color:#93c5fd; }
.summary { margin:12px 0 0; padding-left:18px; }
.summary li { margin:3px 0; }
.reasons { margin:8px 0 0; padding-left:18px; }
.reasons li { margin:2px 0; color:#fcd34d; }
.ok-line { color:var(--pass); margin:8px 0 0; }
.gates { display:flex; gap:7px; flex-wrap:wrap; margin-top:12px; }
section { margin-top:22px; }
section > .card { padding:0; overflow:hidden; }
.section-head { display:flex; align-items:center; gap:10px; flex-wrap:wrap; padding:14px 16px; border-bottom:1px solid var(--line); background:#0f1521; }
.section-body { padding:16px; }
.grid2 { display:grid; grid-template-columns:1fr 1fr; gap:16px; }
@media (max-width:860px) { .grid2 { grid-template-columns:1fr; } }
table.gates-table { width:100%; border-collapse:collapse; font-size:12px; }
table.gates-table td { padding:6px 4px; border-bottom:1px solid #1b2333; }
.metrics { display:grid; grid-template-columns:repeat(auto-fit,minmax(190px,1fr)); gap:12px; }
.metric { background:#0c111b; border:1px solid var(--line); border-radius:10px; padding:12px; }
.metric-label { font-size:11px; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); }
.metric-value { font-size:17px; font-weight:700; margin:4px 0; }
.metric-value .arrow { color:var(--muted); font-weight:400; }
.metric-delta { font-size:12px; }
.metric-pass .metric-delta { color:var(--pass); }
.metric-fail .metric-delta { color:var(--fail); }
.metric-warn .metric-delta { color:var(--warn); }
.metric-note { font-size:10px; }
.toolbar { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.toolbar button { background:#1e293b; color:var(--text); border:1px solid var(--line); border-radius:999px; padding:5px 12px; font-size:12px; font-weight:600; cursor:pointer; }
.toolbar button[aria-pressed="true"] { background:#1d4ed8; border-color:#1d4ed8; color:#fff; }
.toolbar .hint { font-size:11px; }
.shots { display:grid; grid-template-columns:repeat(auto-fit,minmax(340px,1fr)); gap:14px; }
.shot-card { background:#0a0f18; border:1px solid var(--line); border-radius:12px; overflow:hidden; }
.shot-card.changed { border-color:#3b82f6; box-shadow:0 0 0 1px rgba(59,130,246,.25); }
.tag { font-size:10px; letter-spacing:.06em; text-transform:uppercase; color:var(--muted); }
.tag-hot { color:var(--accent); font-weight:800; }
details.quiet { margin-top:14px; border:1px dashed var(--line); border-radius:10px; padding:10px 12px; }
details.quiet > summary { cursor:pointer; color:var(--muted); font-size:12px; }
details.quiet[open] > summary { margin-bottom:12px; }
.empty { color:var(--muted); font-size:12px; border:1px dashed var(--line); border-radius:8px; padding:12px; }
.bar-row { margin-bottom:12px; }
.bar-head { display:flex; gap:8px; align-items:center; font-size:12px; }
.bar-head code { font-size:11px; }
.bar-head .add { margin-left:auto; }
.add { color:var(--pass); }
.del { color:var(--fail); }
.bar { height:6px; background:#0e1420; border-radius:999px; overflow:hidden; margin:6px 0; border:1px solid #1b2333; }
.bar span { display:block; height:100%; background:linear-gradient(90deg,#1d4ed8,#7dd3fc); }
.bar-row details summary { cursor:pointer; font-size:11px; color:var(--muted); }
ul.filelist { list-style:none; padding:0; margin:6px 0 0; display:grid; gap:3px; }
ul.filelist li { display:flex; gap:8px; align-items:center; font-size:12px; min-width:0; }
ul.filelist li code { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
ul.filelist li .add { margin-left:auto; }
.feature-block { margin-bottom:14px; }
.actionbar { position:fixed; left:0; right:0; bottom:0; background:rgba(10,14,22,.95); backdrop-filter:blur(10px); border-top:1px solid var(--line); padding:10px 20px; z-index:40; }
.actionbar-inner { max-width:1140px; margin:0 auto; display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
.actionbar label { font-size:12px; color:var(--muted); display:flex; gap:6px; align-items:center; }
.actionbar textarea { flex:1; min-width:260px; background:#0b111b; color:var(--text); border:1px solid var(--line); border-radius:8px; padding:7px 9px; font:inherit; }
.actionbar button { background:#1d4ed8; color:#fff; border:0; border-radius:8px; padding:8px 14px; font-weight:700; font-size:12px; cursor:pointer; }
.actionbar button.secondary { background:#334155; }
#cmd-out { flex-basis:100%; max-height:110px; overflow:auto; background:#05070c; border:1px solid var(--line); border-radius:8px; padding:8px 10px; margin:0; white-space:pre-wrap; font-size:11px; }
.notice { margin-top:14px; font-size:12px; color:#fcd34d; background:rgba(251,191,36,.08); border:1px solid rgba(251,191,36,.3); border-radius:10px; padding:10px 12px; }
.notice code { background:#241f10; }
footer.page-foot { max-width:1180px; margin:24px auto 0; padding:0 20px; color:var(--muted); font-size:11px; }
${COMPARE_CSS}
</style>
</head>
<body data-pr="${model.prNumber ?? ""}" data-repo="${
    escapeHtml(model.repo ?? "")
  }" data-eligible="${model.autoMergeEligible}" data-expires="${
    escapeHtml(model.expiresAt)
  }" data-page-url="${escapeHtml(model.pageUrl ?? "")}">
<header class="topbar">
  <span class="brand">s3si.ts · PR review</span>
  <strong>${escapeHtml(prLabel)}</strong>
  <span class="tier tier-${model.tier}">Tier ${model.tier}</span>
  ${
    model.autoMergeEligible
      ? `<span class="pill pill-pass">AUTO-MERGE OK</span>`
      : `<span class="pill pill-warn">BLOCKED</span>`
  }
  <span class="spacer"></span>
  ${
    model.url
      ? `<a href="${
        escapeHtml(model.url)
      }" target="_blank" rel="noreferrer">GitHub PR ↗</a>`
      : ""
  }
  <span class="muted">expires ${escapeHtml(expiryDate)}</span>
</header>
<main>
  <div class="hero">
    <div class="card verdict">
      <h1>${escapeHtml(model.title)}</h1>
      <div class="meta">
        <span>${escapeHtml(model.author ?? "unknown author")}</span>
        <span><code>${escapeHtml(model.headBranch ?? "head")}</code> → <code>${
    escapeHtml(model.baseBranch ?? "main")
  }</code></span>
        <span>head <code>${escapeHtml(shortSha(model.headSha))}</code></span>
        <span>generated ${escapeHtml(model.generatedAt.slice(0, 16))}Z</span>
      </div>
      <div class="gates">
        ${checkLight("CI", aggregateChecks(model.checks))}
        ${
    model.gates.map((gate) => checkLight(gate.label, gate.state)).join("")
  }
      </div>
      <h3 style="margin-top:16px">30-second read</h3>
      <ul class="summary">${
    model.narrative.map((line) => `<li>${escapeHtml(line)}</li>`).join("")
  }</ul>
      <div class="chips">${featureChips}</div>
      <div style="margin-top:14px">${reasonList}</div>
      ${knownIssues}
    </div>
    <div class="card">
      <h2>Gates</h2>
      <table class="gates-table">${gateRows}</table>
      <div class="notice">
        <strong>⏱️ 30-day preview.</strong> This page and its images are hosted on
        Cloudflare R2 (<code>s3si-pr-previews</code>) and are deleted automatically
        on <strong>${escapeHtml(expiryDate)}</strong>.
        Regenerate locally with <code>${escapeHtml(model.localRepro)}</code>.
      </div>
    </div>
  </div>

  <section id="performance">
    <div class="card">
      <div class="section-head">
        <h2>Performance</h2>
        <span class="muted">verdict: ${escapeHtml(model.perf.verdict)}</span>
        <span class="spacer"></span>
        <span class="muted">baseline = main, current = this PR</span>
      </div>
      <div class="section-body">
        <div class="metrics">${perfCards}</div>
        ${
    model.perf.regressions.length > 0
      ? `<ul class="reasons">${
        model.perf.regressions.map((r) => `<li>${escapeHtml(r)}</li>`).join("")
      }</ul>`
      : ""
  }
        ${
    model.perf.notes
      ? `<p class="muted">${escapeHtml(model.perf.notes)}</p>`
      : ""
  }
      </div>
    </div>
  </section>

  <section id="visual">
    <div class="card">
      <div class="section-head">
        <h2>Interactive visual review</h2>
        <span class="muted">${model.changedShots.length} changed · ${model.unchangedShots.length} unchanged</span>
        <span class="spacer"></span>
        <div class="toolbar" id="mode-toolbar">
          <button type="button" data-mode-btn="slider" aria-pressed="true">Before / After slider</button>
          <button type="button" data-mode-btn="side" aria-pressed="false">Side by side</button>
          <button type="button" data-mode-btn="diff" aria-pressed="false">Diff highlight</button>
          <span class="hint muted">keys 1 / 2 / 3</span>
        </div>
      </div>
      <div class="section-body">
        ${
    hasShots
      ? `${
        changedShots ||
        `<div class="empty">No scenario changed pixels, but the gate still captured ${model.unchangedShots.length} unchanged scene(s) below.</div>`
      }
        ${
        model.unchangedShots.length > 0
          ? `<details class="quiet"><summary>${model.unchangedShots.length} scenario(s) with 0% pixel diff (collapsed to keep this page scannable)</summary><div class="shots">${unchangedShots}</div></details>`
          : ""
      }`
      : `<div class="empty">${escapeHtml(noShotsReason)}</div>`
  }
      </div>
    </div>
  </section>

  <section id="change-map">
    <div class="card">
      <div class="section-head">
        <h2>Behaviour &amp; change map</h2>
        <span class="muted">${
    model.groups.reduce(
      (sum, g) => sum + g.files.length,
      0,
    )
  } file(s) · grouped by code domain and FeatureMap node</span>
      </div>
      <div class="section-body grid2">
        <div>
          <h3>By code domain</h3>
          ${
    model.groups.map((group) => renderGroupBar(group, maxGroup)).join("")
  }
        </div>
        <div>
          <h3>By FeatureMap node</h3>
          ${featureBlocks}
          <h3 style="margin-top:16px">Tests touched</h3>
          ${testsBlock}
          <h3 style="margin-top:16px">Invariants</h3>
          ${invariantList}
        </div>
      </div>
    </div>
  </section>

  <section id="actions">
    <div class="card">
      <div class="section-head">
        <h2>Review actions</h2>
        <span class="muted">generates copy-paste <code>gh</code> commands — nothing runs by itself</span>
      </div>
      <div class="section-body">
        <p class="muted" style="margin-top:0">
          Pick a decision, add the note you would post on GitHub, then copy the command.
          Commands are derived from this evidence bundle, not from the web page.
        </p>
        <div class="notice">
          ⏱️ This preview expires <strong>${escapeHtml(expiryDate)}</strong>.
          To rebuild it locally: <code>${escapeHtml(model.localRepro)}</code>
        </div>
      </div>
    </div>
  </section>
</main>

<div class="actionbar">
  <div class="actionbar-inner">
    <label><input type="radio" name="decision" value="approve" checked> Approve</label>
    <label><input type="radio" name="decision" value="request-changes"> Request changes</label>
    <textarea id="note" rows="1" placeholder="Review note (becomes the gh review body)"></textarea>
    <button type="button" id="copy-cmd">Copy command</button>
    <button type="button" class="secondary" id="copy-merge">Copy squash merge</button>
    <pre id="cmd-out">Choose a decision above.</pre>
  </div>
</div>

<footer class="page-foot">
  Generated by <code>deno task preview:r2</code> from <code>artifacts/pr-evidence.json</code>.
  Structure is shared with <code>deno task review:hub</code> — same helpers, same numbers.
</footer>
<script>
(function () {
  "use strict";
  var body = document.body;
  var pr = body.getAttribute("data-pr") || "";
  var repo = body.getAttribute("data-repo") || "";
  var eligible = body.getAttribute("data-eligible") === "true";

  function shellQuote(value) {
    return "'" + String(value).replace(/'/g, "'\\\\''") + "'";
  }

  // Slider compare: one handler per figure keeps hub parity.
  var figures = Array.prototype.slice.call(
    document.querySelectorAll(".compare-figure[data-compare]"),
  );
  figures.forEach(function (figure) {
    var range = figure.querySelector(".cmp-range");
    var after = figure.querySelector(".cmp-after-wrap");
    var divider = figure.querySelector(".cmp-divider");
    if (!range || !after || !divider) return;
    figure.setAttribute("data-mode", "slider");
    var update = function () {
      var pct = Number(range.value);
      after.style.clipPath = "inset(0 0 0 " + pct + "%)";
      divider.style.left = pct + "%";
    };
    range.addEventListener("input", update);
    update();
  });

  function setMode(mode) {
    figures.forEach(function (figure) {
      figure.setAttribute("data-mode", mode);
    });
    Array.prototype.slice
      .call(document.querySelectorAll("[data-mode-btn]"))
      .forEach(function (button) {
        button.setAttribute(
          "aria-pressed",
          button.getAttribute("data-mode-btn") === mode ? "true" : "false",
        );
      });
  }

  Array.prototype.slice
    .call(document.querySelectorAll("[data-mode-btn]"))
    .forEach(function (button) {
      button.addEventListener("click", function () {
        setMode(button.getAttribute("data-mode-btn"));
      });
    });

  document.addEventListener("keydown", function (event) {
    var tag = (event.target && event.target.tagName) || "";
    if (tag === "TEXTAREA" || tag === "INPUT") return;
    if (event.key === "1") setMode("slider");
    if (event.key === "2") setMode("side");
    if (event.key === "3") setMode("diff");
  });

  function decision() {
    var picked = document.querySelector('input[name="decision"]:checked');
    return picked ? picked.value : "approve";
  }

  function noteText() {
    var note = document.getElementById("note");
    var value = note ? String(note.value || "").trim() : "";
    if (value) return value;
    return decision() === "approve"
      ? "Reviewed the interactive evidence page: gates, visual diff, perf and change map look correct."
      : "Reviewed the interactive evidence page; please address the findings before re-requesting review.";
  }

  function commandText() {
    if (!pr) return "No PR number in this bundle — run this against a checkout instead.";
    var base = repo ? " --repo " + repo : "";
    var pageLink = body.getAttribute("data-page-url") || "";
    var note = noteText();
    if (pageLink) note = note + "\\n\\nContext: " + pageLink;
    if (decision() === "approve") {
      return "gh pr review " + pr + base + " --approve --body " + shellQuote(note);
    }
    return "gh pr review " + pr + base + " --request-changes --body " +
      shellQuote(note);
  }

  function mergeText() {
    if (!pr) return "No PR number in this bundle.";
    var base = repo ? " --repo " + repo : "";
    return eligible
      ? "gh pr merge " + pr + base + " --squash --auto"
      : "# Tier " + (eligible ? "1" : "2") +
        ": auto-merge is blocked until a human approves\\ngh pr merge " + pr +
        base + " --squash";
  }

  function render() {
    var out = document.getElementById("cmd-out");
    if (out) out.textContent = commandText();
  }

  var out = document.getElementById("cmd-out");
  Array.prototype.slice
    .call(document.querySelectorAll('input[name="decision"]'))
    .forEach(function (input) {
      input.addEventListener("change", render);
    });
  var note = document.getElementById("note");
  if (note) note.addEventListener("input", render);

  function copy(text, label) {
    var fallback = function () {
      var area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "true");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand("copy");
      } catch (err) {
        // clipboard unavailable (file:// without permissions)
      }
      document.body.removeChild(area);
    };
    var done = function () {
      if (out) out.textContent = label + "\\n\\n" + text;
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () {
        fallback();
        done();
      });
    } else {
      fallback();
      done();
    }
  }

  var copyBtn = document.getElementById("copy-cmd");
  if (copyBtn) {
    copyBtn.addEventListener("click", function () {
      copy(commandText(), "Copied review command:");
    });
  }
  var mergeBtn = document.getElementById("copy-merge");
  if (mergeBtn) {
    mergeBtn.addEventListener("click", function () {
      copy(mergeText(), "Copied merge command:");
    });
  }

  render();
})();
</script>
</body>
</html>`;
}

/**
 * Static self-check: catches the regressions that used to slip through to the
 * uploaded page (broken template output, missing mode buttons, dropped expiry
 * copy, syntax errors in the inline script).
 */
export function selfCheckReviewPage(
  html: string,
  model: ReviewPageModel,
): string[] {
  const errors: string[] = [];
  if (!html.startsWith("<!doctype html>")) errors.push("missing doctype");
  if (!html.trimEnd().endsWith("</html>")) {
    errors.push("missing closing html tag");
  }
  if (html.includes("[object Object]")) errors.push("rendered [object Object]");
  if (/(^|[^.\w])undefined([^.\w]|$)/.test(html.replace(/\s+/g, " "))) {
    errors.push("rendered undefined");
  }
  if (html.includes("{{") && html.includes("}}")) {
    errors.push("rendered unexpanded template placeholder");
  }
  for (const mode of ["slider", "side", "diff"]) {
    if (!html.includes(`data-mode-btn="${mode}"`)) {
      errors.push(`missing ${mode} mode button`);
    }
  }
  if (!html.includes("30-day") && !html.includes("30 day")) {
    errors.push("missing 30-day expiry notice");
  }
  if (!html.includes(model.expiresAt.slice(0, 10))) {
    errors.push("expiry date missing from page");
  }
  if (!html.includes(escapeHtml(model.localRepro))) {
    errors.push("local repro command missing from page");
  }
  for (const shot of model.shots) {
    if (!html.includes(`data-shot="${escapeHtml(shot.id)}"`)) {
      errors.push(`scenario ${shot.id} missing from page`);
    }
  }
  for (const reason of model.reasons) {
    if (!html.includes(escapeHtml(reason))) {
      errors.push(`risk reason missing: ${reason}`);
    }
  }
  const scripts = Array.from(
    html.matchAll(/<script>([\s\S]*?)<\/script>/g),
    (match) => match[1],
  );
  if (scripts.length === 0) errors.push("missing inline script");
  for (const script of scripts) {
    try {
      new Function(script);
    } catch (err) {
      errors.push(`inline script syntax error: ${String(err)}`);
    }
  }
  const ids = Array.from(
    html.matchAll(/id="([^"]+)"/g),
    (match) => match[1],
  );
  for (
    const ref of Array.from(
      html.matchAll(/getElementById\("([^"]+)"\)/g),
      (match) => match[1],
    )
  ) {
    if (!ids.includes(ref)) {
      errors.push(`script references missing element #${ref}`);
    }
  }
  return errors;
}
