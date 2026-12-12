/**
 * Trust Pyramid tier 3: five-clip golden smoke gate.
 *
 * The full Golden AB run evaluates 13 recordings and can take ~30 minutes.
 * Most regressions that break real recordings already show up on a fixed,
 * high-signal subset, so this gate runs exactly five clips first and refuses to
 * spend the full budget when K/D, session or event invariants are broken.
 *
 *   deno task eval:smoke-5clip
 *   deno task eval:smoke-5clip --media-root /Volumes/SSD/s3si-golden-media
 *
 * Clips are resolved from `$MEDIA_ROOT/golden_clips.json` (or the repo
 * manifest) and the matching `$MEDIA_ROOT/truth/*.json`. They run strictly one
 * after another: concurrent Deno/ONNX/ffmpeg processes have produced rare
 * `SIGILL` exits on this machine, and the smoke gate must never be flaky.
 *
 * When no local recording is reachable (for example GitHub Actions CI) the
 * gate prints `missing_local_media` and exits 0. A machine that has some of the
 * five recordings but not all is a real failure, not a silent skip.
 */

import { basename, isAbsolute, join, resolve } from "node:path";
import { counts } from "./golden_gate.ts";

// deno-fmt-ignore
type ManifestClip = { id: string; match_id?: string; language: string; mode: string; truth: string | null; media: { env?: string; local?: string[]; lan?: string[] } };

/** Stable aliases used by people and PR comments. */
export type SmokeClipSpec = {
  /** Short alias (`jp1`, `08-14`, ...). */
  id: string;
  /** Clip id in `golden_clips.json` / the truth filename stem. */
  clip_id: string;
  /** Why this recording is in the smoke set. */
  note: string;
};

/**
 * Fixed five-clip regression set. The aliases are stable; a clip id may only
 * change together with new truth and a reviewed README update.
 */
export const SMOKE_CLIPS: readonly SmokeClipSpec[] = [
  {
    id: "jp1",
    clip_id: "2026-12-09-13-19-25",
    note: "ja / rainmaker / 10 deaths",
  },
  {
    id: "08-14",
    clip_id: "2026-12-01-08-14-23",
    note: "zh-Hans / tower control / 5 deaths",
  },
  {
    id: "12-06",
    clip_id: "2026-12-06-15-59-15",
    note: "zh-Hans / tower control / 6 deaths",
  },
  {
    id: "11-43",
    clip_id: "2026-12-01-11-43-49",
    note: "zh-Hans / splat zones / 3 deaths",
  },
  {
    id: "en1",
    clip_id: "2026-12-09-13-42-11",
    note: "en / rainmaker / 9 deaths",
  },
];

export type SmokeEvent = {
  event?: string;
  type?: string;
  t?: number;
  duration?: number;
  victim?: string | null;
  victim_id?: number | null;
  kills?: number;
  deaths?: number;
};

export type SmokeTruth = { kills: number | null; deaths: number | null };

export type AnomalyKind =
  | "death_mismatch"
  | "death_stream_mismatch"
  | "negative_duration"
  | "kill_time_reversal"
  | "session_count"
  | "invalid_event"
  | "truth_missing"
  | "missing_media";

export type SmokeAnomaly = {
  kind: AnomalyKind;
  /** First event timestamp that proves the violation, when one exists. */
  at: number | null;
  detail: string;
};

export type ClipVerdict = {
  id: string;
  clip_id: string;
  status:
    | "pass"
    | "fail"
    | "run_error"
    | "missing_local_media"
    | "missing_truth";
  truth: SmokeTruth | null;
  kills: number | null;
  deaths: number | null;
  death_error: number | null;
  sessions: number | null;
  ms_per_frame: number | null;
  anomalies: SmokeAnomaly[];
  reason?: string;
};

export type SmokeReport = {
  schema: "s3si-smoke-5clip/1";
  generated_at: string;
  fps: number;
  media_root: string | null;
  verdict: "pass" | "fail" | "missing_local_media";
  clips: ClipVerdict[];
  reasons: string[];
};

const finite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const eventName = (event: SmokeEvent): string | undefined =>
  event.event ?? event.type;

