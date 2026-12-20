import { basename, join } from "node:path";
import type { AcceptanceReport, CommandCheckResult, Finding } from "./types.ts";

// Preserve only anonymous case IDs and states from the successful gate.
// Do not copy owner names, review times, paths or diagnostic output into reports.
export function summarizeSupportCases(stdout: string): string {
  const cases: string[] = [];
  for (const line of stdout.trim().split(/\r?\n/)) {
    const match = line.match(
      /^- ([a-z][a-z0-9-]{1,63}) \[[a-z][a-z0-9-]{1,63}\] (open|changed|verified|recovered) (?:\(|— )/,
    );
    if (!match) return "";
    cases.push(`${match[1]} ${match[2]}`);
  }
  return cases.join("\n");
}

const caseMeaning = {
  open: "fix unverified, player recovery unconfirmed",
  changed: "installer verification incomplete, player recovery unconfirmed",
  verified: "installer verified, awaiting player confirmation",
  recovered: "player confirmed recovery on the verified version",
};

export function supportNotice(commands: CommandCheckResult[]): string {
  const check = commands.find((c) => c.id === "support-cases");
  if (!check || check.status === "skip") {
    return "Support register was not checked. Player recovery is unknown.";
  }
  if (check.status !== "pass") {
    return "Support register check failed. Review the case evidence with deno task verify:support.";
  }
  const cases = check.outputTail?.split("\n") ?? [];
  const details: string[] = [];
  let unresolved = 0;
  for (const line of cases) {
    const row = /^([a-z][a-z0-9-]{1,63}) (open|changed|verified|recovered)$/
      .exec(line);
    if (!row) break;
    const state = row[2] as keyof typeof caseMeaning;
    if (state !== "recovered") unresolved++;
    details.push(`${row[1]} (${state}) — ${caseMeaning[state]}.`);
  }
  if (!details.length || details.length !== cases.length) {
    return "Support register checked. Case status unavailable. Player recovery is unknown.";
  }
  return `Support check validates recorded claims only. ${unresolved} unresolved of ${cases.length}. ${
    details.join(" ")
  }`;
}

function escHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function badge(status: string): string {
  switch (status.toLowerCase()) {
    case "pass":
      return "PASS";
    case "pass_with_warnings":
    case "warn":
      return "WARN";
    case "fail":
      return "FAIL";
    default:
      return "SKIP";
  }
}

function formatFindingMd(f: Finding): string {
  const loc = f.file ? (f.line ? `${f.file}:${f.line}` : f.file) : "(repo)";
  return [
    `- **[${f.severity.toUpperCase()}] \`${f.ruleId}\`** (\`${loc}\`): ${f.message}`,
    `  - *Why*: ${f.why}`,
    `  - *Fix*: ${f.fix}`,
  ].join("\n");
}

export function renderMarkdownReport(report: AcceptanceReport): string {
  const lines: string[] = [];
  const ctx = report.context;
  const heading = ctx.prNumber
    ? `PR #${ctx.prNumber} Automated Acceptance Report`
    : `Automated Acceptance Report (${
      ctx.headBranch ?? ctx.headSha.slice(0, 8)
    })`;

  lines.push(`# ${heading}`);
  lines.push("");
  lines.push(`- **Verdict**: **${report.verdict}**`);
  lines.push(`- **Generated**: ${report.generatedAt}`);
  if (ctx.title) lines.push(`- **Title**: ${ctx.title}`);
  if (ctx.url) lines.push(`- **URL**: ${ctx.url}`);
  lines.push(`- **Head SHA**: \`${ctx.headSha}\``);
  if (ctx.baseBranch) lines.push(`- **Base**: \`${ctx.baseBranch}\``);
  lines.push(
    `- **Changed Files**: ${ctx.changedFiles.length} | **Affected Features**: ${
      ctx.affectedFeatures.length > 0
        ? ctx.affectedFeatures.map((f) => `\`${f}\``).join(", ")
        : "(none mapped)"
    }`,
  );
  lines.push("");
  lines.push(`> ${report.summary}`);
  lines.push("");

  // Layer 1 & 2: Static & Toolchain Checks
  if (report.staticReport) {
    const sr = report.staticReport;
    lines.push(`> **${supportNotice(sr.commands)}**`, "");
    lines.push(
      `## 1. Deterministic Layer — Toolchains & Guardrails (${
        badge(sr.status)
      }, ${sr.durationMs}ms)`,
    );
    lines.push("");
    if (sr.commands.length > 0) {
      lines.push("| Check | Status | Duration | Command |");
      lines.push("| --- | --- | ---: | --- |");
      for (const c of sr.commands) {
        lines.push(
          `| ${c.name} | **${
            badge(c.status)
          }** | ${c.durationMs}ms | \`${c.command}\` |`,
        );
      }
      lines.push("");
      for (const c of sr.commands.filter((x) => x.status === "fail")) {
        lines.push(`### Failed Command: ${c.name}`);
        lines.push("```text");
        lines.push(
          c.id === "support-cases"
            ? supportNotice([c])
            : c.outputTail ?? c.summary,
        );
        lines.push("```");
        lines.push("");
      }
    }

    if (sr.findings.length === 0) {
      lines.push(
        "All custom architectural, contract, packaging, i18n, and anti-slop guardrails passed with zero findings.",
      );
      lines.push("");
    } else {
      lines.push(`### Guardrail Findings (${sr.findings.length})`);
      lines.push("");
      for (const f of sr.findings) {
        lines.push(formatFindingMd(f));
      }
      lines.push("");
    }
  }

  // Layer 3A: State-Machine Verification & State Chart
  if (report.modelReport) {
    const mr = report.modelReport;
    lines.push(
      `## 2. Formal State-Machine Verification (${
        badge(mr.status)
      }, ${mr.durationMs}ms)`,
    );
    lines.push("");
    if (!mr.liveManagerPresent) {
      lines.push(
        "`gui/live.go` not present on this checkout; skipped LiveManager state-machine verification.",
      );
      lines.push("");
    } else {
      lines.push(
        `Exhaustive BFS explored **${mr.statesExplored} reachable states** and **${mr.transitionsExplored} transitions**, extracting **${mr.extractedTransitions.length} Go state transition sites** from \`gui/live.go\` & \`gui/ffmpeg.go\`.`,
      );
      lines.push("");
      lines.push("| Invariant | Result | Detail |");
      lines.push("| --- | --- | --- |");
      for (const inv of mr.invariants) {
        lines.push(
          `| \`${inv.id}\` ${inv.name} | **${
            inv.passed ? "PASS" : "FAIL"
          }** | ${inv.detail} |`,
        );
      }
      lines.push("");
      if (mr.codeAuditFindings.length > 0) {
        lines.push("### Go State-Machine Code Audits");
        lines.push("");
        for (const f of mr.codeAuditFindings) {
          lines.push(formatFindingMd(f));
        }
        lines.push("");
      }
      lines.push("### Verified State Chart");
      lines.push("");
      lines.push("```mermaid");
      lines.push(mr.mermaid.trimEnd());
      lines.push("```");
      lines.push("");
    }
  }

  // Layer 3B: Native UI views, live harness and the OBS browser source
  if (report.runtimeReport) {
    const rr = report.runtimeReport;
    lines.push(
      `## 3. Runtime Verification, Native Views & Browser Source (${
        badge(rr.status)
      }, ${rr.durationMs}ms)`,
    );
    lines.push("");
    if (rr.browserPath) {
      lines.push(`- **Chromium**: \`${rr.browserPath}\``);
      lines.push("");
    }
    lines.push("| Scenario | Feature | Status | Duration | Details |");
    lines.push("| --- | --- | --- | ---: | --- |");
    for (const sc of rr.scenarios) {
      lines.push(
        `| ${sc.name} | \`${sc.featureId}\` | **${
          badge(sc.status)
        }** | ${sc.durationMs}ms | ${sc.details} |`,
      );
    }
    lines.push("");

    for (const sc of rr.scenarios) {
      const failed = sc.assertions.filter((a) => !a.passed);
      if (failed.length > 0) {
        lines.push(`### Failed Assertions in ${sc.name}`);
        for (const a of failed) {
          lines.push(
            `- **FAIL**: ${a.name}${a.detail ? ` — \`${a.detail}\`` : ""}`,
          );
        }
        lines.push("");
      }
    }

    if (rr.screenshots.length > 0) {
      lines.push("### Visual Verification Artifacts (Screenshots)");
      lines.push("");
      for (const s of rr.screenshots) {
        lines.push(`- **${s.caption}**: [${s.name}](file://${s.path})`);
      }
      lines.push("");
    }
  }

  lines.push("## 4. Artifact Bundle");
  lines.push("");
  lines.push(`- [report.json](file://${report.artifacts.reportJson})`);
  lines.push(`- [report.md](file://${report.artifacts.reportMd})`);
  if (report.artifacts.stateChartMmd) {
    lines.push(`- [state-chart.mmd](file://${report.artifacts.stateChartMmd})`);
  }
  lines.push(`- [viewer.html](file://${report.artifacts.viewerHtml})`);
  lines.push("");

  return lines.join("\n");
}

export function renderHtmlViewer(report: AcceptanceReport): string {
  const ctx = report.context;
  const verdictColor = report.verdict === "PASS"
    ? "#10b981"
    : report.verdict === "PASS_WITH_WARNINGS"
    ? "#f59e0b"
    : "#ef4444";

  const commandsHtml = (report.staticReport?.commands ?? [])
    .map(
      (c) =>
        `<tr>
      <td>${escHtml(c.name)}</td>
      <td><span class="pill pill-${c.status}">${badge(c.status)}</span></td>
      <td class="num">${c.durationMs}ms</td>
      <td><code>${escHtml(c.command)}</code></td>
    </tr>`,
    )
    .join("");

  const allFindings = [
    ...(report.staticReport?.findings ?? []),
    ...(report.modelReport?.codeAuditFindings ?? []),
  ];
  const findingsHtml = allFindings.length === 0
    ? `<p class="muted">Zero static or state-machine guardrail findings.</p>`
    : allFindings
      .map(
        (f) =>
          `<div class="finding finding-${f.severity}">
        <div class="finding-head">
          <span class="pill pill-${
            f.severity === "error" ? "fail" : f.severity
          }">${f.severity.toUpperCase()}</span>
          <strong><code>${escHtml(f.ruleId)}</code></strong>
          <span class="muted">${escHtml(f.file ?? "(repo)")}${
            f.line ? `:${f.line}` : ""
          }</span>
        </div>
        <p>${escHtml(f.message)}</p>
        <p class="small"><strong>Why:</strong> ${escHtml(f.why)}</p>
        <p class="small"><strong>Fix:</strong> ${escHtml(f.fix)}</p>
      </div>`,
      )
      .join("");

  const invHtml = (report.modelReport?.invariants ?? [])
    .map(
      (i) =>
        `<tr>
      <td><code>${escHtml(i.id)}</code></td>
      <td>${escHtml(i.name)}</td>
      <td><span class="pill pill-${i.passed ? "pass" : "fail"}">${
          i.passed ? "PASS" : "FAIL"
        }</span></td>
      <td>${escHtml(i.detail)}</td>
    </tr>`,
    )
    .join("");

  const scenariosHtml = (report.runtimeReport?.scenarios ?? [])
    .map(
      (s) =>
        `<tr>
      <td>${escHtml(s.name)}</td>
      <td><code>${escHtml(s.featureId)}</code></td>
      <td><span class="pill pill-${s.status}">${badge(s.status)}</span></td>
      <td class="num">${s.durationMs}ms</td>
      <td>${escHtml(s.details)}</td>
    </tr>`,
    )
    .join("");

  const shotsHtml = (report.runtimeReport?.screenshots ?? [])
    .map(
      (s) =>
        `<figure class="shot">
      <img src="screenshots/${escHtml(basename(s.path))}" alt="${
          escHtml(s.caption)
        }" />
      <figcaption>${escHtml(s.caption)}</figcaption>
    </figure>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Acceptance Viewer — ${
    escHtml(ctx.prNumber ? `PR #${ctx.prNumber}` : ctx.headSha.slice(0, 8))
  }</title>
  <style>
    :root { color-scheme: dark; --bg: #0f1117; --card: #171b24; --border: #262c3a; --text: #e6edf3; --muted: #9aa4b2; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 24px; background: var(--bg); color: var(--text); font: 14px/1.55 system-ui, -apple-system, sans-serif; }
    main { max-width: 1120px; margin: 0 auto; display: flex; flex-direction: column; gap: 20px; }
    .hero { background: var(--card); border: 1px solid var(--border); border-left: 5px solid ${verdictColor}; border-radius: 12px; padding: 20px; }
    .hero h1 { margin: 0 0 8px; font-size: 20px; }
    .meta { display: flex; flex-wrap: wrap; gap: 12px; color: var(--muted); font-size: 13px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px; }
    .card h2 { margin: 0 0 12px; font-size: 16px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; }
    td.num { text-align: right; white-space: nowrap; }
    code { background: #202634; padding: 1px 5px; border-radius: 4px; font-size: 12px; }
    pre { background: #11151d; border: 1px solid var(--border); padding: 12px; border-radius: 8px; overflow-x: auto; font-size: 12px; }
    .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; }
    .pill-pass { background: rgba(16,185,129,.18); color: #34d399; }
    .pill-warn { background: rgba(245,158,11,.18); color: #fbbf24; }
    .pill-fail { background: rgba(239,68,68,.18); color: #f87171; }
    .pill-info, .pill-skip { background: rgba(148,163,184,.18); color: #cbd5e1; }
    .finding { border: 1px solid var(--border); border-radius: 8px; padding: 12px; margin-bottom: 10px; background: #131720; }
    .finding-head { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
    .finding p { margin: 4px 0; }
    .small { font-size: 12px; color: var(--muted); }
    .muted { color: var(--muted); }
    .gallery { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; }
    .shot { margin: 0; background: #11151d; border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
    .shot img { display: block; width: 100%; height: auto; }
    .shot figcaption { padding: 8px 12px; font-size: 12px; color: var(--muted); }
  </style>
</head>
<body>
<main>
  <section class="hero">
    <h1>${
    escHtml(
      ctx.prNumber
        ? `PR #${ctx.prNumber}: ${ctx.title ?? ""}`
        : `Verification: ${ctx.headSha.slice(0, 8)}`,
    )
  }</h1>
    <div class="meta">
      <span class="pill pill-${
    report.verdict === "PASS"
      ? "pass"
      : report.verdict === "FAIL"
      ? "fail"
      : "warn"
  }">${report.verdict}</span>
      <span>SHA: <code>${escHtml(ctx.headSha.slice(0, 12))}</code></span>
      <span>Changed files: ${ctx.changedFiles.length}</span>
      <span>Features: ${
    ctx.affectedFeatures.map((f) => `<code>${escHtml(f)}</code>`).join(" ") ||
    "none"
  }</span>
    </div>
    <p>${escHtml(report.summary)}</p>
    ${
    report.staticReport
      ? `<p><strong>${
        escHtml(supportNotice(report.staticReport.commands))
      }</strong></p>`
      : ""
  }
  </section>

  <section class="card">
    <h2>1. Deterministic Toolchains</h2>
    <table><thead><tr><th>Check</th><th>Status</th><th>Time</th><th>Command</th></tr></thead><tbody>${commandsHtml}</tbody></table>
  </section>

  <section class="card">
    <h2>2. Custom Guardrail &amp; Code Audit Findings (${allFindings.length})</h2>
    ${findingsHtml}
  </section>

  ${
    report.modelReport?.liveManagerPresent
      ? `<section class="card">
    <h2>3. Formal State-Machine Model Check (${report.modelReport.statesExplored} states, ${report.modelReport.transitionsExplored} transitions)</h2>
    <table><thead><tr><th>ID</th><th>Invariant</th><th>Result</th><th>Detail</th></tr></thead><tbody>${invHtml}</tbody></table>
    <h3 style="margin-top:14px;font-size:14px;">State Chart (Mermaid)</h3>
    <pre>${escHtml(report.modelReport.mermaid)}</pre>
  </section>`
      : ""
  }

  <section class="card">
    <h2>4. Runtime Verification, Native Views &amp; Browser Source</h2>
    <table><thead><tr><th>Scenario</th><th>Feature</th><th>Status</th><th>Time</th><th>Details</th></tr></thead><tbody>${scenariosHtml}</tbody></table>
  </section>

  ${
    shotsHtml
      ? `<section class="card"><h2>5. Visual Verification Artifacts</h2><div class="gallery">${shotsHtml}</div></section>`
      : ""
  }
</main>
</body>
</html>`;
}

export async function writeArtifacts(
  report: AcceptanceReport,
): Promise<void> {
  const { runDir, reportJson, reportMd, stateChartMmd, viewerHtml } =
    report.artifacts;
  await Deno.mkdir(runDir, { recursive: true });
  await Deno.writeTextFile(
    reportJson,
    JSON.stringify(report, null, 2) + "\n",
  );
  await Deno.writeTextFile(reportMd, renderMarkdownReport(report));
  if (stateChartMmd && report.modelReport?.mermaid) {
    await Deno.writeTextFile(stateChartMmd, report.modelReport.mermaid);
  }
  await Deno.writeTextFile(viewerHtml, renderHtmlViewer(report));
}

export function buildArtifactPaths(runDir: string, includeStateChart: boolean) {
  return {
    runDir,
    reportJson: join(runDir, "report.json"),
    reportMd: join(runDir, "report.md"),
    stateChartMmd: includeStateChart
      ? join(runDir, "state-chart.mmd")
      : undefined,
    viewerHtml: join(runDir, "viewer.html"),
    screenshots: [] as string[],
  };
}
