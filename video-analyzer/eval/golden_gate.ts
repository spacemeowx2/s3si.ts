/**
 * Golden-clip AB gate for the live analyzer.
 *
 * One command runs the same clips through two checkouts and produces:
 *
 *   - K/A/D counts per clip, exact-match accuracy and mean absolute error
 *   - coverage for the four ranked modes and the four UI languages
 *   - ms/frame per clip with an absolute redline and a regression redline
 *   - a structured JSON report plus a Markdown table for the PR evidence pack
 *
 * Media is never silently skipped.  Each clip is resolved from an environment
 * variable, a local path, then the `SpaceI5-950` LAN mount; a clip with no
 * local file is reported as `missing_local_media`, and a clip without truth is
 * `missing_truth`.  The overall verdict becomes `incomplete`, not `pass`.
 *
 * Examples:
 *
 *   # Compare origin/main against this checkout over every available clip.
 *   deno run -A video-analyzer/eval/golden_gate.ts --main-ref origin/main
 *
 *   # Only current, and only clips with local media (fast wiring check).
 *   deno run -A video-analyzer/eval/golden_gate.ts --no-main --strict
 *
 *   # Compare two already-produced reports (no models/video needed).
 *   deno run -A video-analyzer/eval/golden_gate.ts \
 *     --main-report out/main.json --current-report out/current.json
 */

import { dirname, isAbsolute, join, resolve } from "node:path";

export type GoldenMode =
  | "turf_war"
  | "splat_zones"
  | "tower_control"
  | "rainmaker"
  | "clam_blitz"
  | "unknown";

export type GoldenLanguage = "zh-Hans" | "zh-Hant" | "ja" | "en";

export type GoldenClip = {
  id: string;
  match_id: string | null;
  language: GoldenLanguage;
  mode: GoldenMode;
  status?: "ready" | "planned";
  truth: string | null;
  expected: {
    kills: number | null;
    assists: number | null;
    deaths: number | null;
  };
  media: {
    env?: string;
    local?: string[];
    lan?: string[];
    duration_s?: number | null;
  };
  note?: string;
};

export type GoldenManifest = {
  schema_version: number;
  description?: string;
  required_languages: GoldenLanguage[];
  required_modes: Exclude<GoldenMode, "turf_war" | "unknown">[];
  clips: GoldenClip[];
};

export type ResolvedClip = GoldenClip & {
  mediaPath: string | null;
  mediaSource: "env" | "local" | "lan" | null;
  truthPath: string | null;
};

export type TruthCounts = {
  kills: number | null;
  assists: number | null;
  deaths: number | null;
};

export type ClipMetrics = {
  kills: number | null;
  assists: number | null;
  deaths: number | null;
  frames: number;
  elapsedMs: number;
  msPerFrame: number | null;
  /** Number of sessions the run opened; a layout split is a review signal. */
  sessions?: number | null;
};

export type ClipSideComparison = {
  main: ClipMetrics | null;
  current: ClipMetrics | null;
  delta: {
    kills: number | null;
    assists: number | null;
    deaths: number | null;
    msPerFramePct: number | null;
  };
  exact: {
    kills: boolean | null;
    assists: boolean | null;
    deaths: boolean | null;
    all: boolean | null;
  };
};

export type ClipResult = {
  id: string;
  matchId: string | null;
  language: GoldenLanguage;
  mode: GoldenMode;
  truth: TruthCounts | null;
  status:
    | "pass"
    | "fail"
    | "missing_local_media"
    | "missing_truth"
    | "run_error"
    | "not_run";
  mediaPath: string | null;
  mediaSource: "env" | "local" | "lan" | null;
  main?: ClipMetrics | null;
  current?: ClipMetrics | null;
  comparison?: ClipSideComparison;
  reason?: string;
};

export type AggregateMetrics = {
  clips: number;
  evaluated: number;
  exact: {
    kills: number;
    assists: number;
    deaths: number;
    all: number;
  };
  mae: {
    kills: number | null;
    assists: number | null;
    deaths: number | null;
  };
  accuracy: {
    kills: number | null;
    assists: number | null;
    deaths: number | null;
    all: number | null;
  };
  medianMsPerFrame: number | null;
};

export type GateReport = {
  schema_version: 1;
  generated_at: string;
  manifest: string;
  main_source: string;
  current_source: string;
  redline: {
    max_ms_per_frame: number;
    max_regression_pct: number;
  };
  clips: ClipResult[];
  aggregate: { main: AggregateMetrics; current: AggregateMetrics };
  coverage: {
    modes: Record<string, { evaluated: number; clips: string[] }>;
    languages: Record<string, { evaluated: number; clips: string[] }>;
    missing_modes: string[];
    missing_languages: string[];
  };
  perf: {
    main_ms_per_frame: number | null;
    current_ms_per_frame: number | null;
    delta_pct: number | null;
    checked: boolean;
    pass: boolean;
    reasons: string[];
  };
  verdict: "pass" | "fail" | "incomplete";
  reasons: string[];
};