/** Identity used to decide whether two kill rows are the same physical card. */
function killCardKey(event: SmokeEvent): string | null {
  const id = finite(event.victim_id);
  if (id !== null && id >= 0) return `id:${id}`;
  const name = typeof event.victim === "string" ? event.victim.trim() : "";
  if (!name) return null;
  return `name:${name.toLocaleLowerCase()}`;
}

const stamp = (t: number | null): string =>
  t === null ? "unknown" : t.toFixed(1);

/**
 * Pure invariant checker. No video, no Deno APIs outside the language, so the
 * unit tests can pin every failure mode in CI.
 *
 * Hard invariants:
 *   1. deaths === truth deaths (death_error === 0),
 *   2. no event carries a negative duration,
 *   3. the same kill card never repeats at an equal or earlier timestamp,
 *   4. sessions === 1.
 */
export function checkClip(
  input: {
    id: string;
    clip_id: string;
    truth: SmokeTruth | null;
    /** Runner summary `deaths`, the counter the live overlay shows. */
    deaths: number | null;
    sessions: number | null;
    ms_per_frame: number | null;
    events: SmokeEvent[];
  },
): ClipVerdict {
  const anomalies: SmokeAnomaly[] = [];
  const events = input.events;
  const deathEvents = events.filter((event) => eventName(event) === "death")
    .length;
  const killEvents = events.filter((event) => eventName(event) === "kill");

  if (!input.truth) {
    anomalies.push({
      kind: "truth_missing",
      at: null,
      detail: `${input.id} has no truth counts`,
    });
  }

  const deaths = finite(input.deaths);
  if (input.truth && deaths !== null && input.truth.deaths !== null) {
    const error = deaths - input.truth.deaths;
    if (error !== 0) {
      const lastDeath = [...events].reverse().find((event) =>
        eventName(event) === "death"
      );
      anomalies.push({
        kind: "death_mismatch",
        at: finite(lastDeath?.t),
        detail: `D ${deaths} != truth ${input.truth.deaths} (error ${error})`,
      });
    }
  }
  if (deaths !== null && deathEvents !== deaths) {
    const extra = events.filter((event) => eventName(event) === "death");
    anomalies.push({
      kind: "death_stream_mismatch",
      at: finite(extra[Math.min(deathEvents, deaths)]?.t),
      detail: `summary deaths ${deaths} but ${deathEvents} death rows`,
    });
  }

  for (const event of events) {
    const name = eventName(event) ?? "?";
    const t = finite(event.t);
    if (t === null) {
      anomalies.push({
        kind: "invalid_event",
        at: null,
        detail: `${name} row has no finite timestamp`,
      });
    }
    if (typeof event.duration === "number" && event.duration < 0) {
      anomalies.push({
        kind: "negative_duration",
        at: t,
        detail: `${name} duration ${event.duration} at ${stamp(t)}s`,
      });
    }
  }

  const lastKill = new Map<string, number>();
  for (const kill of killEvents) {
    const t = finite(kill.t);
    if (t === null) continue;
    const key = killCardKey(kill);
    if (!key) continue;
    const previous = lastKill.get(key);
    if (previous !== undefined && t <= previous) {
      anomalies.push({
        kind: "kill_time_reversal",
        at: t,
        detail: `kill card ${key} at ${stamp(t)}s after ${stamp(previous)}s`,
      });
    }
    lastKill.set(key, Math.max(previous ?? t, t));
  }

  if (input.sessions !== 1) {
    anomalies.push({
      kind: "session_count",
      at: null,
      detail: `sessions ${input.sessions ?? "unknown"} != 1`,
    });
  }

  const truthDeaths = input.truth?.deaths ?? null;
  const deathError = deaths !== null && truthDeaths !== null
    ? deaths - truthDeaths
    : null;

  return {
    id: input.id,
    clip_id: input.clip_id,
    status: anomalies.length === 0 ? "pass" : "fail",
    truth: input.truth,
    kills: killEvents.length,
    deaths,
    death_error: deathError,
    sessions: input.sessions,
    ms_per_frame: input.ms_per_frame,
    anomalies,
  };
}

