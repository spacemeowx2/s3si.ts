import { join, resolve } from "node:path";
import { findChromiumBinary } from "./cdp.ts";
import { runStaticGuardrails } from "./guardrails.ts";
import { buildArtifactPaths, supportNotice, writeArtifacts } from "./report.ts";
import { runNativeUIRuntime } from "./runtime-native.ts";
import {
  verifyCameraSyntheticFfmpeg,
  verifyModelsRuntime,
  verifyOverlayHtmlCdp,
} from "./runtime-live.ts";
import { runUiRegression } from "./ui-regression.ts";
import { runModelCheck } from "./state-machine.ts";
import type {
  AcceptanceReport,
  RuntimeReport,
  RuntimeScenarioResult,
} from "./types.ts";
import {
  loadFeatureMap,
  prepareContext,
  removeWorktree,
  REPO_ROOT,
} from "./worktree.ts";

interface CliArgs {
  subcommand: string;
  pr?: number;
  ref?: string;
  target?: string;
  out?: string;
  uiOut?: string;
  keepWorktree: boolean;
  skipRuntime: boolean;
  skipCommands: boolean;
  strict: boolean;
  json: boolean;
  force: boolean;
  buildGui: boolean;
  baseRef?: string;
  noBase: boolean;
  captureOnly: boolean;
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    subcommand: "run",
    keepWorktree: false,
    skipRuntime: false,
    skipCommands: false,
    strict: false,
    json: false,
    force: false,
    buildGui: false,
    noBase: false,
    captureOnly: false,
  };

  let i = 0;
  if (argv[0] && !argv[0].startsWith("-")) {
    args.subcommand = argv[0];
    i = 1;
  }

  for (; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case "--pr":
        args.pr = Number(argv[++i]);
        break;
      case "--ref":
        args.ref = argv[++i];
        break;
      case "--target":
        args.target = argv[++i];
        break;
      case "--out":
        args.out = argv[++i];
        break;
      case "--ui-out":
        args.uiOut = argv[++i];
        break;
      case "--force":
        args.force = true;
        break;
      case "--build-gui":
        args.buildGui = true;
        break;
      case "--base-ref":
        args.baseRef = argv[++i];
        break;
      case "--no-base":
        args.noBase = true;
        break;
      case "--capture-only":
        args.captureOnly = true;
        break;
      case "--keep-worktree":
        args.keepWorktree = true;
        break;
      case "--skip-runtime":
        args.skipRuntime = true;
        break;
      case "--skip-commands":
        args.skipCommands = true;
        break;
      case "--strict":
        args.strict = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "--help":
      case "-h":
        printHelp();
        Deno.exit(0);
        break;
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }
  return args;
}

function printHelp(): void {
  console.log(
    `s3si.ts Automated Acceptance CLI

Usage:
  deno task accept [run|prepare|static|model-check|runtime|feature-map|ui|cleanup] [options]

Options:
  --pr <number>      Verify a GitHub PR in an isolated worktree under .accept/worktrees/
  --ref <git-ref>    Verify any git ref/branch in an isolated worktree
  --target <dir>     Verify an existing checkout directory (default: current repo)
  --out <dir>        Output directory for verification artifacts (default: .accept/runs/<id>)
  --ui-out <dir>     Output directory for UI regression artifacts (default: artifacts/ui-regression)
  --force            Run the UI gate even when no UI files changed
  --build-gui        Build gui/dist when missing (ui mode)
  --base-ref <ref>   Compare against this ref's screenshots (default: origin/main)
  --no-base          Never build a main-branch screenshot comparison
  --capture-only     Capture screenshots only, do not compare (ui mode)
  --keep-worktree    Keep the temporary PR/ref worktree after run completes
  --skip-commands    In static mode, run custom guardrails only (skip build/test toolchains)
  --skip-runtime     Skip CDP browser & live harness runtime checks
  --strict           Exit non-zero on warnings as well as errors
  --json             Print raw JSON result to stdout`,
  );
}

