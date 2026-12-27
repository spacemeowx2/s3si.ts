/** Golden-clip AB gate: run run_file.ts on main/current; report K/A/D, modes and ms/frame. */
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  completeCounts,
  expected,
  identifyClip,
  type Role,
  type Run,
  scoreClip,
  suiteDigest,
} from "./release_suite.ts";
import {
  DEFAULT_MIN_EXACT_KAD_RATE,
  DEFAULT_MIN_MATCH_DETECTED_RATE,
  evaluateGoldenQuality,
  type KnownFailure,
  loadKnownFailures,
} from "./golden_quality.ts";
// deno-fmt-ignore
type Clip = { id: string; match_id?: string; language: string; mode: string; truth: string | null; media: { env?: string; local?: string[]; lan?: string[] } };
// deno-fmt-ignore
type KAD = { kills: number | null; assists: number | null; deaths: number | null };
type Metrics = KAD & { ms: number | null; sessions?: number; frames?: number };
// deno-fmt-ignore
type Result = { role?: Role; id: string; mode: string; language: string; status: "pass" | "fail" | "missing_local_media" | "missing_truth" | "run_error"; truth: KAD | null; main: Metrics | null; current: Metrics | null; reason?: string };
const exists = (p: string) => Deno.stat(p).then(() => true).catch(() => false);
const num = (v: unknown) => typeof v === "number" ? v : null;
const first = async (paths: string[]) => {
  for (const path of paths) if (await exists(path)) return path;
  return null;
};
export function counts(data: Record<string, unknown>): KAD {
  const result = (data.result ?? {}) as Record<string, unknown>;
  const events = (data.events ?? []) as Array<{ event?: string }>;
  const hits = (name: string) => events.filter((e) => e.event === name).length;
  const kills = num(result.personal_kills) ?? num(result.kills) ??
    (hits("kill") || null);
  const deaths = num(result.personal_deaths) ?? num(result.deaths) ??
    (hits("death") || null);
  const splats = num(result.splats_and_assists);
  const assists = num(result.personal_assists) ?? num(result.assists) ??
    (splats !== null && kills !== null ? Math.max(0, splats - kills) : null) ??
    (hits("assist") || null);
  return { kills, assists, deaths };
}
export async function resolveClip(root: string, clip: Clip) {
  const path = (p: string) => isAbsolute(p) ? p : join(root, p);
  const host = Deno.env.get("S3SI_LAN_HOST") ?? "SpaceI5-950";
  const roots = [
    Deno.env.get("S3SI_LAN_ROOT"),
    `/Volumes/${host}`,
    join(Deno.env.get("HOME") ?? "", host),
    `/mnt/${host}`,
  ].filter(Boolean) as string[];
  const mediaRoot = Deno.env.get("S3SI_GOLDEN_MEDIA_DIR") ??
    Deno.env.get("S3SI_GOLDEN_MEDIA_ROOT");
  const persistent = [
    mediaRoot,
    "/Volumes/SSD/s3si-golden-media",
    join(Deno.env.get("HOME") ?? "", "s3si-golden-media"),
  ].filter(Boolean) as string[];
  const env = clip.media.env ? Deno.env.get(clip.media.env) : null;
  const mediaOf = (p: string) => {
    const name = basename(p);
    return [
      path(p),
      ...(mediaRoot ? [join(mediaRoot, p), join(mediaRoot, name)] : []),
      ...persistent.flatMap((base) => [
        join(base, p),
        join(base, name),
        join(base, "recordings", name),
        join(base, "recordings", "golden", name),
      ]),
    ];
  };
  const local = (clip.media.local ?? []).flatMap(mediaOf);
  const lan = (clip.media.lan ?? []).flatMap((p) =>
    roots.map((r) =>
      join(r, p.startsWith(`${host}/`) ? p.slice(host.length + 1) : p)
    )
  );
  const media = await first([env ?? "", ...local, ...lan].filter(Boolean));
  const truth = clip.truth
    ? await first([
      path(clip.truth),
      ...persistent.flatMap((base) => [
        join(base, clip.truth!),
        join(base, "truth", basename(clip.truth!)),
      ]),
    ])
    : null;
  return { media, truth };
}
export async function runClip(
  dir: string,
  clip: Clip,
  media: string,
  out: string,
  fps: number,
  team: boolean,
  record: boolean,
): Promise<Run> {
  const jsonl = join(out, `${clip.id}.jsonl`);
  const args = [
    "run",
    "-A",
    join(dir, "video-analyzer/live_next/run_file.ts"),
    "--file",
    media,
    "--fps",
    String(fps),
    "--out",
    jsonl,
    "--ui-lang",
    clip.language,
  ];
  if (team) args.push("--team");
  if (record) {
    const obsDir = join(out, "observations");
    await Deno.mkdir(obsDir, { recursive: true });
    args.push("--record-observations", join(obsDir, clip.id + ".jsonl"));
  }
  if (clip.match_id) args.push("--match", clip.match_id);
  const start = performance.now();
  const res = await new Deno.Command(Deno.execPath(), {
    args,
    cwd: join(dir, "video-analyzer"),
    stdout: "piped",
    stderr: "piped",
  }).output();
  const elapsed = performance.now() - start;
  if (res.code !== 0) {
    throw new Error(
      new TextDecoder().decode(res.stderr).trim().split("\n").slice(-4).join(
        " | ",
      ),
    );
  }
  const events = (await Deno.readTextFile(jsonl)).split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { event?: string });
  const lines = new TextDecoder().decode(res.stdout).trim().split("\n")
    .reverse();
  let summary: Record<string, unknown> = {};
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        summary = parsed as Record<string, unknown>;
        break;
      }
    } catch {
      // Model bootstrap logs are not JSON; keep looking for the summary.
    }
  }
  const state = summary.state as Record<string, unknown> | undefined;
  const frames = num(state?.frames) ?? 0;
  // Require explicit totals, including zero. Deriving both sides of this
  // check from the event file would conceal an incomplete run summary.
  const values = counts({ result: summary });
  const sessions = num(summary.sessions);
  if (
    !Number.isSafeInteger(frames) || frames <= 0 || sessions === null ||
    sessions !== events.filter((e) => e.event === "session_start").length ||
    sessions !== events.filter((e) => e.event === "session_end").length ||
    (["kill", "death", "assist"] as const).some((e) =>
      values[`${e}s`] !== events.filter((x) => x.event === e).length
    )
  ) throw Error("Event file and run summary disagree");
  // The same clock on both sides includes decode, startup and all frames.
  // Older baselines only print a live EWMA of the final frames.
  return { ...values, sessions, frames, ms: elapsed / frames };
}
export function exact(truth: KAD | null, got: Metrics | null): boolean {
  if (!truth || !got) return false;
  return (truth.kills === null || truth.kills === got.kills) &&
    (truth.assists === null || truth.assists === got.assists) &&
    (truth.deaths === null || truth.deaths === got.deaths);
}
export function median(values: Array<number | null>): number | null {
  const sorted = values.filter((v): v is number => v !== null && v > 0)
    .sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
function markdown(report: Record<string, unknown>): string {
  const kad = (v: KAD | null) =>
    v ? `${v.kills ?? "—"}/${v.assists ?? "—"}/${v.deaths ?? "—"}` : "—";
  const clips = report.clips as Result[];
  const quality = report.quality as {
    pass: boolean;
    floors: Record<string, number>;
    metrics: {
      match_detected: { count: number; total: number; rate: number | null };
      exact_kad: { count: number; total: number; rate: number | null };
      clips: Array<{
        id: string;
        match_detected: boolean | null;
        exact_kad: boolean | null;
        registered_failures: string[];
      }>;
    };
  };
  const qualityById = new Map(
    quality.metrics.clips.map((clip) => [clip.id, clip]),
  );
  const flag = (value: boolean | null | undefined) =>
    value === null || value === undefined ? "n/a" : value ? "yes" : "NO";
  const pct = (rate: number | null) =>
    rate === null ? "n/a" : `${(rate * 100).toFixed(1)}%`;
  const lines = [
    "# Golden clip AB gate",
    "",
    `Verdict: **${report.verdict}** · ${report.current_source} vs ${report.main_source}`,
    "",
    "| clip | scope | mode | lang | status | detected | exact K/A/D | truth K/A/D | main K/A/D | current K/A/D | main ms/f | current ms/f |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...clips.map((c) => {
      const q = qualityById.get(c.id);
      const registered = q?.registered_failures.length
        ? ` (${q.registered_failures.join(",")})`
        : "";
      return `| \`${c.id}\` | ${
        c.role ?? "unresolved"
      } | ${c.mode} | ${c.language} | ${c.status} | ${
        flag(q?.match_detected)
      } | ${flag(q?.exact_kad)}${registered} | ${kad(c.truth)} | ${
        kad(c.main)
      } | ${kad(c.current)} | ${c.main?.ms ?? "—"} | ${c.current?.ms ?? "—"} |`;
    }),
  ];
  const perf = report.perf as Record<string, unknown>;
  lines.push(
    "",
    "## Quality",
    "",
    `match detected ${quality.metrics.match_detected.count}/${quality.metrics.match_detected.total} (${
      pct(quality.metrics.match_detected.rate)
    }) · exact K/A/D ${quality.metrics.exact_kad.count}/${quality.metrics.exact_kad.total} (${
      pct(quality.metrics.exact_kad.rate)
    }) · floors detected ≥ ${
      pct(quality.floors.match_detected_rate)
    } / exact K/A/D ≥ ${pct(quality.floors.exact_kad_rate)} · ${
      quality.pass ? "PASS" : "FAIL"
    }`,
    "",
    "## Perf",
    "",
    `main ${perf.main_ms ?? "—"} · current ${
      perf.current_ms ?? "—"
    } ms/frame · ${perf.pass ? "PASS" : "FAIL"}`,
    ...(report.reasons as string[]).map((r) => `\n- ${r}`),
  );
  return lines.join("\n") + "\n";
}
if (import.meta.main) {
  const arg = (name: string) => {
    const i = Deno.args.indexOf(name);
    return i >= 0 ? Deno.args[i + 1] : undefined;
  };
  const root = resolve(Deno.cwd());
  const out = resolve(
    arg("--out") ?? join(root, "video-analyzer/eval/out/golden"),
  );
  const fps = Number(arg("--fps") ?? 5);
  const maxMs = Number(arg("--max-ms-per-frame") ?? 140);
  const maxRegression = Number(arg("--max-regression") ?? 0.15);
  const minExactKadRate = Number(
    arg("--min-exact-kad-rate") ?? DEFAULT_MIN_EXACT_KAD_RATE,
  );
  const minMatchDetectedRate = Number(
    arg("--min-match-detected-rate") ?? DEFAULT_MIN_MATCH_DETECTED_RATE,
  );
  for (
    const [name, value] of [
      ["--min-exact-kad-rate", minExactKadRate],
      ["--min-match-detected-rate", minMatchDetectedRate],
    ] as const
  ) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw Error(`${name} must be a finite number in [0, 1]`);
    }
  }
  const release = Deno.args.includes("--release");
  const strict = release || Deno.args.includes("--strict");
  const team = Deno.args.includes("--team");
  const currentDir = root;
  const mainDir = Deno.args.includes("--no-main")
    ? null
    : arg("--main-dir")
    ? resolve(arg("--main-dir")!)
    : null;
  const goldenMediaRoot = Deno.env.get("S3SI_GOLDEN_MEDIA_DIR") ??
    Deno.env.get("S3SI_GOLDEN_MEDIA_ROOT");
  const manifestPath = await first(
    [
      arg("--manifest"),
      Deno.env.get("S3SI_GOLDEN_MANIFEST"),
      goldenMediaRoot ? join(goldenMediaRoot, "golden_clips.json") : undefined,
      join(root, "video-analyzer/eval/golden_clips.json"),
    ].filter(Boolean) as string[],
  );
  if (!manifestPath) throw new Error("No golden clip manifest was found.");
  if (release && arg("--manifest") && manifestPath !== arg("--manifest")) {
    throw Error("Requested release manifest is missing");
  }
  const knownFailuresArg = arg("--known-failures") ??
    Deno.env.get("S3SI_GOLDEN_KNOWN_FAILURES");
  const defaultKnownFailures = join(
    root,
    "video-analyzer/eval/golden_known_failures.json",
  );
  const knownFailuresPath = knownFailuresArg
    ? resolve(knownFailuresArg)
    : await exists(defaultKnownFailures)
    ? defaultKnownFailures
    : null;
  if (
    knownFailuresArg && knownFailuresPath && !(await exists(knownFailuresPath))
  ) {
    throw Error(
      `Requested known-failure allowlist is missing: ${knownFailuresPath}`,
    );
  }
  const knownFailures: KnownFailure[] = knownFailuresPath
    ? await loadKnownFailures(knownFailuresPath)
    : [];
  const manifest = JSON.parse(
    await Deno.readTextFile(manifestPath),
  ) as { required_modes: string[]; clips: Clip[] };
  await Deno.mkdir(join(out, "current"), { recursive: true });
  if (mainDir) await Deno.mkdir(join(out, "main"), { recursive: true });
  // deno-fmt-ignore
  const base = (clip: Clip, status: Result["status"]): Result => ({ id: clip.id, mode: clip.mode, language: clip.language, status, truth: null, main: null, current: null });
  const clips: Result[] = [];
  const keys = new Set<string>();
  const roles = { full: 0, partial: 0, validation: 0 };
  const validationPath = arg("--validation-manifest");
  const validation: Clip[] = validationPath
    ? JSON.parse(await Deno.readTextFile(validationPath)).clips
    : [];
  if (
    release &&
    (!mainDir || maxRegression > 0.15 || maxMs > 140 ||
      !Number.isFinite(maxRegression + maxMs) ||
      fps !== (team ? 10 : 5) || Boolean(validationPath) !== team)
  ) {
    throw Error(
      "Release requires paired 5 fps or 10 fps --team with validation",
    );
  }
  if (
    release && mainDir &&
    await Deno.realPath(mainDir) === await Deno.realPath(currentDir)
  ) {
    throw Error("Release needs two distinct checkouts");
  }
  const all = [...manifest.clips, ...validation];
  if (
    !all.length || new Set(all.map((c) => c.id)).size !== all.length ||
    all.some((c) => !/^[-.a-z0-9_]+$/i.test(c.id))
  ) throw Error("Missing, duplicate or invalid clip ID");
  for (const [idx, clip] of all.entries()) {
    const resolved = await resolveClip(root, clip);
    let truth: KAD | null = null;
    let role: Role = "full";
    if (!resolved.media || !resolved.truth) {
      clips.push(
        base(clip, resolved.media ? "missing_truth" : "missing_local_media"),
      );
      continue;
    }
    try {
      const bytes = await Deno.readFile(resolved.truth);
      const meta = JSON.parse(new TextDecoder().decode(bytes));
      truth = counts(meta);
      if (release || meta.partial_recording === true) {
        const entry = await identifyClip(resolved.media, bytes, meta);
        if (
          clip.language !== entry.language || clip.mode !== entry.mode ||
          clip.match_id
        ) {
          throw Error(
            "Release clip configuration differs from the frozen corpus",
          );
        }
        if (keys.has(entry.key)) throw Error("Repeat release clip");
        if ((idx >= manifest.clips.length) !== (entry.role === "validation")) {
          throw Error("Wrong suite");
        }
        keys.add(entry.key);
        role = entry.role;
      }
      if (strict && !completeCounts(truth)) throw Error("Missing K/D/A label");
      const run = (dir: string, side: string) =>
        runClip(
          dir,
          clip,
          resolved.media!,
          join(out, side),
          fps,
          team,
          release && team,
        );
      // Pair clips and alternate the first checkout, keeping both event files.
      let main: Run | null = null;
      if (mainDir && idx % 2 === 0) main = await run(mainDir, "main");
      const current = await run(currentDir, "current");
      if (mainDir && idx % 2 !== 0) main = await run(mainDir, "main");
      const reason = strict || role === "partial"
        ? scoreClip(role, truth, current, main)
        : exact(truth, current)
        ? null
        : "count mismatch";
      roles[role]++;
      console.error(`[${idx + 1}/${all.length}] ${role} ${reason ?? "pass"}`);
      clips.push({
        ...base(clip, reason ? "fail" : "pass"),
        role,
        truth: role === "partial" ? null : truth,
        main,
        current,
        ...(reason ? { reason } : {}),
      });
    } catch (error) {
      clips.push({
        ...base(clip, "run_error"),
        role,
        truth,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const evaluated = clips.filter((c) =>
    c.status === "pass" || c.status === "fail"
  );
  const full = evaluated.filter((c) => c.role === "full");
  const coverage = Object.fromEntries(
    manifest.required_modes.map((mode) => [
      mode,
      full.filter((c) => c.mode === mode).map((c) => c.id),
    ]),
  );
  const mainMs = median(full.map((c) => c.main?.ms ?? null));
  const currentMs = median(full.map((c) => c.current?.ms ?? null));
  const mean = (side: "main" | "current") => {
    let frames = 0, total = 0;
    for (const c of evaluated) {
      const run = c[side] as Run | null;
      if (!run) return null;
      frames += run.frames;
      total += run.ms * run.frames;
    }
    return frames ? total / frames : null;
  };
  const allMs = mean("current"), baseAllMs = mean("main");
  const perfPass = allMs !== null && allMs <= maxMs &&
    (!mainDir ||
      (baseAllMs !== null && allMs <= baseAllMs * (1 + maxRegression))) &&
    currentMs !== null && currentMs <= maxMs &&
    (!mainDir ||
      (mainMs !== null && currentMs <= mainMs * (1 + maxRegression)));
  const reasons = clips.filter((c) => c.status !== "pass").map((c) =>
    `${c.id}: ${c.status}${c.reason ? ` (${c.reason})` : ""}`
  );
  for (const [mode, ids] of Object.entries(coverage)) {
    if (!ids.length) reasons.push(`mode ${mode}: no evaluated clip`);
  }
  if (release) {
    if (
      roles.full !== expected.full || roles.partial !== expected.partial ||
      roles.validation !== (team ? expected.validation : 0)
    ) reasons.push("Incomplete release corpus");
    for (
      const mode of ["splat_zones", "tower_control", "rainmaker", "clam_blitz"]
    ) if (!coverage[mode]?.length) reasons.push("Missing mode " + mode);
  }
  if (!perfPass) reasons.push("ms/frame exceeded the performance redline");
  // Relative parity (`delta == 0`) is not enough: every failing truth clip
  // must be fixed or explicitly registered, and the absolute rates must stay
  // above their floors.
  const quality = evaluateGoldenQuality(clips, {
    min_exact_kad_rate: minExactKadRate,
    min_match_detected_rate: minMatchDetectedRate,
    known_failures: knownFailures,
  });
  reasons.push(...quality.reasons);
  const verdict = clips.some((c) => c.status === "fail") || !perfPass ||
      !quality.pass
    ? "fail"
    : reasons.length
    ? "incomplete"
    : "pass";
  const complete = roles.full === expected.full &&
    roles.partial === expected.partial &&
    roles.validation === (team ? expected.validation : 0) &&
    evaluated.length === all.length &&
    ["splat_zones", "tower_control", "rainmaker", "clam_blitz"].every((mode) =>
      coverage[mode]?.length
    );
  const prefix = team ? "desktop" : "golden";
  const fullExact = full.filter((c) => c.status === "pass").length;
  const partialPass = evaluated.filter((c) =>
    c.role === "partial" && c.status === "pass"
  ).length;
  const validationRegressions = clips.filter((c) =>
    c.role === "validation" && c.status !== "pass"
  ).length;
  // Each runner contributes its own measurements. The caller also supplies
  // both process exit codes, which cannot be known before this script exits.
  const proofMetrics = release
    ? {
      golden_suite_sha256: suiteDigest,
      [prefix + "_gate_strict"]: Number(strict),
      [prefix + "_gate_fps"]: fps,
      [prefix + "_gate_team"]: Number(team),
      [prefix + "_gate_coverage_complete"]: Number(complete),
      [prefix + "_gate_verdict"]: verdict,
      [prefix + "_gate_perf_pass"]: Number(perfPass),
      [prefix + "_quality_pass"]: Number(quality.pass),
      [prefix + "_quality_failures"]: quality.failures.length,
      [prefix + "_match_detected_rate"]: quality.metrics.match_detected.rate ??
        0,
      [prefix + "_exact_kad_rate"]: quality.metrics.exact_kad.rate ?? 0,
      [prefix + "_match_detected_clips"]: quality.metrics.match_detected.count,
      [prefix + "_exact_kad_clips"]: quality.metrics.exact_kad.count,
      [prefix + "_partial_pass"]: partialPass,
      [prefix + "_gate_clips"]: full.length,
      [prefix + "_gate_pass"]: fullExact,
      [prefix + "_gate_fail"]: clips.filter((c) => c.status === "fail").length,
      [prefix + "_gate_run_error"]:
        clips.filter((c) => c.status === "run_error").length,
      ...(team
        ? {
          desktop_full_exact: fullExact,
          validation_checked: roles.validation,
          validation_regression_clips: validationRegressions,
        }
        : {}),
    }
    : undefined;
  const report = {
    proof_metrics: proofMetrics,
    fps,
    team,
    strict,
    roles,
    full_exact: fullExact,
    partial_pass: partialPass,
    validation_exact:
      clips.filter((c) => c.role === "validation" && exact(c.truth, c.current))
        .length,
    validation_regressions: validationRegressions,
    quality_pass: quality.pass,
    match_detected: quality.metrics.match_detected.count,
    match_detected_total: quality.metrics.match_detected.total,
    match_detected_rate: quality.metrics.match_detected.rate,
    exact_kad: quality.metrics.exact_kad.count,
    exact_kad_total: quality.metrics.exact_kad.total,
    exact_kad_rate: quality.metrics.exact_kad.rate,
    quality: {
      pass: quality.pass,
      floors: quality.floors,
      metrics: quality.metrics,
      known_failures: knownFailures,
      allowlist_used: quality.allowlist_used,
      failures: quality.failures,
      reasons: quality.reasons,
    },
    ...(release ? { suite_sha256: suiteDigest } : {}),
    main_source: mainDir ?? "not run",
    current_source: currentDir,
    manifest: manifestPath,
    clips,
    coverage,
    perf: {
      timing: "wall_ms_per_frame",
      all_main_ms: baseAllMs,
      all_current_ms: allMs,
      main_ms: mainMs,
      current_ms: currentMs,
      max_ms: maxMs,
      max_regression: maxRegression,
      pass: perfPass,
    },
    verdict,
    reasons,
  };
  await Deno.mkdir(out, { recursive: true });
  await Deno.writeTextFile(
    join(out, "golden_gate.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  await Deno.writeTextFile(join(out, "golden_gate.md"), markdown(report));
  console.log(markdown(report));
  console.log(`JSON: ${join(out, "golden_gate.json")}`);
  if (
    verdict === "fail" ||
    (strict && verdict === "incomplete")
  ) Deno.exit(1);
}
