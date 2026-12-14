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
import type { LiveNextEvidence } from "./live-next-types.ts";
import { isLiveNextPath } from "./live-next-types.ts";
import {
  LIVE_NEXT_CSS,
  liveNextSummary,
  renderLiveNextWorkbench,
} from "./live-next-charts.ts";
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
  source?: "perf" | "verify:perf" | "live-next";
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
    source: "live-next" | "verify:perf" | "none";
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
  /** Total captures in the bundle, before the non-UI filter. */
  shotsTotal: number;
  /** True when GUI captures exist but the PR cannot have changed them. */
  shotsHidden: boolean;
  liveNext?: LiveNextEvidence;
  liveNextTouched: boolean;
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

function formatPerfValue(
  row: { unit: string },
  value?: number,
): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (row.unit === "bytes") return formatBytes(value);
  if (row.unit === "frames/s") return value.toFixed(0);
  if (row.unit === "ms/frame") {
    return value < 0.1 ? value.toFixed(4) : value.toFixed(2);
  }
  return value.toFixed(1);
}

export function buildPerfRows(
  perf: PerformanceEvidence,
  liveNext?: LiveNextEvidence,
): ReviewPagePerfRow[] {
  // A `live_next` PR is measured by the real kernel replay, not by the HMM
  // fusion probe.  When a kernel measurement exists it replaces the frame-time
  // row entirely: showing `0.00 → 0.00 ms/frame` from a different workload was
  // the fake signal this page used to leak.
  if (liveNext) {
    const kernel = liveNext.kernel;
    const rows: ReviewPagePerfRow[] = [];
    if (Number.isFinite(kernel.msPerFrame) && kernel.msPerFrame > 0) {
      rows.push({
        label: "kernel replay",
        unit: "ms/frame",
        before: kernel.baselineMsPerFrame,
        after: kernel.msPerFrame,
        deltaPct: kernel.baselineMsPerFrame && kernel.msPerFrame > 0
          ? ((kernel.msPerFrame - kernel.baselineMsPerFrame) /
            kernel.baselineMsPerFrame) * 100
          : undefined,
        lowerIsBetter: true,
        source: "live-next",
      });
    }
    if (
      Number.isFinite(kernel.framesPerSecond) && kernel.framesPerSecond > 0
    ) {
      rows.push({
        label: "kernel throughput",
        unit: "frames/s",
        before: kernel.baselineFramesPerSecond,
        after: kernel.framesPerSecond,
        deltaPct: kernel.baselineFramesPerSecond && kernel.framesPerSecond > 0
          ? ((kernel.framesPerSecond - kernel.baselineFramesPerSecond) /
            kernel.baselineFramesPerSecond) * 100
          : undefined,
        lowerIsBetter: false,
        source: "live-next",
      });
    }
    if (rows.length > 0) return rows;
  }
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
      source: "verify:perf",
    },
    {
      label: "RSS",
      unit: "MB",
      before: before.memoryMb,
      after: after.memoryMb,
      deltaPct: delta(before.memoryMb, after.memoryMb),
      lowerIsBetter: true,
      source: "verify:perf",
    },
    {
      label: "bundle size",
      unit: "bytes",
      before: before.binaryBytes,
      after: after.binaryBytes,
      deltaPct: delta(before.binaryBytes, after.binaryBytes),
      lowerIsBetter: true,
      source: "verify:perf",
    },
  ];
  // Unmeasured metrics are hidden, never rendered as a fake `0 → 0`.
  return rows.filter((row) =>
    typeof row.before === "number" && Number.isFinite(row.before) &&
    typeof row.after === "number" && Number.isFinite(row.after) &&
    !(row.before === 0 && row.after === 0)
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

  const liveNextTouched = evidence.changes.files.some((file) =>
    isLiveNextPath(file.path)
  );
  const liveNextHead = evidence.liveNext?.headSha;
  const contextHead = evidence.context.headSha;
  const liveNextFresh = !liveNextHead || !contextHead ||
    liveNextHead.startsWith(contextHead) ||
    contextHead.startsWith(liveNextHead);
  const liveNext = liveNextTouched && liveNextFresh
    ? evidence.liveNext
    : undefined;

  const shotsAll: ReviewPageShot[] = evidence.screenshots.map((shot) => {
    const newlyAdded = Boolean(shot.afterPath && !shot.beforePath);
    // A screenshot can only be "changed" when the PR can actually alter the
    // rendered UI.  A kernel/verify PR still receives the FeatureMap captures,
    // and marking their 0.000% diffs as `changed` was a pure false signal.
    const changed = evidence.changes.touchesUi &&
      (newlyAdded || shot.status === "fail" ||
        exceedsNoiseFloor(shot.diffRatio, shot.threshold));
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
  // Non-UI PRs (or a UI PR whose every capture is pixel-identical) hide the
  // unrelated GUI captures entirely instead of shipping 21 thumbnails that all
  // say "0.000%".
  const anyShotChanged = shotsAll.some((shot) => shot.changed);
  const shotsHidden = shotsAll.length > 0 &&
    (!evidence.changes.touchesUi || !anyShotChanged);
  const shots = shotsHidden ? [] : shotsAll;
  const changedShots = shots.filter((shot) => shot.changed);
  const unchangedShots = shots.filter((shot) => !shot.changed);

  const gates = GATE_LABELS.map(([key, label]) => ({
    label,
    state: evidence.checks[key] as string,
  }));
  gates.push({
    label: "performance",
    state: liveNext
      ? "measured"
      : evidence.risk.performance.measured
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

  const perfRows = buildPerfRows(evidence.performance, liveNext);
  const perfSource: "live-next" | "verify:perf" | "none" = liveNext
    ? "live-next"
    : perfRows.length > 0
    ? "verify:perf"
    : "none";
  const perf = {
    measured: perfRows.length > 0 || evidence.risk.performance.measured,
    verdict: liveNext
      ? "measured"
      : evidence.risk.performance.verdict ?? "unknown",
    rows: perfRows,
    regressions: evidence.risk.performance.regressions ?? [],
    notes: evidence.performance.notes,
    source: perfSource,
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
  if (evidence.liveNext && !liveNextFresh) {
    narrative.push(
      `live_next workbench evidence is for head ${
        liveNextHead?.slice(0, 12)
      } but this bundle is ${
        contextHead.slice(0, 12)
      }; the stale panels are hidden. Re-run \`deno task evidence:live-next\`.`,
    );
  }
  if (liveNext) narrative.push(liveNextSummary(liveNext));
  if (shotsHidden) {
    narrative.push(
      `${shotsAll.length} GUI screenshot(s) were captured for the FeatureMap baseline but ${
        evidence.changes.touchesUi
          ? "every capture is pixel-identical"
          : "no UI-rendering file changed"
      }, so they are hidden.`,
    );
  } else if (evidence.changes.touchesUi) {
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
  if (liveNext) {
    const kernel = liveNext.kernel;
    narrative.push(
      `Kernel replay: ${
        formatPerfValue({ unit: "ms/frame" }, kernel.msPerFrame)
      } ms/frame (${
        formatPerfValue({ unit: "frames/s" }, kernel.framesPerSecond)
      } frames/s) over ${kernel.frames} recorded frames, ${kernel.traces} trace(s).`,
    );
  } else if (perf.rows.length > 0) {
    const frame = perf.rows[0];
    narrative.push(
      `Perf: ${perf.verdict} — ${frame.label} ${
        formatPerfValue(frame, frame.before)
      } → ${formatPerfValue(frame, frame.after)} ${frame.unit} (${
        signedPercent(frame.deltaPct)
      }).`,
    );
  } else {
    narrative.push(
      `Perf: no measured sample in this bundle; unmeasured metrics are hidden.`,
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
    shotsTotal: shotsAll.length,
    shotsHidden,
    liveNext,
    liveNextTouched,
    narrative,
    generatedAt,
    expiresAt,
    pageUrl: input.pageUrl,
    localRepro: localReproCommand(evidence.context.prNumber),
    knownIssues: evidence.knownIssues,
  };
}

function renderPerfCard(row: ReviewPagePerfRow, thresholdsLabel: string) {
  const tone = row.deltaPct === undefined
    ? "warn"
    : (row.lowerIsBetter ? row.deltaPct > 0 : row.deltaPct < 0)
    ? "fail"
    : "pass";
  const before = formatPerfValue(row, row.before);
  const after = formatPerfValue(row, row.after);
  const value = row.before !== undefined && row.after !== undefined
    ? `${before} <span class="arrow">→</span> ${after}`
    : row.after !== undefined
    ? `${after} <span class="muted">(current)</span>`
    : before;
  return `<div class="metric metric-${tone}">
    <div class="metric-label">${escapeHtml(row.label)}</div>
    <div class="metric-value">${value}</div>
    <div class="metric-delta">${
    row.deltaPct === undefined ? "—" : signedPercent(row.deltaPct)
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
        ${
        feature.invariants.length > 0
          ? `<div class="chips">${
            feature.invariants.slice(0, 4).map((inv) =>
              `<span class="chip chip-ui">${escapeHtml(inv)}</span>`
            ).join("")
          }</div>${
            feature.invariants.length > 4
              ? `<details class="quiet"><summary>${
                feature.invariants.length - 4
              } more invariant(s)</summary><ul class="filelist">${
                feature.invariants.slice(4).map((inv) =>
                  `<li>${escapeHtml(inv)}</li>`
                ).join("")
              }</ul></details>`
              : ""
          }`
          : ""
      }
      </div>`
    ).join("")
    : `<div class="empty">Changed files are not covered by a FeatureMap owner path (likely infrastructure/CI).</div>`;
  const kernelInvariants = model.liveNext?.invariants ?? [];
  const serverInvariants = model.invariants.length > 0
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
  const invariantList = kernelInvariants.length > 0
    ? `<ul class="filelist">${
      kernelInvariants.map((inv) =>
        `<li><code>${escapeHtml(inv.id)}</code> ${
          pill(inv.status)
        }<span class="muted">${escapeHtml(inv.label)} — ${
          escapeHtml(inv.detail)
        }</span></li>`
      ).join("")
    }</ul>
      <details class="quiet"><summary>LiveServer lifecycle invariants (${model.invariants.length}) — not the subject of this PR</summary>${serverInvariants}</details>`
    : serverInvariants;
  const testsBlock = model.tests.length > 0
    ? `<p class="muted">${model.tests.length} test file(s) touched — the diff links are in GitHub's Files view; this page shows the executed results above.</p>`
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
body { margin:0; background:radial-gradient(1200px 600px at 15% -10%, #17233a 0, transparent 60%), var(--bg); color:var(--text); font:14px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; }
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
/* Phones: the header is long enough to eat the viewport while scrolling, so it
   scrolls away with the page instead of staying pinned. No bottom overlays. */
@media (max-width:720px) { .topbar { position:static; } }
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
.notice { margin-top:14px; font-size:12px; color:#fcd34d; background:rgba(251,191,36,.08); border:1px solid rgba(251,191,36,.3); border-radius:10px; padding:10px 12px; }
.notice code { background:#241f10; }
footer.page-foot { max-width:1180px; margin:24px auto 0; padding:0 20px; color:var(--muted); font-size:11px; }
${COMPARE_CSS}
${LIVE_NEXT_CSS}
</style>
</head>
<body data-pr="${model.prNumber ?? ""}" data-expires="${
    escapeHtml(model.expiresAt)
  }">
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

  ${model.liveNext ? renderLiveNextWorkbench(model.liveNext) : ""}

  ${
    model.perf.rows.length > 0
      ? `<section id="performance">
    <div class="card">
      <div class="section-head">
        <h2>${
        model.perf.source === "live-next" ? "MatchKernel replay" : "Performance"
      }</h2>
        <span class="muted">${
        model.perf.source === "live-next"
          ? "real ms/frame + frames/sec from the offline kernel replay"
          : `verdict: ${escapeHtml(model.perf.verdict)}`
      }</span>
        <span class="spacer"></span>
        <span class="muted">baseline = ${
        escapeHtml(model.liveNext?.baseRef ?? "main")
      }, current = this PR</span>
      </div>
      <div class="section-body">
        <div class="metrics">${perfCards}</div>
        ${
        model.perf.regressions.length > 0
          ? `<ul class="reasons">${
            model.perf.regressions.map((r) => `<li>${escapeHtml(r)}</li>`).join(
              "",
            )
          }</ul>`
          : ""
      }
        ${
        model.perf.notes
          ? `<p class="muted">${escapeHtml(model.perf.notes)}</p>`
          : ""
      }
        ${
        model.perf.source === "live-next" && model.liveNext
          ? `<p class="muted">${
            escapeHtml(
              liveNextSummary(model.liveNext),
            )
          }</p>`
          : ""
      }
      </div>
    </div>
  </section>`
      : ""
  }

  <section id="visual">
    <div class="card">
      <div class="section-head">
        <h2>Interactive visual review</h2>
        <span class="muted">${
    model.shotsHidden
      ? `${model.shotsTotal} capture(s) hidden · ${
        model.touchesUi ? "pixel-identical" : "not a UI PR"
      }`
      : `${model.changedShots.length} changed · ${model.unchangedShots.length} unchanged`
  }</span>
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
    model.shotsHidden
      ? `<div class="empty"><strong>${model.shotsTotal} GUI screenshot(s) hidden.</strong> ${
        model.touchesUi
          ? "Every captured scenario is pixel-identical to the baseline beyond the anti-aliasing noise floor."
          : "This PR does not touch a UI-rendering file, so those captures cannot differ from the baseline (0.000% by construction)."
      } They remain in the Actions artifact if needed.</div>`
      : hasShots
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
</main>

<footer class="page-foot">
  Generated by <code>deno task preview:r2</code> from <code>artifacts/pr-evidence.json</code>.
  Structure is shared with <code>deno task preview:r2</code> — same helpers, same numbers.
</footer>
<script>
(function () {
  "use strict";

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

  // live_next trace ticks: the detail text is pre-rendered into the attribute,
  // so the evidence still reads with JS disabled and the handler only reveals
  // the reason + event delta for the clicked tick.
  Array.prototype.slice
    .call(document.querySelectorAll("[data-tick]"))
    .forEach(function (button) {
      button.addEventListener("click", function () {
        var timeline = button.closest(".ln-timeline");
        var detail = timeline && timeline.querySelector(".ln-detail");
        if (!detail) return;
        Array.prototype.slice
          .call(timeline.querySelectorAll("[data-tick][aria-pressed='true']"))
          .forEach(function (other) {
            other.setAttribute("aria-pressed", "false");
          });
        button.setAttribute("aria-pressed", "true");
        var raw = button.getAttribute("data-detail") || "";
        try {
          detail.textContent = decodeURIComponent(raw);
        } catch (_error) {
          detail.textContent = raw;
        }
      });
    });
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
  // Regression guard: the page once pinned a "copy review command" bar to the
  // bottom of the viewport, which covered most of a phone screen. Never again.
  if (/position\s*:\s*fixed/i.test(html)) {
    errors.push("fixed-position overlay present");
  }
  if (/class="actionbar/.test(html)) {
    errors.push("bottom command actionbar present");
  }
  if (html.includes("copy-cmd") || html.includes("cmd-out")) {
    errors.push("copy-command widget present");
  }
  if (/body\s*\{[^}]*padding-bottom/i.test(html)) {
    errors.push("body keeps a bottom padding placeholder");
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
  if (model.liveNext) {
    for (
      const panel of [
        "live-next-state-chart",
        "live-next-trace",
        "live-next-fuzz",
      ]
    ) {
      if (!html.includes(`data-panel="${panel}"`)) {
        errors.push(`missing live_next panel ${panel}`);
      }
    }
    if (!html.includes('class="ln-graph"')) {
      errors.push("missing SVG state chart");
    }
    if (!html.includes("data-tick")) {
      errors.push("missing interactive trace ticks");
    }
    if (!html.includes("KERNEL-FUZZ") && !html.includes("KERNEL-BOUNDARY")) {
      errors.push("missing kernel invariants in the fuzz panel");
    }
  }
  if (/metric-value">0\.00 <span class="arrow">→<\/span> 0\.00/.test(html)) {
    errors.push("fake 0.00 → 0.00 performance metric present");
  }
  if (model.shotsHidden && html.includes('data-shot-card="')) {
    errors.push("non-UI PR still renders GUI screenshot cards");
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
