/** Golden-clip AB gate: run run_file.ts on main/current; report K/A/D, modes and ms/frame. */
import { basename, isAbsolute, join, resolve } from "node:path";
// deno-fmt-ignore
type Clip = { id: string; match_id?: string; language: string; mode: string; truth: string | null; media: { env?: string; local?: string[]; lan?: string[] } };
// deno-fmt-ignore
type KAD = { kills: number | null; assists: number | null; deaths: number | null };
type Metrics = KAD & { ms: number | null };
// deno-fmt-ignore
type Result = { id: string; mode: string; language: string; status: "pass" | "fail" | "missing_local_media" | "missing_truth" | "run_error"; truth: KAD | null; main: Metrics | null; current: Metrics | null; reason?: string };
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
async function runClip(
  dir: string,
  clip: Clip,
  media: string,
  out: string,
  fps: number,
): Promise<Metrics> {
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
  if (clip.match_id) args.push("--match", clip.match_id);
  const res = await new Deno.Command("deno", {
    args,
    cwd: join(dir, "video-analyzer"),
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (res.code !== 0) {
    throw new Error(
      new TextDecoder().decode(res.stderr).trim().split("\n").slice(-4).join(
        " | ",
      ),
    );
  }
  const events = (await Deno.readTextFile(jsonl)).split("\n").filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as { event?: string }];
      } catch {
        return [];
      }
    });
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
  return {
    ...counts({ result: summary, events }),
    ms: num(summary.ms_per_frame) ?? num(state?.process_ms),
  };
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
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
}
function markdown(report: Record<string, unknown>): string {
  const kad = (v: KAD | null) =>
    v ? `${v.kills ?? "—"}/${v.assists ?? "—"}/${v.deaths ?? "—"}` : "—";
  const clips = report.clips as Result[];
  const lines = [
    "# Golden clip AB gate",
    "",
    `Verdict: **${report.verdict}** · ${report.current_source} vs ${report.main_source}`,
    "",
    "| clip | mode | lang | status | truth K/A/D | main K/A/D | current K/A/D | main ms/f | current ms/f |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...clips.map((c) =>
      `| \`${c.id}\` | ${c.mode} | ${c.language} | ${c.status} | ${
        kad(c.truth)
      } | ${kad(c.main)} | ${kad(c.current)} | ${c.main?.ms ?? "—"} | ${
        c.current?.ms ?? "—"
      } |`
    ),
  ];
  const perf = report.perf as Record<string, unknown>;
  lines.push(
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
  const manifest = JSON.parse(
    await Deno.readTextFile(manifestPath),
  ) as { required_modes: string[]; clips: Clip[] };
  await Deno.mkdir(join(out, "current"), { recursive: true });
  if (mainDir) await Deno.mkdir(join(out, "main"), { recursive: true });
  // deno-fmt-ignore
  const base = (clip: Clip, status: Result["status"]): Result => ({ id: clip.id, mode: clip.mode, language: clip.language, status, truth: null, main: null, current: null });
  const clips: Result[] = [];
  for (const clip of manifest.clips) {
    const resolved = await resolveClip(root, clip);
    const truth = resolved.truth
      ? counts(JSON.parse(await Deno.readTextFile(resolved.truth)))
      : null;
    if (!resolved.media || !resolved.truth) {
      // deno-fmt-ignore
      clips.push({ ...base(clip, resolved.media ? "missing_truth" : "missing_local_media"), truth });
      continue;
    }
    try {
      const current = await runClip(currentDir, clip, resolved.media, out, fps);
      const main = mainDir
        ? await runClip(mainDir, clip, resolved.media, out, fps)
        : null;
      clips.push({
        ...base(clip, exact(truth, current) ? "pass" : "fail"),
        truth,
        main,
        current,
      });
    } catch (error) {
      clips.push({
        ...base(clip, "run_error"),
        truth,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const evaluated = clips.filter((c) =>
    c.status === "pass" || c.status === "fail"
  );
  const coverage = Object.fromEntries(
    manifest.required_modes.map((mode) => [
      mode,
      evaluated.filter((c) => c.mode === mode).map((c) => c.id),
    ]),
  );
  const mainMs = median(evaluated.map((c) => c.main?.ms ?? null));
  const currentMs = median(evaluated.map((c) => c.current?.ms ?? null));
  const perfPass = currentMs === null ||
    (currentMs <= maxMs &&
      (mainMs === null || currentMs <= mainMs * (1 + maxRegression)));
  const reasons = clips.filter((c) => c.status !== "pass").map((c) =>
    `${c.id}: ${c.status}${c.reason ? ` (${c.reason})` : ""}`
  );
  for (const [mode, ids] of Object.entries(coverage)) {
    if (!ids.length) reasons.push(`mode ${mode}: no evaluated clip`);
  }
  if (!perfPass) reasons.push("ms/frame exceeded the performance redline");
  const verdict = clips.some((c) => c.status === "fail") || !perfPass
    ? "fail"
    : reasons.length
    ? "incomplete"
    : "pass";
  const report = {
    main_source: mainDir ?? "not run",
    current_source: currentDir,
    manifest: manifestPath,
    clips,
    coverage,
    perf: {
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
    (Deno.args.includes("--strict") && verdict === "incomplete")
  ) Deno.exit(1);
}