async function runRuntimeSuite(
  targetDir: string,
  outDir: string,
): Promise<RuntimeReport> {
  const t0 = performance.now();
  const screenshotsDir = join(outDir, "screenshots");
  await Deno.mkdir(screenshotsDir, { recursive: true });

  const browserPath = await findChromiumBinary();
  const scenarios: RuntimeScenarioResult[] = [];
  const fuzz = null;
  const screenshots: Array<{ name: string; path: string; caption: string }> =
    [];

  // 1. Live-analyzer backend runtime checks (models mirror + synthetic ffmpeg camera).
  scenarios.push(await verifyModelsRuntime(targetDir));
  scenarios.push(await verifyCameraSyntheticFfmpeg(targetDir));

  // 2. Native UI view tests: the app shell no longer has a page to drive, so
  //    its runtime checks render the Go views in ui.Tester and write PNGs.
  const nativeRes = await runNativeUIRuntime(targetDir, screenshotsDir);
  scenarios.push(nativeRes.scenario);
  screenshots.push(...nativeRes.screenshots);

  // 3. OBS overlay.html still runs in Chromium: it is a browser source, not
  //    part of the native window.
  if (browserPath) {
    const overlayRes = await verifyOverlayHtmlCdp(
      targetDir,
      screenshotsDir,
      browserPath,
    );
    scenarios.push(overlayRes.scenario);
    if (overlayRes.screenshot) screenshots.push(overlayRes.screenshot);
  } else {
    scenarios.push({
      id: "cdp-browser-missing",
      name: "Chromium CDP Runtime Driver",
      featureId: "gui.live-workspace",
      status: "warn",
      durationMs: 0,
      details:
        "No Chromium binary found; the OBS overlay CDP check was skipped. Set CHROME_BIN or install Playwright chromium.",
      screenshots: [],
      assertions: [{ name: "Chromium binary discovered", passed: false }],
    });
  }

  const hasFail = scenarios.some((s) => s.status === "fail");
  const hasWarn = scenarios.some((s) => s.status === "warn");

  return {
    status: hasFail ? "fail" : hasWarn ? "warn" : "pass",
    durationMs: Math.round(performance.now() - t0),
    browserPath,
    scenarios,
    fuzz,
    screenshots,
  };
}

function makeRunDir(args: CliArgs): string {
  if (args.out) return resolve(args.out);
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
  const tag = args.pr !== undefined
    ? `pr-${args.pr}-${stamp}`
    : args.ref
    ? `ref-${args.ref.replaceAll(/[^a-zA-Z0-9._-]/g, "_")}-${stamp}`
    : `workspace-${stamp}`;
  return join(REPO_ROOT, ".accept", "runs", tag);
}

function computeVerdict(
  staticStatus?: string,
  modelStatus?: string,
  runtimeStatus?: string,
): "PASS" | "PASS_WITH_WARNINGS" | "FAIL" {
  const statuses = [staticStatus, modelStatus, runtimeStatus].filter(Boolean);
  if (statuses.includes("fail")) return "FAIL";
  if (statuses.includes("warn")) return "PASS_WITH_WARNINGS";
  return "PASS";
}

export function acceptanceHeader(report: AcceptanceReport): string {
  return [
    "=== s3si.ts Automated Acceptance ===",
    `Verdict:  ${report.verdict}`,
    `Summary:  ${report.summary}`,
    supportNotice(report.staticReport?.commands ?? []),
  ].join("\n");
}

