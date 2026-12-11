/**
 * Completeness contract for visual-detection evaluation artifacts.
 *
 * A report may only claim a pass/summary when it carries every piece a human
 * can independently verify:
 *
 *   1. Precision and Recall (the event metric, not frame accuracy),
 *   2. adjacent-frame confidence jitter (a metric or the raw samples), and
 *   3. per-frame review galleries for both hit frames and missed frames inside
 *      the enemy-death gating window.
 *
 * Missing files are not "unknown" — they make the report inadmissible, because
 * a number without its review gallery cannot be audited after the fact.
 */
import { isAbsolute, resolve } from "node:path";

export type ReportVerdict = "pass" | "fail" | "incomplete";

export interface EvalReportIssue {
  code: string;
  field: string;
  message: string;
}

export interface JitterSummary {
  metric: string | null;
  samples: number;
}

export interface EvalReportAudit {
  tool: "eval_report_gate";
  schema_version: number;
  admissible: boolean;
  verdict: ReportVerdict;
  claimed_verdict: string | null;
  precision: number | null;
  recall: number | null;
  jitter: JitterSummary;
  hit_frames: number;
  missed_gate_frames: number;
  checked_files: number;
  issues: EvalReportIssue[];
}

export interface EvalReportAuditOptions {
  /** Base directory for relative gallery paths (usually the report's dir). */
  reportDir?: string;
  /** Verify that every gallery path exists on disk. */
  checkFiles?: boolean;
}

