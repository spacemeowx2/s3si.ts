/**
 * GitHub PR comment renderer for the PR Evidence Gate.
 *
 * The comment is the executive summary a reviewer sees on the PR page:
 *   1. sticky link to the interactive R2-hosted review page,
 *   2. gate table,
 *   3. inline before/after/diff thumbnails for every scenario that actually
 *      changed (0%-diff scenarios collapse into <details>),
 *   4. an explicit 30-day expiry notice plus the exact local rebuild command.
 *
 * Every string here is covered by `verify/r2-preview.test.ts` — keep the
 * expiry/repro copy in sync with `verify/review-shared.ts`.
 */
import type { EvidenceScreenshot, PrEvidence } from "./pr-evidence.ts";
import type { CheckState } from "./risk.ts";
import { buildPerfRows } from "./review-page.ts";
import {
  escapeHtml,
  exceedsNoiseFloor,
  formatBytes,
  formatPercent,
  localReproCommand,
  PREVIEW_RETENTION_DAYS,
  safeHref,
  signedPercent,
} from "./review-shared.ts";
import { isTestPath } from "./review-page.ts";

function cell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ").trim();
}

function stateIcon(state: CheckState | string): string {
  if (state === "pass") return "🟢 pass";
  if (state === "skip" || state === "skipped") return "⚪ skipped";
  if (state === "missing") return "⚪ missing";
  if (state === "n/a" || state === "not-applicable") return "⚪ n/a";
  if (state === "unmeasured") return "🟡 unmeasured";
  if (state === "warn") return "🟡 warn";
  if (state === "pending") return "🟡 pending";
  return `🔴 ${state}`;
}

export function isChangedScreenshot(shot: EvidenceScreenshot): boolean {
  if (shot.status === "fail") return true;
  // Newly captured scenario: no baseline existed on main.
  if (shot.afterPath && !shot.beforePath) return true;
  return exceedsNoiseFloor(shot.diffRatio, shot.threshold);
}

function assetUrl(
  evidence: PrEvidence,
  shot: EvidenceScreenshot,
  kind: "before" | "after" | "diff",
): string | undefined {
  return evidence.review?.assets?.[`${shot.scenarioId}:${kind}`];
}

function thumb(url: string | undefined, alt: string): string {
  if (!url) return "—";
  return `<img src="${safeHref(url)}" width="260" alt="${escapeHtml(alt)}">`;
}

function screenshotTable(
  evidence: PrEvidence,
  shots: EvidenceScreenshot[],
): string[] {
  const lines: string[] = [];
  lines.push("| Scenario | Before (main) | After (PR) | Diff |");
  lines.push("| --- | --- | --- | --- |");
  for (const shot of shots) {
    const before = assetUrl(evidence, shot, "before");
    const after = assetUrl(evidence, shot, "after");
    const diff = assetUrl(evidence, shot, "diff");
    const ratio = shot.diffRatio !== undefined
      ? formatPercent(shot.diffRatio)
      : shot.beforePath
      ? "—"
      : "new";
    lines.push(
      `| **${cell(shot.title)}**<br>\`${cell(shot.scenarioId)}\`<br>${
        cell(shot.status)
      } · diff ${ratio} | ${thumb(before, `before ${shot.title}`)} | ${
        thumb(after, `after ${shot.title}`)
      } | ${thumb(diff, `diff ${shot.title}`)} |`,
    );
  }
  return lines;
}

function expiryNotice(evidence: PrEvidence): string[] {
  const pr = evidence.context.prNumber;
  const command = localReproCommand(pr);
  const expiresAt = evidence.review?.expiresAt;
  const when = expiresAt ? ` around **${expiresAt.slice(0, 10)}**` : "";
  return [
    `> ⏱️ **Previews expire ${PREVIEW_RETENTION_DAYS} days after generation**${when}. The interactive page and every image above live in the public-read R2 bucket \`${
      evidence.review?.bucket ?? "s3si-pr-previews"
    }\` with a ` +
    `${PREVIEW_RETENTION_DAYS}-day lifecycle rule; nothing is committed to git.`,
    ">",
    `> Rebuild after expiry: \`${command}\``,
  ];
}