async function main(): Promise<void> {
  const args = parseCliArgs(Deno.args);

  if (args.subcommand === "cleanup") {
    if (args.pr === undefined) {
      throw new Error("cleanup requires --pr <number>");
    }
    const dir = join(REPO_ROOT, ".accept", "worktrees", `pr-${args.pr}`);
    await removeWorktree(dir);
    console.log(`Cleaned up worktree: ${dir}`);
    return;
  }

  if (args.subcommand === "feature-map") {
    const fm = await loadFeatureMap();
    if (args.json) {
      console.log(JSON.stringify(fm, null, 2));
    } else {
      for (const f of fm.features) {
        console.log(`${f.id} — ${f.title}`);
        console.log(`  Paths: ${f.ownerPaths.join(", ")}`);
        console.log(`  Verifiers: ${f.verifiers.join(", ")}`);
      }
    }
    return;
  }

  if (args.subcommand === "ui") {
    const target = resolve(args.target ?? REPO_ROOT);
    const outDir = resolve(
      args.uiOut ?? join(target, "artifacts", "ui-regression"),
    );
    const rep = await runUiRegression({
      targetDir: target,
      outDir,
      force: args.force,
      buildGui: args.buildGui,
      baseRef: args.baseRef,
      noBase: args.noBase,
      captureOnly: args.captureOnly,
    });
    if (args.json) {
      console.log(JSON.stringify(rep, null, 2));
    } else {
      console.log(
        `UI: ${rep.status.toUpperCase()} — ${rep.scenarios.length} scenario(s), artifacts in ${outDir}`,
      );
      if (rep.skippedReason) console.log(`  ${rep.skippedReason}`);
      for (const s of rep.scenarios) {
        console.log(
          `  [${s.status.toUpperCase()}] ${s.id} (${s.durationMs}ms): ${s.details}`,
        );
      }
    }
    if (rep.status === "fail") Deno.exit(1);
    return;
  }

  if (args.subcommand === "prepare") {
    const ctx = await prepareContext({
      pr: args.pr,
      ref: args.ref,
      target: args.target,
      installGuiDeps: true,
    });
    console.log(JSON.stringify(ctx, null, 2));
    return;
  }

  if (args.subcommand === "static") {
    const target = resolve(args.target ?? REPO_ROOT);
    const rep = await runStaticGuardrails(target, {
      skipCommands: args.skipCommands,
    });
    if (args.json) {
      console.log(JSON.stringify(rep, null, 2));
    } else {
      console.log(
        `STATIC: ${rep.status.toUpperCase()} (${rep.durationMs}ms) — ${rep.commands.length} commands, ${rep.findings.length} guardrail findings`,
      );
      console.log(supportNotice(rep.commands));
      for (const c of rep.commands) {
        console.log(
          `  [${c.status.toUpperCase()}] ${c.name} (${c.durationMs}ms)`,
        );
      }
      for (const f of rep.findings) {
        console.log(
          `  [${f.severity.toUpperCase()}] ${f.ruleId} (${f.file ?? "repo"}${
            f.line ? `:${f.line}` : ""
          }): ${f.message}`,
        );
        console.log(`    Fix: ${f.fix}`);
      }
    }
    if (rep.status === "fail" || (args.strict && rep.status === "warn")) {
      Deno.exit(1);
    }
    return;
  }

  if (args.subcommand === "model-check") {
    const target = resolve(args.target ?? REPO_ROOT);
    const rep = await runModelCheck(target);
    if (args.json) {
      console.log(JSON.stringify(rep, null, 2));
    } else {
      console.log(
        `MODEL-CHECK: ${rep.status.toUpperCase()} — ${rep.statesExplored} states, ${rep.transitionsExplored} transitions, ${rep.extractedTransitions.length} Go transitions`,
      );
      for (const inv of rep.invariants) {
        console.log(
          `  [${
            inv.passed ? "PASS" : "FAIL"
          }] ${inv.id} ${inv.name}: ${inv.detail}`,
        );
      }
      for (const f of rep.codeAuditFindings) {
        console.log(
          `  [${f.severity.toUpperCase()}] ${f.ruleId} (${f.file}:${f.line}): ${f.message}`,
        );
      }
    }
    if (rep.status === "fail" || (args.strict && rep.status === "warn")) {
      Deno.exit(1);
    }
    return;
  }

  if (args.subcommand === "runtime") {
    const target = resolve(args.target ?? REPO_ROOT);
    const outDir = makeRunDir(args);
    const rep = await runRuntimeSuite(target, outDir);
    if (args.json) {
      console.log(JSON.stringify(rep, null, 2));
    } else {
      console.log(
        `RUNTIME: ${rep.status.toUpperCase()} (${rep.durationMs}ms) — artifacts in ${outDir}`,
      );
      for (const s of rep.scenarios) {
        console.log(
          `  [${s.status.toUpperCase()}] ${s.name} (${s.durationMs}ms): ${s.details}`,
        );
      }
    }
    if (rep.status === "fail") Deno.exit(1);
    return;
  }

  if (args.subcommand !== "run") {
    throw new Error(`Unknown subcommand: ${args.subcommand}`);
  }

  const runDir = makeRunDir(args);
  await Deno.mkdir(runDir, { recursive: true });
  const ctx = await prepareContext({
    pr: args.pr,
    ref: args.ref,
    target: args.target,
    installGuiDeps: true,
  });

  try {
    const staticReport = await runStaticGuardrails(ctx.targetDir, {
      skipCommands: args.skipCommands,
    });
    const modelReport = await runModelCheck(ctx.targetDir);
    const runtimeReport = args.skipRuntime
      ? undefined
      : await runRuntimeSuite(ctx.targetDir, runDir);

    const verdict = computeVerdict(
      staticReport.status,
      modelReport.status,
      runtimeReport?.status,
    );

    const failCount = staticReport.commands.filter((c) =>
      c.status === "fail"
    ).length +
      staticReport.findings.filter((f) => f.severity === "error").length +
      modelReport.invariants.filter((i) => !i.passed).length +
      modelReport.codeAuditFindings.filter((f) => f.severity === "error")
        .length +
      (runtimeReport?.scenarios.filter((s) => s.status === "fail").length ?? 0);

    const warnCount = staticReport.findings.filter((f) =>
      f.severity === "warn"
    ).length +
      modelReport.codeAuditFindings.filter((f) => f.severity === "warn").length;

    const summary = verdict === "PASS"
      ? "All deterministic checks, formal state-machine invariants, and runtime CDP/live verifications passed."
      : verdict === "PASS_WITH_WARNINGS"
      ? `All hard gates passed (0 failures), with ${warnCount} warning(s) flagged for review or follow-up hardening.`
      : `Verification failed with ${failCount} hard failure(s) and ${warnCount} warning(s). Fix root causes before merge.`;

    const artifacts = buildArtifactPaths(
      runDir,
      modelReport.liveManagerPresent,
    );
    artifacts.screenshots = (runtimeReport?.screenshots ?? []).map((s) =>
      s.path
    );

    const report: AcceptanceReport = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      verdict,
      summary,
      context: ctx,
      staticReport,
      modelReport,
      runtimeReport,
      artifacts,
    };

    await writeArtifacts(report);

    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(acceptanceHeader(report));
      console.log(`Features: ${ctx.affectedFeatures.join(", ") || "(none)"}`);
      console.log(
        `Static:   ${staticReport.status.toUpperCase()} (${staticReport.commands.length} toolchains, ${staticReport.findings.length} findings)`,
      );
      console.log(
        `Model:    ${modelReport.status.toUpperCase()} (${modelReport.statesExplored} states, ${modelReport.invariants.length} invariants, ${modelReport.codeAuditFindings.length} audits)`,
      );
      if (runtimeReport) {
        console.log(
          `Runtime:  ${runtimeReport.status.toUpperCase()} (${runtimeReport.scenarios.length} scenarios, ${runtimeReport.screenshots.length} screenshots)`,
        );
      }
      console.log(`Report:   ${artifacts.reportMd}`);
      console.log(`Viewer:   ${artifacts.viewerHtml}`);
      console.log(`JSON:     ${artifacts.reportJson}`);
    }

    if (verdict === "FAIL" || (args.strict && verdict !== "PASS")) {
      Deno.exit(1);
    }
  } finally {
    if (ctx.worktreeCreated && !args.keepWorktree) {
      await removeWorktree(ctx.targetDir);
    }
  }
}

if (import.meta.main) {
  await main();
}