const IMAGE_EXT = /\.(?:png|jpe?g|webp|bmp|gif)$/i;
const HIT_KEYS = ["hits", "hit_frames"] as const;
const MISS_KEYS = [
  "missed_enemy_death_window",
  "enemy_death_missed",
  "missed_in_enemy_death_window",
] as const;
const JITTER_KEYS = ["confidence_jitter", "adjacent_frame_jitter"] as const;
const JITTER_METRIC_KEYS = [
  "mean_abs_delta",
  "p95_abs_delta",
  "max_abs_delta",
  "stddev",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asMetric(value: unknown): number | null {
  const number = asNumber(value);
  return number !== null && number >= 0 && number <= 1 ? number : null;
}

function issue(
  issues: EvalReportIssue[],
  code: string,
  field: string,
  message: string,
): void {
  issues.push({ code, field, message });
}

function readMetric(
  metrics: Record<string, unknown> | null,
  key: "precision" | "recall",
  issues: EvalReportIssue[],
): number | null {
  if (!metrics || !Object.hasOwn(metrics, key)) {
    issue(
      issues,
      `metrics.${key}.missing`,
      `metrics.${key}`,
      `report is missing ${key}`,
    );
    return null;
  }
  const value = asMetric(metrics[key]);
  if (value === null) {
    issue(
      issues,
      `metrics.${key}.invalid`,
      `metrics.${key}`,
      `${key} must be a finite number in [0, 1]`,
    );
  }
  return value;
}

function readJitter(
  raw: Record<string, unknown>,
  issues: EvalReportIssue[],
): JitterSummary {
  let container: Record<string, unknown> | null = null;
  for (const key of JITTER_KEYS) {
    if (!Object.hasOwn(raw, key)) continue;
    if (!isRecord(raw[key])) {
      issue(
        issues,
        "metrics.jitter.invalid",
        key,
        `${key} must be an object with a jitter metric or samples`,
      );
      return { metric: null, samples: 0 };
    }
    container = raw[key] as Record<string, unknown>;
    break;
  }
  if (!container) {
    issue(
      issues,
      "metrics.jitter.missing",
      "confidence_jitter",
      "report is missing adjacent-frame confidence jitter (metric or samples)",
    );
    return { metric: null, samples: 0 };
  }

  let metric: string | null = null;
  for (const key of JITTER_METRIC_KEYS) {
    if (!Object.hasOwn(container, key)) continue;
    const value = asNumber(container[key]);
    if (value === null || value < 0) {
      issue(
        issues,
        "metrics.jitter.invalid",
        `confidence_jitter.${key}`,
        `${key} must be a finite non-negative number`,
      );
      continue;
    }
    if (!metric) metric = key;
  }

  let sampleCount = 0;
  if (Object.hasOwn(container, "samples")) {
    const samples = container.samples;
    if (!Array.isArray(samples)) {
      issue(
        issues,
        "metrics.jitter.invalid",
        "confidence_jitter.samples",
        "samples must be an array of per-frame confidences",
      );
    } else {
      const values = samples.map(asMetric);
      if (values.some((value) => value === null)) {
        issue(
          issues,
          "metrics.jitter.invalid",
          "confidence_jitter.samples",
          "every jitter sample must be a confidence in [0, 1]",
        );
      } else if (values.length >= 2) {
        sampleCount = values.length;
        if (!metric) metric = "adjacent_abs_delta";
      } else {
        issue(
          issues,
          "metrics.jitter.invalid",
          "confidence_jitter.samples",
          "at least two adjacent-frame samples are required",
        );
      }
    }
  }

  if (!metric) {
    issue(
      issues,
      "metrics.jitter.missing",
      "confidence_jitter",
      "jitter needs mean_abs_delta/p95_abs_delta/max_abs_delta/stddev or >=2 samples",
    );
  }
  return { metric, samples: sampleCount };
}

function readGallery(
  frameSamples: Record<string, unknown>,
  keys: readonly string[],
  codeKey: string,
  field: string,
  label: string,
  issues: EvalReportIssue[],
): string[] {
  let value: unknown;
  for (const key of keys) {
    if (Object.hasOwn(frameSamples, key)) {
      value = frameSamples[key];
      field = key;
      break;
    }
  }
  if (value === undefined) {
    issue(
      issues,
      `frame_samples.${codeKey}.missing`,
      field,
      `report is missing the ${label} review gallery`,
    );
    return [];
  }
  if (!Array.isArray(value)) {
    issue(
      issues,
      `frame_samples.${codeKey}.invalid`,
      field,
      `${field} must be an array of image paths`,
    );
    return [];
  }
  const paths = value.filter((item): item is string =>
    typeof item === "string" && item.trim() !== ""
  );
  if (paths.length !== value.length) {
    issue(
      issues,
      `frame_samples.${codeKey}.invalid`,
      field,
      `${field} must contain only non-empty path strings`,
    );
  }
  if (paths.length === 0) {
    issue(
      issues,
      `frame_samples.${codeKey}.empty`,
      field,
      `${field} needs at least one sampled frame`,
    );
  }
  for (const path of paths) {
    if (!IMAGE_EXT.test(path)) {
      issue(
        issues,
        `frame_samples.${codeKey}.invalid`,
        field,
        `sample path is not an image: ${path}`,
      );
    }
  }
  return paths;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const stat = await Deno.stat(path);
    return stat.isFile;
  } catch {
    return false;
  }
}

/**
 * Audit a report object and say whether its pass claim is admissible.
 *
 * Structural problems are blocking. With `checkFiles`, missing gallery images
 * are blocking too; callers that only carry a manifest may disable it.
 */
