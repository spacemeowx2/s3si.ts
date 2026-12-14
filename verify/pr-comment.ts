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
import { liveNextSummary } from "./live-next-charts.ts";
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
  "test-skipped": "tests disabled",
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

/**
 * Hidden, machine-readable gate state. The T3 triage workflow parses this to
 * decide whether a `requires-external-evidence` PR may auto-merge, so the bot
 * and the CI gate read the *same* unlock decision instead of re-deriving it.
 */
export function renderProofMarker(evidence: PrEvidence): string {
  const proof = evidence.risk.proof;
  const payload = {
    head_sha: evidence.context.headSha,
    boundary: proof.boundary,
    required: proof.required,
    satisfied: proof.satisfied,
    unlocked: proof.unlocked,
    unlocked_by: proof.unlockedBy,
    human_approved: proof.humanApproved,
  };
  return `<!-- s3si-proof:v1 ${JSON.stringify(payload)} -->`;
}

const PROOF_STATE_LABEL: Record<string, string> = {
  pass: "🟢 pass",
  fail: "🔴 fail",
  stale: "🟡 stale head",
  missing: "⚪ missing",
};

/**
 * Proof-Carrying Merge block.
 *
 * Every external boundary is listed with the exact kind that must be mounted,
 * so a reviewer never has to guess why auto-merge is off — and never mistakes
 * a green unit suite for proof that the model still works on real footage.
 */
function proofSection(evidence: PrEvidence): string[] {
  const proof = evidence.risk.proof;
  const lines: string[] = [];
  lines.push("");
  if (proof.boundary === "proven-internal") {
    lines.push("### 🧾 Proof boundary — proven-internal");
    lines.push("");
    lines.push(
      "Static checks, unit tests, the state-machine model and trace replay are a complete proof for this diff; no external evidence is required.",
    );
    return lines;
  }

  lines.push("### 🧾 Proof boundary — requires-external-evidence");
  lines.push("");
  if (proof.unlocked) {
    lines.push(
      `> ✅ Evidence for \`${
        proof.satisfied.join("`, `")
      }\` is mounted on head \`${
        evidence.context.headSha.slice(0, 12)
      }\`. Auto-merge is allowed while every other gate stays green.`,
    );
  } else if (proof.humanApproved) {
    lines.push(
      "> ✍️ A human approved this head while the required evidence is absent. " +
        "**Merge this PR manually** — automation stays off, because approval is not proof.",
    );
  } else {
    lines.push(
      "> 🔒 **Fail-closed.** This diff crosses a boundary CI cannot observe, so auto-merge stays off until a remote machine publishes a `pass` block for this exact head with `deno task evidence:publish`.",
    );
  }
  lines.push("");
  lines.push("| Proof kind | State | Files that demanded it |");
  lines.push("| --- | --- | --- |");
  for (const kind of proof.required) {
    const state = proof.satisfied.includes(kind)
      ? PROOF_STATE_LABEL.pass
      : proof.missing.includes(kind)
      ? PROOF_STATE_LABEL.missing
      : PROOF_STATE_LABEL.missing;
    const files = (proof.filesByKind[kind] ?? []).slice(0, 4).map((file) =>
      `\`${cell(file)}\``
    ).join("<br>");
    const more = (proof.filesByKind[kind]?.length ?? 0) - 4;
    lines.push(
      `| \`${kind}\` | ${state} | ${files}${
        more > 0 ? `<br>+${more} more` : ""
      } |`,
    );
  }
  lines.push("");
  lines.push(
    "<sub>Evidence blocks live in PR comments as `<!-- s3si-evidence:v1 {…} -->`. The gate accepts only `verdict: pass` on the current `head_sha`; stale heads, `fail` and missing fields are rejected.</sub>",
  );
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
  lines.push(renderProofMarker(evidence));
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

  const perfRows = buildPerfRows(evidence.performance, evidence.liveNext);
  if (perfRows.length > 0) {
    const parts = perfRows.map((row) => {
      const unit = row.unit === "bytes"
        ? (value?: number) => formatBytes(value)
        : (value?: number) =>
          value === undefined
            ? "—"
            : row.unit === "frames/s"
            ? value.toFixed(0)
            : row.unit === "ms/frame" && value < 0.1
            ? value.toFixed(4)
            : value.toFixed(row.unit === "ms/frame" ? 2 : 1);
      const value = row.before !== undefined && row.after !== undefined
        ? `${unit(row.before)} → ${unit(row.after)}`
        : `${unit(row.after)} (current)`;
      return `${row.label} ${value} (${signedPercent(row.deltaPct)})`;
    });
    lines.push(`**Perf** ${cell(parts.join(" · "))}`);
    if (evidence.liveNext) {
      lines.push(
        `**Kernel** ${
          cell(
            liveNextSummary(evidence.liveNext),
          )
        }`,
      );
    }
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
      risk.proof.required.length > 0
        ? `All Tier 1 conditions are green, including mounted \`${
          risk.proof.satisfied.join("`, `")
        }\` evidence for this head. Auto-merge may be enabled by the gate job.`
        : "All four Tier 1 conditions are green. Auto-merge may be enabled by the gate job.",
    );
  }

  lines.push(...proofSection(evidence));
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
    `<sub>Generated by \`deno task evidence\` at ${evidence.generatedAt}. This comment is rewritten in place on every push.</sub>`,
  );
  return lines.join("\n") + "\n";
}

/** Split helper so the gate script can report "no R2" without re-parsing. */
export function previewUnavailableReason(evidence: PrEvidence): string | null {
  if (evidence.review?.url) return null;
  return "no R2 preview (fork PR or missing R2 secrets)";
}