// ---------------------------------------------------------------------------
// Manifest + path resolution
// ---------------------------------------------------------------------------

export async function loadManifest(path: string): Promise<GoldenManifest> {
  const raw = JSON.parse(await Deno.readTextFile(path)) as GoldenManifest;
  if (raw.schema_version !== 1) {
    throw new Error(
      `unsupported golden manifest schema: ${raw.schema_version}`,
    );
  }
  if (!Array.isArray(raw.clips) || !raw.clips.length) {
    throw new Error("golden manifest has no clips");
  }
  const ids = new Set<string>();
  for (const clip of raw.clips) {
    if (!clip.id) throw new Error("golden clip is missing id");
    if (ids.has(clip.id)) {
      throw new Error(`duplicate golden clip id: ${clip.id}`);
    }
    ids.add(clip.id);
    if (!raw.required_languages.includes(clip.language)) {
      throw new Error(
        `clip ${clip.id} has an unknown language: ${clip.language}`,
      );
    }
  }
  return raw;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

function repoPath(root: string, path: string): string {
  return isAbsolute(path) ? path : join(root, path);
}

/**
 * Map a LAN-relative path (`SpaceI5-950/recordings/x.mkv`) to the local mount.
 * The host is configurable because the same corpus is reachable as an SMB
 * mount, a fixed `/Volumes` mount, or a Windows UNC share.
 */
export function resolveLanPath(
  path: string,
  opts: { host?: string; root?: string; home?: string } = {},
): string[] {
  const host = opts.host ?? Deno.env.get("S3SI_LAN_HOST") ?? "SpaceI5-950";
  const home = opts.home ?? Deno.env.get("HOME") ?? "";
  const roots = [
    opts.root ?? Deno.env.get("S3SI_LAN_ROOT") ?? "",
    `/Volumes/${host}`,
    join(home, host),
    `/mnt/${host}`,
    `//${host}`,
  ].filter(Boolean);
  const prefix = `${host}/`;
  const rest = path.startsWith(prefix) ? path.slice(prefix.length) : path;
  return roots.map((root) => join(root, rest));
}

export async function resolveMedia(
  root: string,
  clip: GoldenClip,
): Promise<{ path: string | null; source: "env" | "local" | "lan" | null }> {
  if (clip.media.env) {
    const fromEnv = Deno.env.get(clip.media.env);
    if (fromEnv && await exists(fromEnv)) {
      return { path: fromEnv, source: "env" };
    }
  }
  const localRoot = Deno.env.get("S3SI_GOLDEN_MEDIA_ROOT");
  for (const candidate of clip.media.local ?? []) {
    const path = localRoot && !isAbsolute(candidate)
      ? join(localRoot, candidate)
      : repoPath(root, candidate);
    if (await exists(path)) return { path, source: "local" };
  }
  for (const candidate of clip.media.lan ?? []) {
    for (const path of resolveLanPath(candidate)) {
      if (await exists(path)) return { path, source: "lan" };
    }
  }
  return { path: null, source: null };
}

export async function resolveTruth(
  root: string,
  clip: GoldenClip,
): Promise<string | null> {
  if (!clip.truth) return null;
  const path = repoPath(root, clip.truth);
  return await exists(path) ? path : null;
}

export async function resolveClip(
  root: string,
  clip: GoldenClip,
): Promise<ResolvedClip> {
  const media = await resolveMedia(root, clip);
  return {
    ...clip,
    mediaPath: media.path,
    mediaSource: media.source,
    truthPath: await resolveTruth(root, clip),
  };
}

// ---------------------------------------------------------------------------
// Truth + prediction metrics
// ---------------------------------------------------------------------------

export function truthCounts(raw: unknown): TruthCounts {
  const data = raw as {
    result?: Record<string, unknown>;
    events?: Array<{ event?: string }>;
  };
  const result = data.result ?? {};
  const events = data.events ?? [];
  const eventKills = events.filter((event) => event.event === "kill").length;
  const eventDeaths = events.filter((event) => event.event === "death").length;
  const personalKills = typeof result.personal_kills === "number"
    ? result.personal_kills
    : null;
  const personalDeaths = typeof result.personal_deaths === "number"
    ? result.personal_deaths
    : null;
  const splatsAndAssists = typeof result.splats_and_assists === "number"
    ? result.splats_and_assists
    : null;
  const kills = personalKills ?? (eventKills || null);
  const deaths = personalDeaths ??
    (typeof result.deaths === "number" ? result.deaths : null) ??
    (eventDeaths || null);
  const explicitAssists = typeof result.personal_assists === "number"
    ? result.personal_assists
    : null;
  const assists = explicitAssists ??
    (splatsAndAssists !== null && kills !== null
      ? Math.max(0, splatsAndAssists - kills)
      : null);
  return { kills, assists, deaths };
}

export function predictionCounts(
  events: Array<{ event?: string }>,
): { kills: number; assists: number; deaths: number } {
  let kills = 0;
  let assists = 0;
  let deaths = 0;
  for (const event of events) {
    if (event.event === "kill") kills++;
    else if (event.event === "assist") assists++;
    else if (event.event === "death") deaths++;
  }
  return { kills, assists, deaths };
}

export function parseJsonl<T>(text: string): T[] {
  const out: T[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as T);
    } catch {
      // A truncated final line from a killed process is not a metric.
    }
  }
  return out;
}

