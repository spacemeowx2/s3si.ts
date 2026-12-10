import { dirname, join, resolve } from "node:path";
import type { ChangedFile } from "../verify/risk.ts";
import {
  type ChecksEvidence,
  classifyRisk,
  emptyChecks,
  isPerfSensitiveFile,
  type PerformanceEvidence,
  type RiskAssessment,
} from "../verify/risk.ts";
import type { PrEvidence } from "../verify/pr-evidence.ts";
import type { FeatureMap } from "../verify/types.ts";
import { loadFeatureMap, runCmd } from "../verify/worktree.ts";

export interface HubScreenshot {
  title: string;
  status: string;
  before?: string;
  after?: string;
  diff?: string;
  diffRatio?: number;
}

export interface HubPr {
  number: number;
  title: string;
  url: string;
  author: string;
  headRefName: string;
  baseRefName: string;
  headSha?: string;
  isDraft: boolean;
  labels: string[];
  mergeable?: string;
  mergeStateStatus?: string;
  reviewDecision?: string;
  updatedAt?: string;
  files: ChangedFile[];
  checks: ChecksEvidence;
  performance: PerformanceEvidence;
  tier: 1 | 2;
  autoMergeEligible: boolean;
  reasons: string[];
  features: string[];
  uiFeatures: string[];
  categories: Record<string, number>;
  screenshots: HubScreenshot[];
  hasEvidence: boolean;
  evidencePath?: string;
  staleEvidence: boolean;
  uiGate: string;
}

export interface HubModel {
  generatedAt: string;
  repo: string;
  prs: HubPr[];
}

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

function categoryOf(path: string): string {
  const norm = normalizePath(path);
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

function aggregateChecks(checks: ChecksEvidence): string {
  const values = [
    checks.static,
    checks.lint,
    checks.unit,
    checks.invariants,
    checks.e2e,
  ];
  if (values.every((v) => v === "pass")) return "pass";
  if (values.some((v) => v === "fail")) return "fail";
  if (values.some((v) => v === "pending")) return "pending";
  if (values.some((v) => v === "warn")) return "warn";
  if (values.every((v) => v === "missing")) return "missing";
  return "warn";
}

export function buildHubPr(
  raw: {
    number: number;
    title: string;
    url: string;
    author: string;
    headRefName: string;
    baseRefName: string;
    headSha?: string;
    isDraft: boolean;
    labels: string[];
    mergeable?: string;
    mergeStateStatus?: string;
    reviewDecision?: string;
    updatedAt?: string;
    files: ChangedFile[];
    checks: ChecksEvidence;
    evidence?: PrEvidence;
    evidencePath?: string;
  },
  featureMap: FeatureMap,
): HubPr {
  const files = raw.files.map((f) => ({
    ...f,
    path: normalizePath(f.path),
  }));

  let risk: RiskAssessment;
  let checks = raw.checks;
  let performance: PerformanceEvidence = {
    measured: false,
    verdict: files.some((f) => isPerfSensitiveFile(f.path, featureMap))
      ? "unknown"
      : "not-applicable",
  };
  let screenshots: HubScreenshot[] = [];
  let uiGate = "missing";
  let staleEvidence = false;

  if (raw.evidence) {
    risk = raw.evidence.risk;
    checks = raw.evidence.checks;
    performance = raw.evidence.performance;
    uiGate = raw.evidence.uiGate;
    if (
      raw.headSha && raw.evidence.context.headSha &&
      raw.headSha !== raw.evidence.context.headSha
    ) {
      staleEvidence = true;
    }
    screenshots = raw.evidence.screenshots.map((s) => ({
      title: s.title,
      status: s.status,
      before: s.beforePath,
      after: s.afterPath,
      diff: s.diffPath,
      diffRatio: s.diffRatio,
    }));
    if (staleEvidence) {
      risk = {
        ...risk,
        tier: 2,
        autoMergeEligible: false,
        reasons: [
          `Evidence bundle is stale: head ${
            raw.headSha?.slice(0, 8)
          } != evidenced ${raw.evidence.context.headSha.slice(0, 8)}`,
          ...risk.reasons,
        ],
      };
    }
  } else {
    risk = classifyRisk({
      changedFiles: files,
      featureMap,
      checks,
      performance,
      uiGate: "missing",
    });
  }

  const categories: Record<string, number> = {};
  for (const file of files) {
    const category = categoryOf(file.path);
    categories[category] = (categories[category] ?? 0) + 1;
  }

  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    author: raw.author,
    headRefName: raw.headRefName,
    baseRefName: raw.baseRefName,
    headSha: raw.headSha,
    isDraft: raw.isDraft,
    labels: raw.labels,
    mergeable: raw.mergeable,
    mergeStateStatus: raw.mergeStateStatus,
    reviewDecision: raw.reviewDecision,
    updatedAt: raw.updatedAt,
    files,
    checks,
    performance,
    tier: risk.tier,
    autoMergeEligible: risk.autoMergeEligible,
    reasons: risk.reasons,
    features: risk.affectedFeatures,
    uiFeatures: risk.uiFeatures,
    categories,
    screenshots,
    hasEvidence: Boolean(raw.evidence),
    evidencePath: raw.evidencePath,
    staleEvidence,
    uiGate,
  };
}