export function smokeTable(clips: ClipVerdict[]): string {
  const number = (value: number | null) => value === null ? "—" : String(value);
  const row = (clip: ClipVerdict) => {
    const truthKills = clip.truth?.kills ?? null;
    const truthDeaths = clip.truth?.deaths ?? null;
    const anomalies = clip.anomalies.length === 0
      ? "—"
      : clip.anomalies.map((anomaly) => `${anomaly.kind}@${stamp(anomaly.at)}`)
        .join("; ");
    return `| \`${clip.id}\` | ${number(clip.kills)}/${number(truthKills)} | ${
      number(clip.deaths)
    }/${number(truthDeaths)} | ${number(clip.sessions)} | ${anomalies} | ${
      clip.ms_per_frame === null ? "—" : clip.ms_per_frame.toFixed(0)
    } |`;
  };
  return [
    "| clip | K/truth | D/truth | sessions | anomalies | ms/frame |",
    "| --- | --- | --- | --- | --- | --- |",
    ...clips.map(row),
  ].join("\n");
}

export function smokeMarkdown(report: SmokeReport): string {
  return [
    "# Five-clip golden smoke gate",
    "",
    `Verdict: **${report.verdict}** · ${report.fps} fps · media \`${
      report.media_root ?? "not found"
    }\``,
    "",
    smokeTable(report.clips),
    ...(report.reasons.length
      ? ["", ...report.reasons.map((reason) => `- ${reason}`)]
      : []),
    "",
  ].join("\n");
}

const exists = (path: string) =>
  Deno.stat(path).then(() => true).catch(() => false);

async function first(paths: string[]): Promise<string | null> {
  for (const path of paths) if (await exists(path)) return path;
  return null;
}

/** `2026-12-09-13-19-25` -> `2026-12-09 13-19-25.mkv` without a manifest. */
export function mediaNameFromClipId(clipId: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})-(\d{2}-\d{2}-\d{2})$/.exec(clipId);
  return match ? `${match[1]} ${match[2]}.mkv` : `${clipId}.mkv`;
}

/**
 * Resolve only local paths. `resolveClip` in golden_gate.ts also probes LAN
 * mounts, and an autofs/network path can block a stat for minutes; a CI skip
 * must be immediate. The smoke gate is explicitly a local-media gate.
 */
async function resolveSmokeClip(
  root: string,
  clip: ManifestClip,
  mediaRoot: string | null,
): Promise<{ media: string | null; truth: string | null }> {
  const media: string[] = [];
  for (const path of clip.media.local ?? []) {
    if (isAbsolute(path)) {
      media.push(path);
      continue;
    }
    const name = basename(path);
    media.push(
      join(root, path),
      join(root, "recordings", name),
      ...(mediaRoot
        ? [
          join(mediaRoot, path),
          join(mediaRoot, name),
          join(mediaRoot, "recordings", name),
        ]
        : []),
    );
  }
  const truth = clip.truth
    ? await first([
      join(root, clip.truth),
      ...(mediaRoot
        ? [
          join(mediaRoot, clip.truth),
          join(mediaRoot, "truth", basename(clip.truth)),
        ]
        : []),
    ])
    : null;
  return { media: await first(media), truth };
}

function fallbackClip(spec: SmokeClipSpec): ManifestClip {
  return {
    id: spec.clip_id,
    language: "auto",
    mode: "unknown",
    truth: `truth/${spec.clip_id}.json`,
    media: { local: [mediaNameFromClipId(spec.clip_id)] },
  };
}

function mediaRoots(explicit: string | undefined): string[] {
  if (explicit) return [resolve(explicit)];
  const home = Deno.env.get("HOME") ?? "";
  return [
    Deno.env.get("S3SI_GOLDEN_MEDIA_ROOT") ?? "",
    "/Volumes/SSD/s3si-golden-media",
    join(home, "s3si-golden-media"),
  ].filter(Boolean);
}

type Summary = {
  sessions: number | null;
  kills: number | null;
  deaths: number | null;
  ms_per_frame: number | null;
};

function readSummary(stdout: string): Summary {
  const lines = stdout.trim().split("\n").reverse();
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      if (!("sessions" in parsed) && !("deaths" in parsed)) continue;
      const state = parsed.state as Record<string, unknown> | undefined;
      return {
        sessions: finite(parsed.sessions),
        kills: finite(parsed.kills),
        deaths: finite(parsed.deaths),
        ms_per_frame: finite(parsed.ms_per_frame) ??
          finite(state?.process_ms),
      };
    } catch {
      // Model bootstrap logs are not JSON; keep looking for the summary.
    }
  }
  return { sessions: null, kills: null, deaths: null, ms_per_frame: null };
}

