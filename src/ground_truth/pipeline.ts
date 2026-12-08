/**
 * The offline pipeline: align, diff, correct, report.
 *
 * Everything here is a pure function over data plus a directory to write to,
 * so a test can run the whole thing on fixtures and a user can re-run it
 * against stored truth without touching the network.
 */

import {
  alignLocalMatch,
  type AlignOptions,
  DEFAULT_ALIGN_OPTIONS,
} from "./align.ts";
import { correctionsFromDiff, correctionsToJsonl } from "./corrections.ts";
import { DEFAULT_DIFF_OPTIONS, diffMatch, type DiffOptions } from "./diff.ts";
import { denoFs, type GroundTruthFs } from "./fs.ts";
import { renderReport, summarize } from "./report.ts";
import type {
  CorrectionSample,
  DiffSummary,
  LocalObservation,
  MatchDiff,
  TruthBattle,
} from "./types.ts";

export type BuildOptions = {
  align?: AlignOptions;
  diff?: DiffOptions;
};

export type BuiltDiff = {
  diff: MatchDiff;
  truth: TruthBattle | null;
  corrections: CorrectionSample[];
};

/** One local observation against the whole truth set. */
export function buildDiff(
  local: LocalObservation,
  truths: TruthBattle[],
  options: BuildOptions = {},
  now: Date = new Date(),
): BuiltDiff {
  const alignment = alignLocalMatch(
    local,
    truths,
    options.align ?? DEFAULT_ALIGN_OPTIONS,
  );

  if (alignment.status !== "matched" || alignment.battle_id == null) {
    const diff: MatchDiff = {
      match_id: local.match_id,
      truth_battle_id: null,
      truth_source: null,
      verdict: alignment.status === "ambiguous" ? "ambiguous" : "unaligned",
      alignment,
      fields: [],
      events: [],
      notes: alignment.status === "ambiguous"
        ? ["two truth records fit equally well; nothing is compared"]
        : ["no truth record for this recording"],
      generated_at: now.toISOString(),
    };
    return { diff, truth: null, corrections: correctionsFromDiff(diff, now) };
  }

  const truth =
    truths.find((entry) => entry.battle_id === alignment.battle_id) ?? null;
  if (!truth) {
    const diff: MatchDiff = {
      match_id: local.match_id,
      truth_battle_id: alignment.battle_id,
      truth_source: null,
      verdict: "unaligned",
      alignment,
      fields: [],
      events: [],
      notes: ["aligned id is missing from the truth set"],
      generated_at: now.toISOString(),
    };
    return { diff, truth: null, corrections: correctionsFromDiff(diff, now) };
  }

  const diff = diffMatch(
    local,
    truth,
    alignment,
    options.diff ?? DEFAULT_DIFF_OPTIONS,
    now,
  );
  return { diff, truth, corrections: correctionsFromDiff(diff, now) };
}

/** File-system-safe id, so a replay name cannot escape the output folder. */
export function safeName(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned === "" ? "unnamed" : cleaned.slice(0, 120);
}

async function ensureDir(fs: GroundTruthFs, path: string): Promise<void> {
  await fs.mkdir(path);
}

export type RunDiffInput = {
  truths: TruthBattle[];
  locals: LocalObservation[];
  outDir: string;
  options?: BuildOptions;
  fs?: GroundTruthFs;
  now?: Date;
  truthSources?: string[];
  localSources?: string[];
  notes?: string[];
};

export type RunDiffResult = {
  diffs: MatchDiff[];
  corrections: CorrectionSample[];
  summary: DiffSummary;
  report: string;
};

export async function runDiff({
  truths,
  locals,
  outDir,
  options = {},
  fs = denoFs,
  now = new Date(),
  truthSources = [],
  localSources = [],
  notes = [],
}: RunDiffInput): Promise<RunDiffResult> {
  // Two producers can observe the same recording (live events and scanner
  // labels). Keep both by qualifying the id instead of overwriting one.
  const idCounts = new Map<string, number>();
  for (const local of locals) {
    idCounts.set(local.match_id, (idCounts.get(local.match_id) ?? 0) + 1);
  }
  const uniqueLocals = locals.map((local) =>
    (idCounts.get(local.match_id) ?? 0) > 1
      ? { ...local, match_id: `${local.match_id}@${local.source}` }
      : local
  );

  const built = uniqueLocals.map((local) =>
    buildDiff(local, truths, options, now)
  );
  const diffs = built.map((entry) => entry.diff);

  // Stable order keeps re-runs diff-clean.
  diffs.sort((a, b) => a.match_id.localeCompare(b.match_id));
  const corrections = built
    .flatMap((entry) => entry.corrections)
    .sort((a, b) =>
      a.match_id === b.match_id
        ? a.field.localeCompare(b.field)
        : a.match_id.localeCompare(b.match_id)
    );

  const summary = summarize(diffs, corrections);
  const report = renderReport({
    diffs,
    corrections,
    generated_at: now.toISOString(),
    truth_sources: truthSources,
    local_sources: localSources,
    notes,
  });

  await ensureDir(fs, outDir);
  await ensureDir(fs, `${outDir}/diffs`);
  await ensureDir(fs, `${outDir}/corrections`);

  for (const diff of diffs) {
    await fs.writeTextFile(
      `${outDir}/diffs/${safeName(diff.match_id)}.json`,
      JSON.stringify(diff, null, 2),
    );
    const samples = corrections.filter((sample) =>
      sample.match_id === diff.match_id
    );
    await fs.writeTextFile(
      `${outDir}/corrections/${safeName(diff.match_id)}.jsonl`,
      correctionsToJsonl(samples),
    );
  }

  await fs.writeTextFile(
    `${outDir}/diffs/index.jsonl`,
    diffs.map((diff) => JSON.stringify(diff)).join("\n") +
      (diffs.length > 0 ? "\n" : ""),
  );
  await fs.writeTextFile(
    `${outDir}/corrections.jsonl`,
    correctionsToJsonl(corrections),
  );
  await fs.writeTextFile(`${outDir}/REPORT.md`, report);

  return { diffs, corrections, summary, report };
}