function esc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeHref(url: string): string {
  if (/^https?:\/\//i.test(url)) return esc(url);
  return "#";
}

function pill(status: string): string {
  const cls = ["pass", "ok", "green", "success"].includes(status)
    ? "pass"
    : ["fail", "red", "error"].includes(status)
    ? "fail"
    : ["pending", "unknown", "missing"].includes(status)
    ? "warn"
    : status;
  return `<span class="pill pill-${esc(cls)}">${
    esc(status.toUpperCase())
  }</span>`;
}

function checkLight(label: string, state: string): string {
  return `<span class="light" title="${esc(label)}: ${esc(state)}">
    <span class="dot dot-${esc(pillClass(state))}"></span>${esc(label)}
  </span>`;
}

function pillClass(state: string): string {
  if (["pass", "ok", "green", "success", "skipped"].includes(state)) {
    return "pass";
  }
  if (["fail", "red", "error"].includes(state)) return "fail";
  return "warn";
}

function renderScreenshots(pr: HubPr): string {
  const available = pr.screenshots.filter((s) => s.after || s.before);
  if (available.length === 0) {
    return `<div class="empty-shots">${
      pr.uiGate === "skipped"
        ? "Visual gate skipped: no UI files changed."
        : "No before/after screenshots in the evidence bundle. Run <code>deno task verify:ui</code> and regenerate evidence."
    }</div>`;
  }
  return available.map((shot) => {
    if (shot.before && shot.after) {
      const id = `cmp-${pr.number}-${
        String(shot.title).replace(/[^a-z0-9]+/gi, "-").toLowerCase()
      }`;
      return `<figure class="compare-figure">
        <div class="compare" data-compare id="${esc(id)}">
          <img class="cmp-before" src="${esc(shot.before)}" alt="Before ${
        esc(shot.title)
      }" loading="lazy">
          <div class="cmp-after-wrap"><img class="cmp-after" src="${
        esc(shot.after)
      }" alt="After ${esc(shot.title)}" loading="lazy"></div>
          <span class="cmp-divider"></span>
          <span class="cmp-label cmp-label-before">main</span>
          <span class="cmp-label cmp-label-after">PR</span>
          <input class="cmp-range" type="range" min="0" max="100" value="50" aria-label="Compare before and after">
        </div>
        <figcaption>
          <strong>${esc(shot.title)}</strong>
          ${pill(shot.status)}
          ${
        shot.diffRatio !== undefined
          ? `<span class="muted">diff ${
            (shot.diffRatio * 100).toFixed(3)
          }%</span>`
          : ""
      }
          ${
        shot.diff
          ? `<a href="${
            esc(shot.diff)
          }" target="_blank" rel="noreferrer">diff image</a>`
          : ""
      }
        </figcaption>
      </figure>`;
    }
    const src = shot.after ?? shot.before ?? "";
    return `<figure class="compare-figure single"><img src="${esc(src)}" alt="${
      esc(shot.title)
    }" loading="lazy"><figcaption><strong>${esc(shot.title)}</strong> ${
      pill(shot.status)
    }</figcaption></figure>`;
  }).join("");
}

function renderFileSummary(pr: HubPr): string {
  const top = [...pr.files]
    .sort((a, b) =>
      (b.additions ?? 0) + (b.deletions ?? 0) -
      ((a.additions ?? 0) + (a.deletions ?? 0))
    )
    .slice(0, 6);
  const cat = Object.entries(pr.categories)
    .map(([name, count]) => `${esc(name)} ${count}`)
    .join(" · ");
  return `<div class="diff-summary">
    <div class="muted">${
    esc(cat || "no files")
  } · ${pr.files.length} file(s)</div>
    <ul>${
    top.map((f) =>
      `<li><code>${esc(f.path)}</code><span class="add">+${
        f.additions ?? 0
      }</span><span class="del">-${f.deletions ?? 0}</span></li>`
    ).join("")
  }</ul>
  </div>`;
}

function renderPrCard(pr: HubPr, kind: "tier1" | "tier2"): string {
  const reasons = pr.reasons.length
    ? `<ul class="reasons">${
      pr.reasons.map((r) => `<li>${esc(r)}</li>`).join("")
    }</ul>`
    : `<p class="ok-line">All Tier 1 conditions satisfied.</p>`;
  const mergeBox = kind === "tier1"
    ? `<label class="select"><input type="checkbox" data-merge="${pr.number}" ${
      pr.autoMergeEligible ? "" : "disabled"
    }> select for squash auto-merge</label>`
    : `<label class="select"><input type="checkbox" data-reject="${pr.number}"> select for batch rejection</label>
       <textarea class="note" data-note="${pr.number}" rows="2" placeholder="Batch review note (optional): what must change?"></textarea>`;
  return `<article class="card ${kind}" data-pr="${pr.number}" data-tier="${pr.tier}">
    <header>
      <div class="title-row">
        <a class="pr-number" href="${
    safeHref(pr.url)
  }" target="_blank" rel="noreferrer">#${pr.number}</a>
        <h3>${esc(pr.title)}</h3>
        <span class="tier tier-${pr.tier}">Tier ${pr.tier}</span>
        ${pr.isDraft ? `<span class="pill pill-warn">DRAFT</span>` : ""}
        ${
    pr.staleEvidence ? `<span class="pill pill-fail">STALE EVIDENCE</span>` : ""
  }
      </div>
      <div class="meta muted">
        <span>${esc(pr.author)}</span>
        <span><code>${esc(pr.headRefName)}</code> → <code>${
    esc(pr.baseRefName)
  }</code></span>
        <span>${pr.files.length} files</span>
        ${pr.mergeable ? `<span>mergeable: ${esc(pr.mergeable)}</span>` : ""}
        ${
    pr.reviewDecision ? `<span>review: ${esc(pr.reviewDecision)}</span>` : ""
  }
        ${
    pr.labels.map((label) =>
      `<span class="pill pill-warn">${esc(label)}</span>`
    ).join("")
  }
      </div>
    </header>

    <div class="lights">
      ${checkLight("CI", aggregateChecks(pr.checks))}
      ${checkLight("static", pr.checks.static)}
      ${checkLight("lint", pr.checks.lint)}
      ${checkLight("unit", pr.checks.unit)}
      ${checkLight("invariants", pr.checks.invariants)}
      ${checkLight("E2E", pr.checks.e2e)}
      ${
    checkLight(
      "perf",
      pr.performance.measured
        ? (pr.performance.verdict ?? "unknown")
        : "unmeasured",
    )
  }
      ${checkLight("visual", pr.uiGate)}
    </div>

    <section class="block">
      <h4>Risk reasons</h4>
      ${reasons}
      ${
    pr.performance.regressions?.length
      ? `<div class="perf-note">${
        pr.performance.regressions.map((r) => esc(r)).join("<br>")
      }</div>`
      : ""
  }
    </section>

    <section class="block">
      <h4>FeatureMap nodes</h4>
      <div class="chips">${
    pr.features.length
      ? pr.features.map((f) =>
        `<span class="chip ${pr.uiFeatures.includes(f) ? "chip-ui" : ""}">${
          esc(f)
        }${pr.uiFeatures.includes(f) ? " · UI" : ""}</span>`
      ).join("")
      : `<span class="muted">No mapped feature</span>`
  }</div>
    </section>

    <section class="block">
      <h4>Key diff</h4>
      ${renderFileSummary(pr)}
    </section>

    <section class="block">
      <h4>Visual before / after</h4>
      <div class="shots">${renderScreenshots(pr)}</div>
    </section>

    <footer>${mergeBox}</footer>
  </article>`;
}

function inlineJson(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
}

export function renderReviewHub(model: HubModel): string {
  const tier1 = model.prs.filter((pr) => pr.tier === 1 && pr.autoMergeEligible);
  const tier2 = model.prs.filter((p) => !(p.tier === 1 && p.autoMergeEligible));
  const uiCount = model.prs.filter((pr) => pr.uiFeatures.length > 0).length;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>s3si.ts · Batch PR Review Hub</title>
  <style>
    :root { color-scheme: dark; --bg:#0b0e14; --panel:#121722; --panel2:#171e2c; --line:#263043; --text:#e8eef8; --muted:#94a3b8; --pass:#34d399; --warn:#fbbf24; --fail:#fb7185; --accent:#7dd3fc; }
    * { box-sizing:border-box; }
    body { margin:0; background:radial-gradient(1200px 600px at 20% -10%, #17233a 0, transparent 60%), var(--bg); color:var(--text); font:14px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; }
    main { max-width:1240px; margin:0 auto; padding:28px 22px 120px; }
    h1 { font-size:24px; margin:0 0 6px; letter-spacing:-.02em; }
    h2 { font-size:18px; margin:30px 0 14px; display:flex; align-items:center; gap:10px; }
    h3 { font-size:15px; margin:0; font-weight:650; }
    h4 { font-size:12px; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); margin:0 0 8px; }
    a { color:var(--accent); text-decoration:none; }
    a:hover { text-decoration:underline; }
    code { background:#1d2637; padding:1px 5px; border-radius:4px; font-size:12px; }
    .hero { display:flex; flex-wrap:wrap; gap:14px; align-items:flex-end; justify-content:space-between; border-bottom:1px solid var(--line); padding-bottom:18px; }
    .muted { color:var(--muted); }
    .stats { display:flex; gap:10px; flex-wrap:wrap; }
    .stat { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:8px 12px; min-width:104px; }
    .stat b { display:block; font-size:20px; }
    .stat span { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.08em; }
    .section-note { color:var(--muted); margin:-6px 0 14px; font-size:13px; }
    .card { background:linear-gradient(180deg,var(--panel2),var(--panel)); border:1px solid var(--line); border-radius:14px; padding:16px; margin-bottom:16px; }
    .card.tier1 { border-left:4px solid var(--pass); }
    .card.tier2 { border-left:4px solid var(--warn); }
    .card header { margin-bottom:10px; }
    .title-row { display:flex; align-items:center; gap:9px; flex-wrap:wrap; }
    .pr-number { font-weight:800; font-size:15px; }
    .tier { font-size:10px; font-weight:800; padding:2px 8px; border-radius:999px; letter-spacing:.05em; }
    .tier-1 { background:rgba(52,211,153,.16); color:var(--pass); }
    .tier-2 { background:rgba(251,191,36,.16); color:var(--warn); }
    .meta { display:flex; gap:12px; flex-wrap:wrap; font-size:12px; margin-top:6px; }
    .lights { display:flex; gap:7px; flex-wrap:wrap; margin:12px 0 14px; }
    .light { display:inline-flex; align-items:center; gap:6px; background:#0e1420; border:1px solid var(--line); border-radius:999px; padding:3px 9px; font-size:11px; }
    .dot { width:8px; height:8px; border-radius:50%; display:inline-block; }
    .dot-pass { background:var(--pass); box-shadow:0 0 8px rgba(52,211,153,.55); }
    .dot-fail { background:var(--fail); box-shadow:0 0 8px rgba(251,113,133,.55); }
    .dot-warn { background:var(--warn); box-shadow:0 0 8px rgba(251,191,36,.5); }
    .block { margin-top:14px; }
    .reasons { margin:0; padding-left:18px; }
    .reasons li { margin:2px 0; color:#fcd34d; }
    .ok-line { color:var(--pass); margin:0; }
    .chips { display:flex; gap:6px; flex-wrap:wrap; }
    .chip { background:#0e1420; border:1px solid var(--line); border-radius:999px; padding:2px 9px; font-size:11px; }
    .chip-ui { border-color:#3b82f6; color:#93c5fd; }
    .diff-summary ul { list-style:none; padding:0; margin:6px 0 0; display:grid; gap:3px; }
    .diff-summary li { display:flex; gap:8px; align-items:center; font-size:12px; min-width:0; }
    .diff-summary li code { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .add { color:var(--pass); margin-left:auto; }
    .del { color:var(--fail); }
    .shots { display:grid; grid-template-columns:repeat(auto-fit,minmax(320px,1fr)); gap:14px; }
    .compare-figure { margin:0; background:#0c111b; border:1px solid var(--line); border-radius:10px; overflow:hidden; }
    .compare-figure figcaption { padding:8px 10px; font-size:12px; display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
    .compare { position:relative; aspect-ratio:var(--ratio,16/10); overflow:hidden; background:#05070c; }
    .compare img { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; object-position:top left; }
    .cmp-after-wrap { position:absolute; inset:0; clip-path:inset(0 0 0 50%); }
    .cmp-divider { position:absolute; top:0; bottom:0; left:50%; width:2px; background:#fff; opacity:.85; pointer-events:none; }
    .cmp-label { position:absolute; top:8px; font-size:10px; font-weight:800; letter-spacing:.08em; background:rgba(0,0,0,.65); padding:2px 6px; border-radius:4px; }
    .cmp-label-before { left:8px; }
    .cmp-label-after { right:8px; }
    .cmp-range { position:absolute; left:8px; right:8px; bottom:8px; width:calc(100% - 16px); accent-color:var(--accent); }
    .compare-figure.single img { display:block; width:100%; }
    .empty-shots { color:var(--muted); font-size:12px; border:1px dashed var(--line); border-radius:8px; padding:12px; }
    .pill { display:inline-block; padding:1px 7px; border-radius:999px; font-size:10px; font-weight:800; letter-spacing:.05em; }
    .pill-pass { background:rgba(52,211,153,.15); color:var(--pass); }
    .pill-fail { background:rgba(251,113,133,.16); color:var(--fail); }
    .pill-warn { background:rgba(251,191,36,.16); color:var(--warn); }
    footer { margin-top:14px; display:flex; flex-wrap:wrap; gap:10px; align-items:center; }
    .select { font-size:12px; color:var(--muted); display:flex; align-items:center; gap:7px; }
    .note { flex:1; min-width:240px; background:#0b111b; color:var(--text); border:1px solid var(--line); border-radius:8px; padding:7px 9px; font:inherit; }
    .empty { border:1px dashed var(--line); border-radius:12px; padding:22px; color:var(--muted); text-align:center; }
    .actionbar { position:fixed; left:0; right:0; bottom:0; background:rgba(10,14,22,.94); backdrop-filter:blur(10px); border-top:1px solid var(--line); padding:10px 20px; z-index:20; }
    .actionbar-inner { max-width:1200px; margin:0 auto; display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
    button { background:#1d4ed8; color:white; border:0; border-radius:8px; padding:8px 14px; font-weight:700; font-size:12px; cursor:pointer; }
    button.secondary { background:#334155; }
    button:hover { filter:brightness(1.1); }
    #batch-output { max-height:120px; overflow:auto; background:#05070c; border:1px solid var(--line); border-radius:8px; padding:8px 10px; margin:8px 0 0; white-space:pre-wrap; font-size:11px; flex-basis:100%; }
    .perf-note { color:var(--fail); font-size:12px; margin-top:6px; }
  </style>
</head>
<body>
<main>
  <div class="hero">
    <div>
      <h1>Batch PR Review Hub</h1>
      <div class="muted">${esc(model.repo)} · generated ${
    esc(model.generatedAt)
  } · ${model.prs.length} open PR(s)</div>
    </div>
    <div class="stats">
      <div class="stat"><b>${tier1.length}</b><span>Tier 1 auto-merge</span></div>
      <div class="stat"><b>${tier2.length}</b><span>Needs review</span></div>
      <div class="stat"><b>${uiCount}</b><span>UI touched</span></div>
    </div>
  </div>

  <h2><span class="dot dot-pass"></span>Tier 1 · auto-merge eligible</h2>
  <p class="section-note">Only PRs with zero UI change, no perf regression, all static/lint/unit/invariant checks green, and green E2E appear here.</p>
  ${
    tier1.length
      ? tier1.map((pr) => renderPrCard(pr, "tier1")).join("")
      : `<div class="empty">No PR currently satisfies all four Tier 1 conditions.</div>`
  }

  <h2><span class="dot dot-warn"></span>Tier 2 · batch human review (UI / evidence gaps)</h2>
  <p class="section-note">Any UI change — even one CSS line — plus perf regressions, core architecture risk, or missing E2E evidence forces this section.</p>
  ${
    tier2.length
      ? tier2.map((pr) => renderPrCard(pr, "tier2")).join("")
      : `<div class="empty">No PR waiting for review.</div>`
  }
</main>

<div class="actionbar">
  <div class="actionbar-inner">
    <button id="gen-merge">Generate squash merge commands</button>
    <button id="gen-reject" class="secondary">Generate rejection comments</button>
    <span class="muted" id="selection-count">0 selected</span>
    <pre id="batch-output">Select PRs above to build batch commands.</pre>
  </div>
</div>

<script>
  const HUB = ${inlineJson(model)};
  const ESC = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" })[c]);
  const shellQuote = (s) => "'" + String(s).replace(/'/g, "'\\\\''") + "'";

  for (const box of document.querySelectorAll("[data-compare]")) {
    const range = box.querySelector(".cmp-range");
    const after = box.querySelector(".cmp-after-wrap");
    const divider = box.querySelector(".cmp-divider");
    const update = () => {
      const pct = Number(range.value);
      after.style.clipPath = "inset(0 0 0 " + pct + "%)";
      divider.style.left = pct + "%";
    };
    range.addEventListener("input", update);
    update();
  }

  const selected = () => ({
    merge: Array.from(document.querySelectorAll("[data-merge]:checked")).map((el) => Number(el.dataset.merge)),
    reject: Array.from(document.querySelectorAll("[data-reject]:checked")).map((el) => ({
      pr: Number(el.dataset.reject),
      note: document.querySelector('[data-note="' + el.dataset.reject + '"]')?.value || "",
    })),
  });

  const updateCount = () => {
    const s = selected();
    document.getElementById("selection-count").textContent =
      (s.merge.length + s.reject.length) + " selected";
  };
  document.addEventListener("change", updateCount);

  document.getElementById("gen-merge").addEventListener("click", () => {
    const s = selected();
    const tiers = new Map(HUB.prs.map((pr) => [pr.number, pr]));
    const lines = s.merge.map((n) => {
      const pr = tiers.get(n);
      return "# PR #" + n + " (" + (pr?.title || "") + ")\\ngh pr merge " + n + " --squash --auto";
    });
    document.getElementById("batch-output").textContent = s.merge.length
      ? lines.join("\\n\\n")
      : "No Tier 1 PR selected. UI PRs are never auto-mergeable.";
  });

  document.getElementById("gen-reject").addEventListener("click", () => {
    const s = selected();
    const lines = s.reject.map(({ pr, note }) => {
      const body = note.trim() || "Batch review: changes requested. Please address the visual/evidence findings before re-requesting review.";
      return "# PR #" + pr + "\\ngh pr review " + pr + " --request-changes --body " + shellQuote(body);
    });
    document.getElementById("batch-output").textContent = s.reject.length
      ? lines.join("\\n\\n")
      : "Select at least one Tier 2 PR to generate rejection commands.";
  });
</script>
</body>
</html>`;
}