async function runOne(
  root: string,
  spec: SmokeClipSpec,
  clip: ManifestClip,
  media: string,
  out: string,
  fps: number,
  timeoutMs: number,
  retries: number,
): Promise<{
  summary: Summary;
  events: SmokeEvent[];
  reason?: string;
}> {
  const jsonl = join(out, `${spec.id}.jsonl`);
  const args = [
    "run",
    "-A",
    join(root, "video-analyzer/live_next/run_file.ts"),
    "--file",
    media,
    "--fps",
    String(fps),
    "--out",
    jsonl,
    "--ui-lang",
    clip.language,
  ];
  if (clip.match_id) args.push("--match", clip.match_id);
  let result: Deno.CommandOutput | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      result = await new Deno.Command("deno", {
        args,
        cwd: join(root, "video-analyzer"),
        stdout: "piped",
        stderr: "piped",
        signal: AbortSignal.timeout(timeoutMs),
      }).output();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        summary: {
          sessions: null,
          kills: null,
          deaths: null,
          ms_per_frame: null,
        },
        events: [],
        reason: `runner failed: ${message}`,
      };
    }
    // Native ONNX workers occasionally die with SIGILL (-4 / 132). A retry is
    // still strictly sequential and prevents a flaky smoke gate.
    const crashed = result.signal === "SIGILL" || result.code === -4 ||
      result.code === 132;
    if (!crashed || attempt >= retries) break;
    console.error(`[smoke] ${spec.id}: SIGILL, retrying (${attempt + 1})`);
    await Deno.remove(jsonl).catch(() => {});
    result = null;
  }
  if (!result) throw new Error("runner produced no result");
  const stdout = new TextDecoder().decode(result.stdout);
  const stderr = new TextDecoder().decode(result.stderr);
  if (result.code !== 0) {
    const tail = stderr.trim().split("\n").slice(-4).join(" | ");
    return {
      summary: readSummary(stdout),
      events: [],
      reason: `exit ${result.code}${tail ? `: ${tail}` : ""}`,
    };
  }
  const events = (await Deno.readTextFile(jsonl).catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as SmokeEvent];
      } catch {
        return [];
      }
    });
  return { summary: readSummary(stdout), events };
}

