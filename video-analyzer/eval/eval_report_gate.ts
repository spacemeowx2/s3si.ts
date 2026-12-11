/**
 * CLI for the visual-evaluation report completeness contract.
 *
 *   deno task audit:eval-report --report artifacts/yolo-eval/report.json
 *
 * Exits 1 unless the report carries Precision, Recall, confidence jitter and
 * both review galleries (hit frames + missed enemy-death-window frames).
 */
import { dirname, resolve } from "node:path";
import {
  auditEvalReport,
  type EvalReportAudit,
  formatEvalReportAudit,
} from "./eval_report.ts";

function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function usage(): string {
  return [
    "Visual evaluation report gate",
    "",
    "Usage:",
    "  deno run -A video-analyzer/eval/eval_report_gate.ts --report <path> [--out <path>] [--json] [--no-check-files]",
    "",
    "Required: metrics.precision, metrics.recall, confidence_jitter and",
    "frame_samples.hits + frame_samples.missed_enemy_death_window.",
    "Exit codes: 0 admissible, 1 inadmissible, 2 bad input.",
  ].join("\n");
}

/** Testable CLI entry point. Returns the exit code instead of exiting. */
export async function runEvalReportCli(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    return 0;
  }
  const reportPath = flagValue(argv, "--report");
  if (!reportPath) {
    console.error(usage());
    return 2;
  }
  const resolved = resolve(reportPath);
  let raw: unknown;
  try {
    raw = JSON.parse(await Deno.readTextFile(resolved));
  } catch (error) {
    console.error(
      `${reportPath}: cannot read report (${
        error instanceof Error ? error.message : String(error)
      })`,
    );
    return 2;
  }

  const audit: EvalReportAudit = await auditEvalReport(raw, {
    reportDir: dirname(resolved),
    checkFiles: !argv.includes("--no-check-files"),
  });
  const out = flagValue(argv, "--out");
  if (out) {
    await Deno.mkdir(dirname(resolve(out)), { recursive: true });
    await Deno.writeTextFile(
      out,
      JSON.stringify(audit, null, 2) + "\n",
    );
  }
  if (argv.includes("--json")) {
    console.log(JSON.stringify(audit, null, 2));
  } else {
    console.log(formatEvalReportAudit(audit));
  }
  return audit.admissible ? 0 : 1;
}

if (import.meta.main) {
  Deno.exit(await runEvalReportCli(Deno.args));
}