interface GhRollupEntry {
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  workflowName?: string;
}

function rollupToChecks(
  entries: GhRollupEntry[] | null | undefined,
): ChecksEvidence {
  if (!entries || entries.length === 0) {
    return emptyChecks("missing");
  }
  const checks = entries.map((entry) => ({
    name: entry.name ?? entry.context ?? "check",
    workflow: entry.workflowName,
    state: entry.status === "COMPLETED" || entry.status === "completed"
      ? entry.conclusion ?? "missing"
      : entry.state ?? entry.status ?? "missing",
  }));
  return summarize(checks);
}

function summarize(
  checks: Array<{ name: string; workflow?: string; state: string }>,
): ChecksEvidence {
  const groups: Record<
    "static" | "lint" | "unit" | "invariants" | "e2e",
    string[]
  > = {
    static: [],
    lint: [],
    unit: [],
    invariants: [],
    e2e: [],
  };
  const items = checks.map((check) => {
    const state = mapState(check.state);
    const name = check.name.toLowerCase();
    const group: "static" | "lint" | "unit" | "invariants" | "e2e" =
      /\be2e\b|playwright|runtime|cdp|visual/.test(name)
        ? "e2e"
        : /lint|fmt|format/.test(name)
        ? "lint"
        : /model|state|invariant|guardrail/.test(name)
        ? "invariants"
        : /test|unit/.test(name)
        ? "unit"
        : "static";
    groups[group].push(state);
    return {
      id: check.name,
      status: state as ChecksEvidence["static"],
      detail: check.workflow,
    };
  });
  const worst = (states: string[]): ChecksEvidence["static"] => {
    if (states.length === 0) return "missing";
    if (states.includes("fail")) return "fail";
    if (states.includes("warn")) return "warn";
    if (states.includes("pending")) return "pending";
    if (states.includes("pass")) return "pass";
    if (states.includes("skip")) return "skip";
    return "missing";
  };
  return {
    static: worst(groups.static),
    lint: worst(groups.lint),
    unit: worst(groups.unit),
    invariants: worst(groups.invariants),
    e2e: worst(groups.e2e),
    items,
  };
}

