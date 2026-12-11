/**
 * Shared primitives for the PR review surfaces:
 *   - the batch review hub (`scripts/batch-review-hub.ts`)
 *   - the per-PR interactive review page (`verify/review-page.ts`)
 *   - the GitHub comment renderer (`verify/pr-comment.ts`)
 *
 * Keeping escaping, status pills, compare markup and the R2 retention copy in
 * one place prevents the four surfaces from drifting apart.
 */
import type { ChecksEvidence, CheckState } from "./risk.ts";

export function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

/**
 * Code-domain buckets used by the review page's change map. Mirrors the
 * categories in `verify/pr-evidence.ts` so the JSON and the HTML agree.
 */
export function categoryOf(path: string): string {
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

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function safeHref(url: string): string {
  if (/^https?:\/\//i.test(url)) return escapeHtml(url);
  if (/^[a-zA-Z0-9._\-/]+\.(?:html?|png|json)$/i.test(url)) {
    return escapeHtml(url);
  }
  return "#";
}

export function statusTone(state: string): "pass" | "fail" | "warn" {
  const value = String(state ?? "").toLowerCase();
  if (["pass", "ok", "green", "success", "skipped"].includes(value)) {
    return "pass";
  }
  if (["fail", "red", "error"].includes(value)) return "fail";
  return "warn";
}

export function pill(status: string): string {
  return `<span class="pill pill-${statusTone(status)}">${
    escapeHtml(String(status).toUpperCase())
  }</span>`;
}

export function checkLight(label: string, state: string): string {
  return `<span class="light" title="${escapeHtml(label)}: ${
    escapeHtml(state)
  }"><span class="dot dot-${statusTone(state)}"></span>${
    escapeHtml(label)
  }</span>`;
}

const CHECK_SEVERITY: CheckState[] = [
  "fail",
  "warn",
  "pending",
  "pass",
  "skip",
  "missing",
];

export function aggregateChecks(checks: ChecksEvidence): CheckState {
  const values = [
    checks.static,
    checks.lint,
    checks.unit,
    checks.invariants,
    checks.e2e,
  ];
  for (const candidate of CHECK_SEVERITY) {
    if (values.includes(candidate)) return candidate;
  }
  return "missing";
}

export const GATE_LABELS: Array<[keyof ChecksEvidence, string]> = [
  ["static", "static"],
  ["lint", "lint"],
  ["unit", "unit"],
  ["invariants", "invariants"],
  ["e2e", "E2E"],
];

/** Retention statement shared by the review page, the hub and the PR comment. */
export const PREVIEW_RETENTION_DAYS = 30;

export const LOCAL_REPRO_COMMAND =
  "gh pr checkout <PR> && deno task verify:ui && deno task review:hub";

export function localReproCommand(prNumber?: number): string {
  if (!prNumber) return LOCAL_REPRO_COMMAND;
  return LOCAL_REPRO_COMMAND.replace("<PR>", String(prNumber));
}

export function addDays(iso: string, days: number): string {
  const base = Date.parse(iso);
  if (Number.isNaN(base)) {
    return new Date(Date.now() + days * 86_400_000)
      .toISOString();
  }
  return new Date(base + days * 86_400_000).toISOString();
}

export function shortSha(sha: string | undefined, length = 12): string {
  const value = (sha ?? "").trim();
  if (!value) return "unknown";
  return value.slice(0, length);
}

export function formatBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatPercent(value?: number, digits = 3): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(digits)}%`;
}

export function signedPercent(delta?: number): string {
  if (typeof delta !== "number" || !Number.isFinite(delta)) return "—";
  const sign = delta > 0 ? "+" : "";
  return `${sign}${delta.toFixed(1)}%`;
}

export interface CompareShot {
  id: string;
  title: string;
  status: string;
  before?: string;
  after?: string;
  diff?: string;
  diffRatio?: number;
  /** Per-scenario gate tolerance, as measured by `verify:ui`. */
  threshold?: number;
}

/**
 * Pixel diffs at or below this fraction of a scenario's gate threshold are
 * anti-aliasing/dithering noise from the rendering stack, not a UI change.
 *
 * Observed case (PR #152): a zero-UI PR reported `overlay.live-hud` as
 * "1 changed · diff 0.005 %" because the Canvas2D tick labels landed one device
 * pixel apart between the baseline and PR captures — 910 of 2 073 600 pixels,
 * 0.005 % against a 0.15 % gate. The capture harness now pins those glyph
 * origins (`DETERMINISTIC_CANVAS_TEXT`), so an identical page measures exactly
 * 0.000 %; this margin is the safety net for any residual platform rasterization
 * difference, and it never widens the pass/fail gate itself.
 */
export const NOISE_FRACTION_OF_THRESHOLD = 0.5;

/** True when a passing scenario still changed enough pixels to be reviewable. */
export function exceedsNoiseFloor(
  diffRatio?: number,
  threshold?: number,
): boolean {
  if (typeof diffRatio !== "number" || !Number.isFinite(diffRatio)) {
    return false;
  }
  if (diffRatio <= 0) return false;
  if (typeof threshold !== "number" || !Number.isFinite(threshold)) {
    // No tolerance recorded (legacy evidence): any measured diff counts.
    return true;
  }
  if (threshold <= 0) return true;
  return diffRatio > threshold * NOISE_FRACTION_OF_THRESHOLD;
}

export interface CompareFigureOptions {
  /** Labels drawn on top of the two panes. */
  beforeLabel?: string;
  afterLabel?: string;
  /** Emit the extra side-by-side / diff panes for the review page. */
  modes?: boolean;
  captionExtra?: string;
}

/**
 * Before/after compare widget. The hub renders the slider only; the review
 * page adds side-by-side and diff panes but keeps the same DOM contract
 * (`data-compare`, `.cmp-range`, `.cmp-after-wrap`) so one script drives both.
 */
export function renderCompareFigure(
  shot: CompareShot,
  opts: CompareFigureOptions = {},
): string {
  const beforeLabel = opts.beforeLabel ?? "main";
  const afterLabel = opts.afterLabel ?? "PR";
  if (!shot.before && !shot.after) {
    return `<figure class="compare-figure empty" data-compare data-shot="${
      escapeHtml(shot.id)
    }"><figcaption><strong>${escapeHtml(shot.title)}</strong> ${
      pill(shot.status)
    } <span class="muted">no images captured</span></figcaption></figure>`;
  }
  if (!shot.before || !shot.after) {
    const src = shot.after ?? shot.before ?? "";
    return `<figure class="compare-figure single" data-compare data-shot="${
      escapeHtml(shot.id)
    }"><img src="${safeHref(src)}" alt="${
      escapeHtml(shot.title)
    }" loading="lazy"><figcaption><strong>${escapeHtml(shot.title)}</strong> ${
      pill(shot.status)
    }${
      shot.diffRatio !== undefined
        ? `<span class="muted">diff ${formatPercent(shot.diffRatio)}</span>`
        : ""
    }</figcaption></figure>`;
  }
  const diffPane = opts.modes
    ? `<div class="cmp-pane cmp-diff">${
      shot.diff
        ? `<img src="${safeHref(shot.diff)}" alt="Diff ${
          escapeHtml(shot.title)
        }" loading="lazy">`
        : `<div class="cmp-missing">No diff mask captured for this scenario.</div>`
    }</div>`
    : "";
  const sidePane = opts.modes
    ? `<div class="cmp-pane cmp-side">
        <figure><figcaption>${escapeHtml(beforeLabel)}</figcaption><img src="${
      safeHref(shot.before)
    }" alt="Before ${escapeHtml(shot.title)}" loading="lazy"></figure>
        <figure><figcaption>${escapeHtml(afterLabel)}</figcaption><img src="${
      safeHref(shot.after)
    }" alt="After ${escapeHtml(shot.title)}" loading="lazy"></figure>
      </div>`
    : "";
  return `<figure class="compare-figure" data-compare data-shot="${
    escapeHtml(shot.id)
  }">
  <div class="cmp-slider cmp-pane">
    <div class="compare">
      <img class="cmp-before" src="${safeHref(shot.before)}" alt="Before ${
    escapeHtml(shot.title)
  }" loading="lazy">
      <div class="cmp-after-wrap"><img class="cmp-after" src="${
    safeHref(shot.after)
  }" alt="After ${escapeHtml(shot.title)}" loading="lazy"></div>
      <span class="cmp-divider"></span>
      <span class="cmp-label cmp-label-before">${escapeHtml(beforeLabel)}</span>
      <span class="cmp-label cmp-label-after">${escapeHtml(afterLabel)}</span>
      <input class="cmp-range" type="range" min="0" max="100" value="50" aria-label="Compare before and after">
    </div>
  </div>
  ${sidePane}
  ${diffPane}
  <figcaption>
    <strong>${escapeHtml(shot.title)}</strong>
    ${pill(shot.status)}
    ${
    shot.diffRatio !== undefined
      ? `<span class="muted">diff ${formatPercent(shot.diffRatio)}</span>`
      : ""
  }
    ${opts.captionExtra ?? ""}
  </figcaption>