const TEST_WEAKENING_LABELS: Record<string, string> = {
  "assertion-drop": "assertions deleted",
  "test-removed": "test cases deleted",
  "threshold-loosened": "tolerance loosened",
  "stimulus-weakened": "stimulus shrunk",
  "threshold-changed": "threshold changed",
};

/**
 * The Test-Weakening Guard is the one red block in the comment even when every
 * check is green: a passing suite is not evidence if the PR removed the
 * assertions or shrank the stimulus that made it fail before.
 */
function testWeakeningSection(evidence: PrEvidence): string[] {
  const report = evidence.testWeakening;
  if (!report || report.findings.length === 0) return [];
  const lines: string[] = [];
  lines.push("");
  lines.push("### 🔴 Test-Weakening Guard — manual review required");
  lines.push("");
  lines.push(
    "> **⛔ Do not auto-merge.** This PR weakens tests that already existed on `origin/main`. " +
      "Confirm each change is justified, then approve as Tier 2.",
  );
  lines.push("");
  lines.push("| File | Change | Before → After |");
  lines.push("| --- | --- | --- |");
  for (const finding of report.findings.slice(0, 20)) {
    lines.push(
      `| \`${cell(finding.path)}\` | ${
        TEST_WEAKENING_LABELS[finding.kind] ?? cell(finding.kind)
      }: \`${cell(finding.subject)}\` | \`${cell(finding.before)}\` → \`${
        cell(finding.after)
      }\` |`,
    );
  }
  if (report.findings.length > 20) {
    lines.push(
      `| … | ${
        report.findings.length - 20
      } more finding(s) | see \`artifacts/pr-evidence.json\` |`,
    );
  }
  lines.push("");
  return lines;
}