function mapState(value: string): string {
  const state = value.toLowerCase();
  if (["success", "pass", "passed", "completed"].includes(state)) return "pass";
  if (
    ["failure", "fail", "failed", "error", "cancelled", "timed_out"].includes(
      state,
    )
  ) {
    return "fail";
  }
  if (
    ["pending", "queued", "in_progress", "inprogress", "waiting"].includes(
      state,
    )
  ) {
    return "pending";
  }
  if (["skipping", "skipped", "neutral"].includes(state)) return "skip";
  return "missing";
}

interface GhPrListEntry {
  number: number;
  title: string;
  url: string;
  author?: { login?: string } | string;
  headRefName: string;
  baseRefName: string;
  headRefOid?: string;
  isDraft?: boolean;
  labels?: Array<{ name?: string } | string>;
  mergeable?: string;
  mergeStateStatus?: string;
  reviewDecision?: string;
  updatedAt?: string;
  files?: Array<{ path: string; additions?: number; deletions?: number }>;
  statusCheckRollup?: GhRollupEntry[] | null;
}

async function loadEvidence(
  dir: string,
  prNumber: number,
): Promise<{ evidence: PrEvidence; path: string } | null> {
  const candidates = [
    join(dir, `pr-${prNumber}.json`),
    join(dir, "..", "pr-evidence.json"),
  ];
  for (const path of candidates) {
    try {
      const parsed = JSON.parse(await Deno.readTextFile(path)) as PrEvidence;
      if (parsed?.risk && parsed.context?.prNumber === prNumber) {
        return { evidence: parsed, path: resolve(path) };
      }
    } catch {
      // try next
    }
  }
  return null;
}

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-");
}