</figure>`;
}

/** Styles for {@link renderCompareFigure}; interpolate into a page <style>. */
export const COMPARE_CSS = `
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
.compare-figure.empty figcaption { color:var(--muted); }
.cmp-pane { display:none; }
.compare-figure[data-mode="slider"] .cmp-pane.cmp-slider { display:block; }
.compare-figure[data-mode="side"] .cmp-pane.cmp-side { display:grid; grid-template-columns:1fr 1fr; gap:6px; padding:6px; }
.compare-figure[data-mode="diff"] .cmp-pane.cmp-diff { display:block; }
.cmp-side figure { margin:0; }
.cmp-side figcaption { font-size:10px; letter-spacing:.08em; text-transform:uppercase; color:var(--muted); padding:2px 4px; }
.cmp-side img, .cmp-diff img { display:block; width:100%; height:auto; }
.cmp-missing { padding:18px; color:var(--muted); font-size:12px; text-align:center; }
.pill { display:inline-block; padding:1px 7px; border-radius:999px; font-size:10px; font-weight:800; letter-spacing:.05em; }
.pill-pass { background:rgba(52,211,153,.15); color:var(--pass); }
.pill-fail { background:rgba(251,113,133,.16); color:var(--fail); }
.pill-warn { background:rgba(251,191,36,.16); color:var(--warn); }
.light { display:inline-flex; align-items:center; gap:6px; background:#0e1420; border:1px solid var(--line); border-radius:999px; padding:3px 9px; font-size:11px; }
.dot { width:8px; height:8px; border-radius:50%; display:inline-block; }
.dot-pass { background:var(--pass); box-shadow:0 0 8px rgba(52,211,153,.55); }
.dot-fail { background:var(--fail); box-shadow:0 0 8px rgba(251,113,133,.55); }
.dot-warn { background:var(--warn); box-shadow:0 0 8px rgba(251,191,36,.5); }
`;