export async function auditEvalReport(
  raw: unknown,
  opts: EvalReportAuditOptions = {},
): Promise<EvalReportAudit> {
  const issues: EvalReportIssue[] = [];
  const result: EvalReportAudit = {
    tool: "eval_report_gate",
    schema_version: 1,
    admissible: false,
    verdict: "incomplete",
    claimed_verdict: null,
    precision: null,
    recall: null,
    jitter: { metric: null, samples: 0 },
    hit_frames: 0,
    missed_gate_frames: 0,
    checked_files: 0,
    issues,
  };

  if (!isRecord(raw)) {
    issue(issues, "report.invalid", "$", "report must be a JSON object");
    return result;
  }

  if (Object.hasOwn(raw, "verdict")) {
    if (typeof raw.verdict !== "string") {
      issue(
        issues,
        "verdict.invalid",
        "verdict",
        "verdict must be a string when present",
      );
    } else {
      result.claimed_verdict = raw.verdict;
      if (!["pass", "fail", "incomplete"].includes(raw.verdict)) {
        issue(
          issues,
          "verdict.invalid",
          "verdict",
          `unknown verdict "${raw.verdict}"`,
        );
      }
    }
  }

  const metrics = isRecord(raw.metrics) ? raw.metrics : null;
  if (!metrics) {
    issue(
      issues,
      "metrics.missing",
      "metrics",
      "report must carry a metrics object",
    );
  }
  result.precision = readMetric(metrics, "precision", issues);
  result.recall = readMetric(metrics, "recall", issues);
  result.jitter = readJitter(raw, issues);

  if (!Object.hasOwn(raw, "frame_samples") || !isRecord(raw.frame_samples)) {
    issue(
      issues,
      "frame_samples.missing",
      "frame_samples",
      "report must carry a frame_samples object",
    );
  } else {
    const frameSamples = raw.frame_samples;
    const hits = readGallery(
      frameSamples,
      HIT_KEYS,
      "hits",
      "hits",
      "hit frames",
      issues,
    );
    const misses = readGallery(
      frameSamples,
      MISS_KEYS,
      "missed_enemy_death_window",
      "missed_enemy_death_window",
      "missed enemy-death frames",
      issues,
    );
    result.hit_frames = hits.length;
    result.missed_gate_frames = misses.length;

    if (opts.checkFiles) {
      const base = opts.reportDir ? resolve(opts.reportDir) : Deno.cwd();
      for (const path of [...hits, ...misses]) {
        if (!IMAGE_EXT.test(path)) continue;
        const resolved = isAbsolute(path) ? path : resolve(base, path);
        result.checked_files++;
        if (!(await fileExists(resolved))) {
          issue(
            issues,
            "frame_samples.missing_file",
            "frame_samples",
            `sample image does not exist: ${path}`,
          );
        }
      }
    }
  }

  result.admissible = issues.length === 0;
  if (result.claimed_verdict === "pass" && !result.admissible) {
    issue(
      issues,
      "claim.not_admitted",
      "verdict",
      "report claims pass but is missing mandatory evaluation evidence",
    );
    result.admissible = false;
  }
  if (result.claimed_verdict === "fail") {
    result.verdict = "fail";
  } else if (result.admissible) {
    result.verdict = "pass";
  } else if (result.claimed_verdict === "pass") {
    result.verdict = "fail";
  } else {
    result.verdict = "incomplete";
  }
  return result;
}

export class EvalReportContractError extends Error {
  readonly audit: EvalReportAudit;

  constructor(audit: EvalReportAudit) {
    super(
      "evaluation report is inadmissible:\n" +
        audit.issues.map((entry) => `- [${entry.code}] ${entry.message}`).join(
          "\n",
        ),
    );
    this.name = "EvalReportContractError";
    this.audit = audit;
  }
}

export async function assertEvalReportAdmissible(
  raw: unknown,
  opts: EvalReportAuditOptions = {},
): Promise<EvalReportAudit> {
  const audit = await auditEvalReport(raw, opts);
  if (!audit.admissible) throw new EvalReportContractError(audit);
  return audit;
}

export function formatEvalReportAudit(audit: EvalReportAudit): string {
  const lines = [
    `Eval report — ${audit.verdict.toUpperCase()} (${
      audit.admissible ? "admissible" : "inadmissible"
    })`,
    `precision: ${audit.precision ?? "missing"} · recall: ${
      audit.recall ?? "missing"
    }`,
    `jitter: ${audit.jitter.metric ?? "missing"}${
      audit.jitter.samples ? ` (${audit.jitter.samples} samples)` : ""
    }`,
    `galleries: ${audit.hit_frames} hit / ${audit.missed_gate_frames} enemy-death miss`,
  ];
  if (audit.checked_files > 0) {
    lines.push(`files verified: ${audit.checked_files}`);
  }
  if (audit.issues.length > 0) {
    lines.push("Issues:");
    for (const entry of audit.issues) {
      lines.push(`  - [${entry.code}] ${entry.message}`);
    }
  }
  return lines.join("\n");
}