async function copyScreenshots(
  prs: HubPr[],
  assetsRoot: string,
): Promise<HubPr[]> {
  for (const pr of prs) {
    for (const shot of pr.screenshots) {
      const slug = safeName(shot.title);
      const copy = async (source: string | undefined, kind: string) => {
        if (!source) return undefined;
        try {
          await Deno.stat(source);
          const dir = join(assetsRoot, `pr-${pr.number}`);
          await Deno.mkdir(dir, { recursive: true });
          const dest = join(dir, `${slug}-${kind}.png`);
          await Deno.copyFile(source, dest);
          return `pr-review-hub-assets/pr-${pr.number}/${slug}-${kind}.png`;
        } catch {
          return undefined;
        }
      };
      shot.before = await copy(shot.before, "before");
      shot.after = await copy(shot.after, "after");
      shot.diff = await copy(shot.diff, "diff");
    }
  }
  return prs;
}

export function selfCheckHub(html: string, model: HubModel): string[] {
  const errors: string[] = [];
  if (!html.startsWith("<!doctype html>")) errors.push("missing doctype");
  if (!html.trimEnd().endsWith("</html>")) errors.push("missing closing html");
  if (html.includes("[object Object]")) errors.push("rendered [object Object]");
  if (/\bundefined<\/|\bundefined\b/.test(html)) {
    errors.push("rendered undefined");
  }
  for (const pr of model.prs) {
    if (!html.includes(`data-pr="${pr.number}"`)) {
      errors.push(`PR #${pr.number} card missing`);
    }
  }
  if (!html.includes('id="gen-merge"') || !html.includes('id="gen-reject"')) {
    errors.push("batch action buttons missing");
  }
  if (!html.includes("Batch PR Review Hub")) errors.push("missing title");
  return errors;
}