export async function readRunResult(
  jsonlPath: string,
  summary?: Record<string, unknown> | null,
): Promise<ClipMetrics> {
  const text = await Deno.readTextFile(jsonlPath);
  const counts = predictionCounts(parseJsonl<{ event?: string }>(text));
  const frames = typeof summary?.frames === "number" ? summary.frames : 0;
  const elapsedMs = typeof summary?.elapsed_ms === "number"
    ? summary.elapsed_ms
    : 0;
  const msPerFrame = typeof summary?.ms_per_frame === "number"
    ? summary.ms_per_frame
    : (frames ? elapsedMs / frames : null);
  return {
    kills: counts.kills,
    assists: counts.assists,
    deaths: counts.deaths,
    frames,
    elapsedMs,
    msPerFrame,
    sessions: typeof summary?.sessions === "number" ? summary.sessions : null,
  };
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

export function aggregate(
  clips: ClipResult[],
  side: "main" | "current",
): AggregateMetrics {
  const evaluated = clips.filter((clip) =>
    clip.truth !== null && clip[side] !== null && clip[side] !== undefined &&
    clip.status !== "missing_local_media" && clip.status !== "missing_truth"
  );
  const exactKills =
    evaluated.filter((clip) =>
      clip.truth!.kills !== null && clip[side]!.kills === clip.truth!.kills
    ).length;
  const exactAssists =
    evaluated.filter((clip) =>
      clip.truth!.assists !== null &&
      clip[side]!.assists === clip.truth!.assists
    ).length;
  const exactDeaths =
    evaluated.filter((clip) =>
      clip.truth!.deaths !== null && clip[side]!.deaths === clip.truth!.deaths
    ).length;
  const exactAll = evaluated.filter((clip) =>
    (clip.truth!.kills === null ||
      clip[side]!.kills === clip.truth!.kills) &&
    (clip.truth!.assists === null ||
      clip[side]!.assists === clip.truth!.assists) &&
    (clip.truth!.deaths === null ||
      clip[side]!.deaths === clip.truth!.deaths)
  ).length;
  const killErrors = evaluated.filter((clip) => clip.truth!.kills !== null)
    .map((clip) => Math.abs(clip[side]!.kills! - clip.truth!.kills!));
  const assistErrors = evaluated.filter((clip) => clip.truth!.assists !== null)
    .map((clip) => Math.abs(clip[side]!.assists! - clip.truth!.assists!));
  const deathErrors = evaluated.filter((clip) => clip.truth!.deaths !== null)
    .map((clip) => Math.abs(clip[side]!.deaths! - clip.truth!.deaths!));
  const mean = (values: number[]): number | null =>
    values.length
      ? Math.round(
        (values.reduce((sum, value) => sum + value, 0) /
          values.length) * 1000,
      ) / 1000
      : null;
  const killCount =
    evaluated.filter((clip) => clip.truth!.kills !== null).length;
  const assistCount = evaluated.filter((clip) => clip.truth!.assists !== null)
    .length;
  const deathCount = evaluated.filter((clip) => clip.truth!.deaths !== null)
    .length;
  const ms = evaluated
    .map((clip) => clip[side]!.msPerFrame)
    .filter((value): value is number => value !== null && value > 0)
    .sort((a, b) => a - b);
  return {
    clips: clips.length,
    evaluated: evaluated.length,
    exact: {
      kills: exactKills,
      assists: exactAssists,
      deaths: exactDeaths,
      all: exactAll,
    },
    mae: {
      kills: mean(killErrors),
      assists: mean(assistErrors),
      deaths: mean(deathErrors),
    },
    accuracy: {
      kills: ratio(exactKills, killCount),
      assists: ratio(exactAssists, assistCount),
      deaths: ratio(exactDeaths, deathCount),
      all: ratio(exactAll, evaluated.length),
    },
    medianMsPerFrame: ms.length ? ms[Math.floor(ms.length / 2)] : null,
  };
}

function percentDelta(
  before: number | null,
  after: number | null,
): number | null {
  if (before === null || after === null || before === 0) return null;
  return Math.round(((after - before) / before) * 10000) / 100;
}

export function compareClip(
  truth: TruthCounts,
  main: ClipMetrics | null,
  current: ClipMetrics | null,
): ClipSideComparison {
  const delta = (a: number | null, b: number | null): number | null =>
    a === null || b === null ? null : b - a;
  const exact = (expected: number | null, got: number | null): boolean | null =>
    expected === null || got === null ? null : expected === got;
  const exactKills = exact(truth.kills, current?.kills ?? null);
  const exactAssists = exact(truth.assists, current?.assists ?? null);
  const exactDeaths = exact(truth.deaths, current?.deaths ?? null);
  const values = [exactKills, exactAssists, exactDeaths].filter(
    (value): value is boolean => value !== null,
  );
  return {
    main,
    current,
    delta: {
      kills: delta(main?.kills ?? null, current?.kills ?? null),
      assists: delta(main?.assists ?? null, current?.assists ?? null),
      deaths: delta(main?.deaths ?? null, current?.deaths ?? null),
      msPerFramePct: percentDelta(
        main?.msPerFrame ?? null,
        current?.msPerFrame ?? null,
      ),
    },
    exact: {
      kills: exactKills,
      assists: exactAssists,
      deaths: exactDeaths,
      all: values.length ? values.every(Boolean) : null,
    },
  };
}

export function coverage(
  clips: ClipResult[],
  manifest: GoldenManifest,
): GateReport["coverage"] {
  const evaluated = clips.filter((clip) =>
    clip.status === "pass" || clip.status === "fail"
  );
  const byMode: Record<string, { evaluated: number; clips: string[] }> = {};
  const byLanguage: Record<string, { evaluated: number; clips: string[] }> = {};
  for (
    const mode of [
      "turf_war",
      ...manifest.required_modes,
    ] as string[]
  ) {
    byMode[mode] = { evaluated: 0, clips: [] };
  }
  for (const language of manifest.required_languages) {
    byLanguage[language] = { evaluated: 0, clips: [] };
  }
  for (const clip of evaluated) {
    byMode[clip.mode] ??= { evaluated: 0, clips: [] };
    byMode[clip.mode].evaluated++;
    byMode[clip.mode].clips.push(clip.id);
    byLanguage[clip.language] ??= { evaluated: 0, clips: [] };
    byLanguage[clip.language].evaluated++;
    byLanguage[clip.language].clips.push(clip.id);
  }
  return {
    modes: byMode,
    languages: byLanguage,
    missing_modes: manifest.required_modes.filter((mode) =>
      (byMode[mode]?.evaluated ?? 0) === 0
    ),
    missing_languages: manifest.required_languages.filter((language) =>
      (byLanguage[language]?.evaluated ?? 0) === 0
    ),
  };
}

export function buildReport(opts: {
  clips: ClipResult[];
  manifest: GoldenManifest;
  manifestPath: string;
  mainSource: string;
  currentSource: string;
  maxMsPerFrame: number;
  maxRegressionPct: number;
}): GateReport {
  const main = aggregate(opts.clips, "main");
  const current = aggregate(opts.clips, "current");
  const perfReasons: string[] = [];
  const currentMs = current.medianMsPerFrame;
  if (currentMs !== null && currentMs > opts.maxMsPerFrame) {
    perfReasons.push(
      `current median ${currentMs} ms/frame exceeds the absolute redline ${opts.maxMsPerFrame} ms/frame`,
    );
  }
  const mainMs = main.medianMsPerFrame;
  if (currentMs !== null && mainMs !== null) {
    const delta = percentDelta(mainMs, currentMs);
    if (delta !== null && delta > opts.maxRegressionPct * 100) {
      perfReasons.push(
        `current is ${delta}% slower than main (regression limit ${
          Math.round(opts.maxRegressionPct * 100)
        }%)`,
      );
    }
  } else if (currentMs !== null && mainMs === null) {
    perfReasons.push(
      "main has no local media timing; the relative perf redline was not checked",
    );
  }
  const coverageReport = coverage(opts.clips, opts.manifest);
  const verdictReasons: string[] = [];
  const failed = opts.clips.filter((clip) => {
    if (clip.status === "fail") return true;
    if (!clip.truth || !clip.current) return false;
    const comparison = clip.comparison ??
      compareClip(clip.truth, clip.main ?? null, clip.current);
    return comparison.exact.all === false;
  });
  for (const clip of failed) {
    verdictReasons.push(`${clip.id}: K/A/D mismatch`);
  }
  for (const clip of opts.clips) {
    if (clip.status === "missing_local_media") {
      verdictReasons.push(`${clip.id}: missing_local_media`);
    } else if (clip.status === "missing_truth") {
      verdictReasons.push(`${clip.id}: missing_truth`);
    } else if (clip.status === "run_error") {
      verdictReasons.push(
        `${clip.id}: run_error (${clip.reason ?? "unknown"})`,
      );
    }
  }
  for (const mode of coverageReport.missing_modes) {
    verdictReasons.push(`mode ${mode}: no evaluated clip`);
  }
  for (const language of coverageReport.missing_languages) {
    verdictReasons.push(`language ${language}: no evaluated clip`);
  }

  let verdict: GateReport["verdict"] = "pass";
  if (
    failed.length ||
    perfReasons.some((reason) => !reason.includes("not checked"))
  ) {
    verdict = "fail";
  } else if (
    coverageReport.missing_modes.length ||
    coverageReport.missing_languages.length ||
    opts.clips.some((clip) =>
      clip.status === "missing_local_media" ||
      clip.status === "missing_truth" ||
      clip.status === "run_error"
    )
  ) {
    verdict = "incomplete";
  }
  return {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    manifest: opts.manifestPath,
    main_source: opts.mainSource,
    current_source: opts.currentSource,
    redline: {
      max_ms_per_frame: opts.maxMsPerFrame,
      max_regression_pct: opts.maxRegressionPct,
    },
    clips: opts.clips,
    aggregate: { main, current },
    coverage: coverageReport,
    perf: {
      main_ms_per_frame: mainMs,
      current_ms_per_frame: currentMs,
      delta_pct: percentDelta(mainMs, currentMs),
      checked: currentMs !== null,
      pass: perfReasons.filter((reason) => !reason.includes("not checked"))
        .length ===
        0,
      reasons: perfReasons,
    },
    verdict,
    reasons: verdictReasons,
  };
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

function fmt(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : String(value);
}

function pct(value: number | null | undefined): string {
  return value === null || value === undefined
    ? "—"
    : `${Math.round(value * 100)}%`;
}

export function renderMarkdown(report: GateReport): string {
  const lines: string[] = [
    "# Golden clip AB gate",
    "",
    `- main: \`${report.main_source}\``,
    `- current: \`${report.current_source}\``,
    `- verdict: **${report.verdict.toUpperCase()}**`,
    `- perf redline: ${report.redline.max_ms_per_frame} ms/frame, +${
      Math.round(report.redline.max_regression_pct * 100)
    }% vs main`,
    "",
    "## Clips",
    "",
    "| clip | mode | lang | status | truth K/A/D | main K/A/D | current K/A/D | main ms/f | current ms/f |",
    "| ---- | ---- | ---- | ------ | ----------- | ---------- | ------------- | ---------- | ------------ |",
  ];
  for (const clip of report.clips) {
    const truth = clip.truth
      ? `${fmt(clip.truth.kills)}/${fmt(clip.truth.assists)}/${
        fmt(clip.truth.deaths)
      }`
      : "—";
    const main = clip.main
      ? `${fmt(clip.main.kills)}/${fmt(clip.main.assists)}/${
        fmt(clip.main.deaths)
      }`
      : "—";
    const current = clip.current
      ? `${fmt(clip.current.kills)}/${fmt(clip.current.assists)}/${
        fmt(clip.current.deaths)
      }`
      : "—";
    lines.push(
      `| \`${clip.id}\` | ${clip.mode} | ${clip.language} | ${clip.status} | ${truth} | ${main} | ${current} | ${
        fmt(clip.main?.msPerFrame)
      } | ${fmt(clip.current?.msPerFrame)} |`,
    );
  }
  lines.push(
    "",
    "## Accuracy",
    "",
    "| side | evaluated | exact K | exact A | exact D | exact all | MAE K/A/D | accuracy all | median ms/f |",
    "| ---- | --------- | ------- | ------- | ------- | --------- | --------- | ------------ | ----------- |",
  );
  for (const side of ["main", "current"] as const) {
    const aggregate = report.aggregate[side];
    lines.push(
      `| ${side} | ${aggregate.evaluated}/${aggregate.clips} | ${aggregate.exact.kills} | ${aggregate.exact.assists} | ${aggregate.exact.deaths} | ${aggregate.exact.all} | ${
        fmt(aggregate.mae.kills)
      }/${fmt(aggregate.mae.assists)}/${fmt(aggregate.mae.deaths)} | ${
        pct(aggregate.accuracy.all)
      } | ${fmt(aggregate.medianMsPerFrame)} |`,
    );
  }
  lines.push(
    "",
    "## Mode / language coverage",
    "",
    "| mode | evaluated | clips |",
    "| ---- | --------- | ----- |",
  );
  for (const [mode, entry] of Object.entries(report.coverage.modes)) {
    lines.push(
      `| ${mode} | ${entry.evaluated} | ${entry.clips.join(", ") || "—"} |`,
    );
  }
  lines.push(
    "",
    "| language | evaluated | clips |",
    "| -------- | --------- | ----- |",
  );
  for (const [language, entry] of Object.entries(report.coverage.languages)) {
    lines.push(
      `| ${language} | ${entry.evaluated} | ${entry.clips.join(", ") || "—"} |`,
    );
  }
  lines.push("", "## Perf", "");
  lines.push(
    `main ${fmt(report.perf.main_ms_per_frame)} ms/frame, current ${
      fmt(report.perf.current_ms_per_frame)
    } ms/frame, delta ${fmt(report.perf.delta_pct)}%, ${
      !report.perf.checked ? "NOT CHECKED" : report.perf.pass ? "PASS" : "FAIL"
    }.`,
  );
  for (const reason of report.perf.reasons) lines.push(`- ${reason}`);
  if (report.reasons.length) {
    lines.push("", "## Reasons", "");
    for (const reason of report.reasons) lines.push(`- ${reason}`);
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export type RunOptions = {
  fps: number;
  currentDir: string;
  mainDir?: string | null;
  outDir: string;
};

async function linkModels(fromDir: string, toDir: string): Promise<void> {
  const names = [
    "models_b4",
    "recognition/models",
    "detect/models",
    "temporal/models",
    "recognition/gold",
  ];
  for (const name of names) {
    const source = join(fromDir, "video-analyzer", name);
    const target = join(toDir, "video-analyzer", name);
    if (!(await exists(source)) || await exists(target)) continue;
    try {
      await Deno.mkdir(dirname(target), { recursive: true });
      await Deno.symlink(source, target, { type: "dir" });
    } catch {
      // A read-only or pre-populated worktree is fine; the run reports the
      // missing model honestly instead of hiding it.
    }
  }
}

async function runCapture(
  cmd: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const command = new Deno.Command(cmd, {
    args,
    cwd,
    env,
    stdout: "piped",
    stderr: "piped",
  });
  const result = await command.output();
  return {
    code: result.code,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

async function runClipOn(
  repoDir: string,
  clip: ResolvedClip,
  side: "main" | "current",
  opts: { fps: number; outDir: string },
  env: Record<string, string>,
): Promise<ClipMetrics> {
  const outDir = join(opts.outDir, side);
  await Deno.mkdir(outDir, { recursive: true });
  const jsonl = join(outDir, `${clip.id}.jsonl`);
  const args = [
    "run",
    "-A",
    join(repoDir, "video-analyzer", "live_next", "run_file.ts"),
    "--file",
    clip.mediaPath!,
    "--fps",
    String(opts.fps),
    "--out",
    jsonl,
    "--ui-lang",
    clip.language,
  ];
  if (clip.match_id) args.push("--match", clip.match_id);
  const result = await runCapture(
    "deno",
    args,
    join(repoDir, "video-analyzer"),
    { ...env, S3SI_GOLDEN_CLIP: clip.id },
  );
  if (result.code !== 0) {
    throw new Error(
      `run_file exited ${result.code}: ${
        result.stderr.trim().split("\n").slice(-6).join(" | ")
      }`,
    );
  }
  // `run_file` prints one JSON summary on the last stdout line.
  const summaryLine = result.stdout.trim().split("\n").filter(Boolean).pop();
  let summary: Record<string, unknown> | null = null;
  if (summaryLine) {
    try {
      summary = JSON.parse(summaryLine) as Record<string, unknown>;
    } catch {
      summary = null;
    }
  }
  return await readRunResult(jsonl, summary);
}

export async function runGate(opts: {
  root: string;
  manifestPath: string;
  mainDir?: string | null;
  currentDir?: string;
  outDir: string;
  fps: number;
  only?: string[];
  maxMsPerFrame: number;
  maxRegressionPct: number;
}): Promise<GateReport> {
  const manifest = await loadManifest(opts.manifestPath);
  const currentDir = opts.currentDir ?? opts.root;
  const env = {
    ...Deno.env.toObject(),
    S3SI_GOLDEN_MEDIA_ROOT: Deno.env.get("S3SI_GOLDEN_MEDIA_ROOT") ?? "",
  };
  const clips: ClipResult[] = [];
  for (const raw of manifest.clips) {
    if (opts.only?.length && !opts.only.includes(raw.id)) continue;
    const clip = await resolveClip(opts.root, raw);
    const truth = clip.truthPath
      ? truthCounts(JSON.parse(await Deno.readTextFile(clip.truthPath)))
      : null;
    const base: ClipResult = {
      id: clip.id,
      matchId: clip.match_id,
      language: clip.language,
      mode: clip.mode,
      truth,
      status: "not_run",
      mediaPath: clip.mediaPath,
      mediaSource: clip.mediaSource,
    };
    if (!clip.mediaPath) {
      clips.push({ ...base, status: "missing_local_media" });
      continue;
    }
    if (!clip.truthPath) {
      clips.push({ ...base, status: "missing_truth" });
      continue;
    }
    try {
      const current = await runClipOn(
        currentDir,
        clip,
        "current",
        { ...opts, fps: opts.fps },
        env,
      );
      const main = opts.mainDir
        ? await runClipOn(
          opts.mainDir,
          clip,
          "main",
          { ...opts, fps: opts.fps },
          env,
        )
        : null;
      const comparison = compareClip(truth!, main, current);
      const exact = comparison.exact;
      const status = exact.all === false ? "fail" : "pass";
      clips.push({ ...base, status, main, current, comparison });
    } catch (error) {
      clips.push({
        ...base,
        status: "run_error",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return buildReport({
    clips,
    manifest,
    manifestPath: opts.manifestPath,
    mainSource: opts.mainDir ?? "not run",
    currentSource: currentDir,
    maxMsPerFrame: opts.maxMsPerFrame,
    maxRegressionPct: opts.maxRegressionPct,
  });
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

type CliArgs = {
  root: string;
  manifestPath: string;
  mainDir: string | null;
  mainRef: string | null;
  currentDir: string | null;
  outDir: string;
  fps: number;
  only: string[];
  maxMsPerFrame: number;
  maxRegressionPct: number;
  noMain: boolean;
  strict: boolean;
  json: boolean;
  keepWorktree: boolean;
  mainReport?: string;
  currentReport?: string;
};

function parseArgs(argv: string[]): CliArgs {
  const root = resolve(Deno.cwd());
  const outDir = join(
    root,
    "video-analyzer",
    "eval",
    "out",
    `golden-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`,
  );
  const args: CliArgs = {
    root,
    manifestPath: join(root, "video-analyzer", "eval", "golden_clips.json"),
    mainDir: null,
    mainRef: "origin/main",
    currentDir: null,
    outDir,
    fps: 5,
    only: [],
    maxMsPerFrame: 140,
    maxRegressionPct: 0.15,
    noMain: false,
    strict: false,
    json: false,
    keepWorktree: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    switch (flag) {
      case "--manifest":
        if (!value) throw new Error("--manifest expects a path");
        args.manifestPath = resolve(value);
        i++;
        break;
      case "--root":
        if (!value) throw new Error("--root expects a path");
        args.root = resolve(value);
        i++;
        break;
      case "--main-dir":
        if (!value) throw new Error("--main-dir expects a path");
        args.mainDir = resolve(value);
        i++;
        break;
      case "--main-ref":
        if (!value) throw new Error("--main-ref expects a git ref");
        args.mainRef = value;
        i++;
        break;
      case "--current-dir":
        if (!value) throw new Error("--current-dir expects a path");
        args.currentDir = resolve(value);
        i++;
        break;
      case "--out":
        if (!value) throw new Error("--out expects a path");
        args.outDir = resolve(value);
        i++;
        break;
      case "--fps":
        if (!value) throw new Error("--fps expects a number");
        args.fps = Number(value);
        i++;
        break;
      case "--only":
        if (!value) throw new Error("--only expects a comma list");
        args.only = value.split(",").map((item) => item.trim()).filter(Boolean);
        i++;
        break;
      case "--max-ms-per-frame":
        if (!value) throw new Error("--max-ms-per-frame expects a number");
        args.maxMsPerFrame = Number(value);
        i++;
        break;
      case "--max-regression":
        if (!value) throw new Error("--max-regression expects a fraction");
        args.maxRegressionPct = Number(value);
        i++;
        break;
      case "--main-report":
        if (!value) throw new Error("--main-report expects a path");
        args.mainReport = resolve(value);
        i++;
        break;
      case "--current-report":
        if (!value) throw new Error("--current-report expects a path");
        args.currentReport = resolve(value);
        i++;
        break;
      case "--no-main":
        args.noMain = true;
        break;
      case "--strict":
        args.strict = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "--keep-worktree":
        args.keepWorktree = true;
        break;
      case "--help":
      case "-h":
        console.log(
          "usage: golden_gate.ts [--manifest path] [--main-ref origin/main | --main-dir dir | --no-main] [--current-dir dir] [--out dir] [--fps 5] [--only id,id] [--max-ms-per-frame 140] [--max-regression 0.15] [--strict] [--json]",
        );
        Deno.exit(0);
        break;
      default:
        throw new Error(`unknown option: ${flag}`);
    }
  }
  return args;
}

async function prepareMainWorktree(
  root: string,
  ref: string,
): Promise<{ dir: string; created: boolean }> {
  const dir = join(root, ".accept", `golden-main-${Deno.pid}`);
  if (await exists(dir)) return { dir, created: false };
  const result = await runCapture(
    "git",
    ["worktree", "add", "--detach", dir, ref],
    root,
    Deno.env.toObject(),
  );
  if (result.code !== 0) {
    throw new Error(
      `git worktree add failed: ${
        result.stderr.trim().split("\n").slice(-4).join(" | ")
      }`,
    );
  }
  await linkModels(root, dir);
  return { dir, created: true };
}

async function removeWorktree(root: string, dir: string): Promise<void> {
  await runCapture(
    "git",
    ["worktree", "remove", "--force", dir],
    root,
    Deno.env.toObject(),
  );
}

async function compareReports(
  mainPath: string,
  currentPath: string,
  maxMsPerFrame: number,
  maxRegressionPct: number,
): Promise<GateReport> {
  const main = JSON.parse(await Deno.readTextFile(mainPath)) as GateReport;
  const current = JSON.parse(
    await Deno.readTextFile(currentPath),
  ) as GateReport;
  const clips: ClipResult[] = current.clips.map((clip) => {
    const counterpart = main.clips.find((item) => item.id === clip.id);
    const truth = clip.truth ?? counterpart?.truth ?? null;
    return {
      ...clip,
      truth,
      main: counterpart?.current ?? counterpart?.main ?? null,
      current: clip.current ?? null,
      comparison: truth && clip.truth
        ? compareClip(
          truth,
          counterpart?.current ?? counterpart?.main ?? null,
          clip.current ?? null,
        )
        : clip.comparison,
    };
  });
  return buildReport({
    clips,
    manifest: await loadManifest(current.manifest).catch(() => ({
      schema_version: 1,
      required_languages: ["zh-Hans", "zh-Hant", "ja", "en"],
      required_modes: [
        "splat_zones",
        "tower_control",
        "rainmaker",
        "clam_blitz",
      ],
      clips: [],
    })),
    manifestPath: current.manifest,
    mainSource: main.current_source || mainPath,
    currentSource: current.current_source || currentPath,
    maxMsPerFrame,
    maxRegressionPct,
  });
}

if (import.meta.main) {
  const args = parseArgs(Deno.args);
  let createdWorktree: string | null = null;
  try {
    let report: GateReport;
    if (args.mainReport && args.currentReport) {
      report = await compareReports(
        args.mainReport,
        args.currentReport,
        args.maxMsPerFrame,
        args.maxRegressionPct,
      );
    } else {
      let mainDir = args.mainDir;
      if (!args.noMain && !mainDir && args.mainRef) {
        const prepared = await prepareMainWorktree(args.root, args.mainRef);
        mainDir = prepared.dir;
        if (prepared.created) createdWorktree = prepared.dir;
      }
      report = await runGate({
        root: args.root,
        manifestPath: args.manifestPath,
        mainDir: args.noMain ? null : mainDir,
        currentDir: args.currentDir ?? args.root,
        outDir: args.outDir,
        fps: args.fps,
        only: args.only,
        maxMsPerFrame: args.maxMsPerFrame,
        maxRegressionPct: args.maxRegressionPct,
      });
    }
    await Deno.mkdir(args.outDir, { recursive: true });
    const jsonPath = join(args.outDir, "golden_gate.json");
    const markdownPath = join(args.outDir, "golden_gate.md");
    await Deno.writeTextFile(jsonPath, JSON.stringify(report, null, 2) + "\n");
    await Deno.writeTextFile(markdownPath, renderMarkdown(report));
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(renderMarkdown(report));
      console.log(`JSON: ${jsonPath}`);
      console.log(`Markdown: ${markdownPath}`);
    }
    if (
      report.verdict === "fail" ||
      (args.strict && report.verdict === "incomplete")
    ) {
      Deno.exit(1);
    }
  } finally {
    if (createdWorktree && !args.keepWorktree) {
      await removeWorktree(args.root, createdWorktree);
    }
  }
}