export function renderEvidenceComment(evidence: PrEvidence): string {
  const risk = evidence.risk;
  const ctx = evidence.context;
  const lines: string[] = [];
  lines.push("<!-- s3si-pr-evidence -->");
  lines.push(
    `## PR Evidence — Tier ${risk.tier} · ${
      risk.autoMergeEligible
        ? "✅ auto-merge eligible"
        : "⛔ auto-merge blocked"
    }`,
  );
  lines.push("");

  if (evidence.review?.url) {
    lines.push(
      `### [🔍 Open the interactive PR review page →](${
        safeHref(
          evidence.review.url,
        )
      })`,
    );
    lines.push("");
    lines.push(
      "Slider / side-by-side / diff compare, FeatureMap change map, perf and test evidence — one page, 30 seconds.",
    );
  } else {
    lines.push(
      "### 🔍 Interactive review page unavailable for this run",
    );
    lines.push("");
    lines.push(
      "No R2 preview was published (fork PR without secrets, or `R2_*` secrets absent). The same page is attached to this run's **`pr-evidence`** Actions artifact.",
    );
  }
  lines.push("");
  lines.push(
    `**Head** \`${
      ctx.headSha.slice(0, 12)
    }\` · **Changed** ${evidence.changes.files.length} file(s) · **UI** ${
      evidence.changes.touchesUi ? "yes" : "no"
    } · **Features** ${cell(risk.affectedFeatures.join(", ") || "(none)")}`,
  );
  lines.push("");

  const perfRows = buildPerfRows(evidence.performance);
  if (perfRows.length > 0) {
    const parts = perfRows.map((row) => {
      const unit = row.unit === "bytes"
        ? (value?: number) => formatBytes(value)
        : (value?: number) =>
          value === undefined
            ? "—"
            : value.toFixed(row.unit === "ms/frame" ? 2 : 1);
      return `${row.label} ${unit(row.before)} → ${unit(row.after)} (${
        signedPercent(row.deltaPct)
      })`;
    });
    lines.push(`**Perf** ${cell(parts.join(" · "))}`);
    lines.push("");
  }

  lines.push("| Gate | State |");
  lines.push("| --- | --- |");
  for (
    const [name, state] of [
      ["static", evidence.checks.static],
      ["lint", evidence.checks.lint],
      ["unit", evidence.checks.unit],
      ["invariants", evidence.checks.invariants],
      ["E2E", evidence.checks.e2e],
      [
        "performance",
        risk.performance.measured
          ? risk.performance.verdict ?? "unknown"
          : risk.performance.verdict === "not-applicable"
          ? "n/a"
          : "unmeasured",
      ],
      // A PR that touches no UI has no visual gate by design. Rendering
      // "missing" there made every backend-only Tier 1 PR look blocked to
      // humans and to the triage comment parser.
      ["visual", evidence.changes.touchesUi ? evidence.uiGate : "n/a"],
    ] as const
  ) {
    lines.push(`| ${name} | ${stateIcon(state)} |`);
  }
  lines.push("");

  if (risk.reasons.length > 0) {
    lines.push("**Why not auto-merge**");
    lines.push("");
    for (const reason of risk.reasons) lines.push(`- ${cell(reason)}`);
  } else {
    lines.push(
      "All four Tier 1 conditions are green. Auto-merge may be enabled by the gate job.",
    );
  }

  lines.push(...testWeakeningSection(evidence));

  const tests = evidence.changes.files.filter((file) => isTestPath(file.path));
  if (tests.length > 0) {
    lines.push("");
    lines.push(
      `**Tests touched** ${tests.length} · ${
        tests.slice(0, 6).map((file) => `\`${cell(file.path)}\``).join(", ")
      }${tests.length > 6 ? ` +${tests.length - 6} more` : ""}`,
    );
  }

  if (evidence.screenshots.length > 0) {
    const changed = evidence.screenshots.filter(isChangedScreenshot);
    const unchanged = evidence.screenshots.filter((s) =>
      !isChangedScreenshot(s)
    );
    const hasImages = evidence.screenshots.some((shot) =>
      assetUrl(evidence, shot, "before") || assetUrl(evidence, shot, "after")
    );
    lines.push("");
    lines.push(
      `### Visual evidence — ${changed.length} changed · ${unchanged.length} unchanged`,
    );
    lines.push("");
    if (changed.length > 0) {
      if (hasImages) {
        lines.push(...screenshotTable(evidence, changed));
      } else {
        for (const shot of changed) {
          lines.push(
            `- **${cell(shot.title)}** — ${cell(shot.status)}${
              shot.diffRatio !== undefined
                ? ` (${formatPercent(shot.diffRatio)} pixels changed)`
                : ""
            }`,
          );
        }
        lines.push("");
        lines.push(
          `<sub>PNGs are inside the \`pr-evidence\` Actions artifact for this run.</sub>`,
        );
      }
    } else {
      lines.push(
        "No captured scenario changed pixels against `origin/main`.",
      );
    }
    if (unchanged.length > 0) {
      lines.push("");
      lines.push(
        `<details><summary>${unchanged.length} unchanged scenario(s) with 0% pixel diff — collapsed to keep this comment scannable</summary>`,
      );
      lines.push("");
      if (hasImages) {
        lines.push(...screenshotTable(evidence, unchanged));
      } else {
        for (const shot of unchanged) {
          lines.push(`- ${cell(shot.title)} — ${cell(shot.status)}`);
        }
      }
      lines.push("");
      lines.push("</details>");
    }
  }

  lines.push("");
  lines.push(...expiryNotice(evidence));
  lines.push("");
  lines.push(
    `<sub>Generated by \`deno task evidence\` at ${evidence.generatedAt}. Tier 2 PRs go through \`deno task review:hub\`; this comment is rewritten in place on every push.</sub>`,
  );
  return lines.join("\n") + "\n";
}

/** Split helper so the gate script can report "no R2" without re-parsing. */
export function previewUnavailableReason(evidence: PrEvidence): string | null {
  if (evidence.review?.url) return null;
  return "no R2 preview (fork PR or missing R2 secrets)";
}