interface HubCliArgs {
  out: string;
  evidenceDir: string;
  limit: number;
  repo?: string;
  offline: boolean;
  json: boolean;
  selfCheck: boolean;
}

function parseArgs(argv: string[]): HubCliArgs {
  const args: HubCliArgs = {
    out: "artifacts/pr-review-hub.html",
    evidenceDir: "artifacts/pr-evidence",
    limit: 50,
    offline: false,
    json: false,
    selfCheck: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case "--out":
        args.out = argv[++i];
        break;
      case "--evidence-dir":
        args.evidenceDir = argv[++i];
        break;
      case "--limit":
        args.limit = Number(argv[++i]);
        break;
      case "--repo":
        args.repo = argv[++i];
        break;
      case "--offline":
        args.offline = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "--no-self-check":
        args.selfCheck = false;
        break;
      case "--help":
      case "-h":
        console.log(`Batch PR Review Hub

Usage:
  deno task review:hub [options]

Options:
  --out <path>          HTML output (default: artifacts/pr-review-hub.html)
  --evidence-dir <dir>  Per-PR evidence JSON dir (default: artifacts/pr-evidence)
  --limit <n>           Max open PRs to fetch (default: 50)
  --repo <owner/name>   Repository for gh commands
  --offline             Reuse artifacts/pr-list.json instead of calling gh
  --json                Print the aggregated model as JSON
  --no-self-check       Skip generated HTML validation`);
        Deno.exit(0);
        break;
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }
  return args;
}