if (import.meta.main) {
  const arg = (name: string) => {
    const i = Deno.args.indexOf(name);
    return i >= 0 ? Deno.args[i + 1] : undefined;
  };
  const root = resolve(join(import.meta.dirname ?? ".", "../.."));
  const out = resolve(
    arg("--out") ?? join(root, "video-analyzer/eval/out/smoke"),
  );
  const fps = Number(arg("--fps") ?? 10);
  const timeoutMs = Number(arg("--timeout-ms") ?? 15 * 60_000);
  const retries = Number(arg("--retries") ?? 1);
  const requireMedia = Deno.args.includes("--require-media");
  const jsonOnly = Deno.args.includes("--json");
  const explicitRoot = arg("--media-root");
  const roots = mediaRoots(explicitRoot);

  const resolvedRoot = await first(
    roots.filter((candidate) => candidate !== ""),
  );
  const manifestPath = await first(
    [
      arg("--manifest"),
      resolvedRoot ? join(resolvedRoot, "golden_clips.json") : undefined,
      join(root, "video-analyzer/eval/golden_clips.json"),
    ].filter(Boolean) as string[],
  );
  const manifest = manifestPath
    ? JSON.parse(await Deno.readTextFile(manifestPath)) as {
      clips: ManifestClip[];
    }
    : { clips: [] as ManifestClip[] };
  const byId = new Map(manifest.clips.map((clip) => [clip.id, clip]));

  await Deno.mkdir(out, { recursive: true });

  // Resolve all five before running anything so a stale media root is reported
  // as a skip instead of a five-minute partial run.
  const planned = [] as Array<{
    spec: SmokeClipSpec;
    clip: ManifestClip;
    media: string | null;
    truth: string | null;
  }>;
  for (const spec of SMOKE_CLIPS) {
    const clip = byId.get(spec.clip_id) ?? fallbackClip(spec);
    const resolved = await resolveSmokeClip(root, clip, resolvedRoot);
    planned.push({ spec, clip, ...resolved });
  }
  const runnable = planned.filter((item) => item.media !== null);

  if (runnable.length === 0) {
    const report: SmokeReport = {
      schema: "s3si-smoke-5clip/1",
      generated_at: new Date().toISOString(),
      fps,
      media_root: resolvedRoot,
      verdict: "missing_local_media",
      clips: planned.map((item) => ({
        id: item.spec.id,
        clip_id: item.spec.clip_id,
        status: "missing_local_media",
        truth: null,
        kills: null,
        deaths: null,
        death_error: null,
        sessions: null,
        ms_per_frame: null,
        anomalies: [],
        reason: `no recording found for ${item.spec.clip_id}`,
      })),
      reasons: [
        "missing_local_media: no local Golden recordings were found; the gate is a skip on CI, not a pass",
      ],
    };
    await Deno.writeTextFile(
      join(out, "smoke_5clip.json"),
      JSON.stringify(report, null, 2) + "\n",
    );
    await Deno.writeTextFile(
      join(out, "smoke_5clip.md"),
      smokeMarkdown(report),
    );
    if (jsonOnly) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(smokeMarkdown(report));
      console.log(`JSON: ${join(out, "smoke_5clip.json")}`);
    }
    if (requireMedia) Deno.exit(1);
    Deno.exit(0);
  }

  const clips: ClipVerdict[] = [];
  for (const item of planned) {
    const label = item.spec.id;
    if (!item.media) {
      clips.push({
        id: label,
        clip_id: item.spec.clip_id,
        status: "missing_local_media",
        truth: null,
        kills: null,
        deaths: null,
        death_error: null,
        sessions: null,
        ms_per_frame: null,
        anomalies: [{
          kind: "missing_media",
          at: null,
          detail: `missing recording ${item.spec.clip_id}`,
        }],
        reason: "missing_local_media",
      });
      continue;
    }
    const truth = item.truth
      ? counts(JSON.parse(await Deno.readTextFile(item.truth)))
      : null;
    if (!truth) {
      clips.push({
        id: label,
        clip_id: item.spec.clip_id,
        status: "missing_truth",
        truth: null,
        kills: null,
        deaths: null,
        death_error: null,
        sessions: null,
        ms_per_frame: null,
        anomalies: [],
        reason: `missing truth ${item.clip.truth ?? ""}`,
      });
      continue;
    }
    if (!jsonOnly) console.error(`[smoke] ${label}: ${item.media}`);
    const run = await runOne(
      root,
      item.spec,
      item.clip,
      item.media,
      out,
      fps,
      timeoutMs,
      retries,
    );
    const verdict = checkClip({
      id: label,
      clip_id: item.spec.clip_id,
      truth,
      deaths: run.summary.deaths,
      sessions: run.summary.sessions,
      ms_per_frame: run.summary.ms_per_frame,
      events: run.events,
    });
    if (run.reason) {
      verdict.status = "run_error";
      verdict.reason = run.reason;
    }
    clips.push(verdict);
  }

  const reasons = clips.flatMap((clip) => {
    if (clip.status === "pass") return [];
    if (clip.status === "run_error") {
      return [`${clip.id}: run_error (${clip.reason ?? "unknown"})`];
    }
    if (clip.status === "missing_local_media") {
      return [`${clip.id}: missing_local_media (partial media root)`];
    }
    if (clip.status === "missing_truth") {
      return [`${clip.id}: missing_truth (${clip.reason ?? ""})`];
    }
    return clip.anomalies.map((anomaly) =>
      `${clip.id}: ${anomaly.kind} at ${stamp(anomaly.at)}s — ${anomaly.detail}`
    );
  });
  const verdict = clips.every((clip) => clip.status === "pass")
    ? "pass"
    : "fail";
  const report: SmokeReport = {
    schema: "s3si-smoke-5clip/1",
    generated_at: new Date().toISOString(),
    fps,
    media_root: resolvedRoot,
    verdict,
    clips,
    reasons,
  };
  await Deno.writeTextFile(
    join(out, "smoke_5clip.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  await Deno.writeTextFile(join(out, "smoke_5clip.md"), smokeMarkdown(report));
  if (jsonOnly) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(smokeMarkdown(report));
    console.log(`JSON: ${join(out, "smoke_5clip.json")}`);
  }
  Deno.exit(verdict === "pass" ? 0 : 1);
}