async function ghPrList(args: HubCliArgs): Promise<GhPrListEntry[]> {
  const ghArgs = [
    "pr",
    "list",
    "--state",
    "open",
    "--limit",
    String(args.limit),
    "--json",
    "number,title,url,author,headRefName,baseRefName,headRefOid,isDraft,labels,mergeable,mergeStateStatus,reviewDecision,updatedAt,files,statusCheckRollup",
  ];
  if (args.repo) ghArgs.push("--repo", args.repo);
  const res = await runCmd("gh", ghArgs, Deno.cwd());
  if (!res.ok) {
    throw new Error(`gh pr list failed: ${(res.stderr || res.stdout).trim()}`);
  }
  return JSON.parse(res.stdout) as GhPrListEntry[];
}

async function main(argv: string[] = Deno.args): Promise<void> {
  const args = parseArgs(argv);
  const artifactsDir = resolve("artifacts");
  const cachePath = join(artifactsDir, "pr-list.json");
  await Deno.mkdir(artifactsDir, { recursive: true });

  let raw: GhPrListEntry[];
  if (args.offline) {
    raw = JSON.parse(await Deno.readTextFile(cachePath)) as GhPrListEntry[];
  } else {
    try {
      raw = await ghPrList(args);
      await Deno.writeTextFile(cachePath, JSON.stringify(raw, null, 2) + "\n");
    } catch (err) {
      try {
        raw = JSON.parse(await Deno.readTextFile(cachePath)) as GhPrListEntry[];
        console.error(
          `warning: gh pr list failed, using cached ${cachePath}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } catch {
        throw err;
      }
    }
  }

  const featureMap = await loadFeatureMap();
  const prs: HubPr[] = [];
  for (const entry of raw) {
    const found = await loadEvidence(resolve(args.evidenceDir), entry.number);
    const labels = (entry.labels ?? []).map((label) =>
      typeof label === "string" ? label : label.name ?? ""
    ).filter(Boolean);
    prs.push(buildHubPr({
      number: entry.number,
      title: entry.title,
      url: entry.url,
      author: typeof entry.author === "string"
        ? entry.author
        : entry.author?.login ?? "",
      headRefName: entry.headRefName,
      baseRefName: entry.baseRefName,
      headSha: entry.headRefOid,
      isDraft: Boolean(entry.isDraft),
      labels,
      mergeable: entry.mergeable,
      mergeStateStatus: entry.mergeStateStatus,
      reviewDecision: entry.reviewDecision,
      updatedAt: entry.updatedAt,
      files: (entry.files ?? []).map((f) => ({
        path: f.path,
        additions: f.additions,
        deletions: f.deletions,
      })),
      checks: rollupToChecks(entry.statusCheckRollup),
      evidence: found?.evidence,
      evidencePath: found?.path,
    }, featureMap));
  }

  await copyScreenshots(prs, join(artifactsDir, "pr-review-hub-assets"));

  const repo = args.repo ?? Deno.env.get("GITHUB_REPOSITORY") ?? "s3si.ts";
  const model: HubModel = {
    generatedAt: new Date().toISOString(),
    repo,
    prs: prs.sort((a, b) =>
      (a.tier - b.tier) || (a.autoMergeEligible === b.autoMergeEligible
        ? 0
        : a.autoMergeEligible
        ? -1
        : 1) ||
      a.number - b.number
    ),
  };

  const html = renderReviewHub(model);
  const outPath = resolve(args.out);
  await Deno.mkdir(dirname(outPath), { recursive: true });
  await Deno.writeTextFile(outPath, html);

  const errors = args.selfCheck ? selfCheckHub(html, model) : [];
  if (args.json) {
    console.log(JSON.stringify(model, null, 2));
  } else {
    const tier1 = model.prs.filter((p) => p.tier === 1 && p.autoMergeEligible);
    const tier2 = model.prs.length - tier1.length;
    console.log("=== Batch PR Review Hub ===");
    console.log(
      `Open PRs: ${model.prs.length} — Tier 1: ${tier1.length}, Tier 2: ${tier2}`,
    );
    for (const pr of model.prs) {
      console.log(
        `  #${pr.number} T${pr.tier} ${
          pr.autoMergeEligible ? "AUTO-MERGE" : "review"
        } ${pr.title}`,
      );
    }
    console.log(`HTML: ${outPath}`);
  }

  if (errors.length > 0) {
    console.error("Self-check failed:");
    for (const error of errors) console.error(`  - ${error}`);
    Deno.exit(1);
  }
  if (args.selfCheck) console.log("Self-check: OK");
}

if (import.meta.main) {
  await main();
}
