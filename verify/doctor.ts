/**
 * `deno task doctor` — environment, build freshness and asset check for the
 * verify-s3si loop. Mirrors the "clear STALE BUILD before driving" rule from
 * the project verification skill.
 *
 * It is intentionally read-only and quick: it checks git/checkout context,
 * toolchain versions, Feature Map tree drift, generated GUI bundle freshness,
 * golden media/observation availability, whether the live overlay port is in
 * use, and leftover acceptance worktrees. It does not start servers or mutate
 * profiles.
 */
import { join, relative, resolve } from "node:path";
import { findChromiumBinary } from "./cdp.ts";
import { checkFeatureSkillTree, FEATURES_REL } from "./feature-skill.ts";
import { REPO_ROOT, runCmd } from "./worktree.ts";

export type DoctorStatus = "pass" | "info" | "warn" | "fail";

export interface DoctorItem {
  id: string;
  status: DoctorStatus;
  label: string;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  root: string;
  generatedAt: string;
  items: DoctorItem[];
  failures: number;
  warnings: number;
}

export interface BuildFreshness {
  status: "fresh" | "stale" | "absent";
  artifact: string;
  artifactMtime: number | null;
  newestSource: string | null;
  newestSourceMtime: number | null;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".accept",
  "artifacts",
  "__pycache__",
]);

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function listFiles(dir: string, out: string[] = []): Promise<string[]> {
  let entries: Deno.DirEntry[];
  try {
    entries = [];
    for await (const entry of Deno.readDir(dir)) entries.push(entry);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await listFiles(join(dir, entry.name), out);
    } else if (entry.isFile) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

export async function newestMtime(
  paths: string[],
): Promise<{ path: string; mtimeMs: number } | null> {
  let newest: { path: string; mtimeMs: number } | null = null;
  const files: string[] = [];
  for (const path of paths) {
    try {
      const stat = await Deno.stat(path);
      if (stat.isDirectory) await listFiles(path, files);
      else if (stat.isFile) files.push(path);
    } catch {
      // Missing optional source root: ignore.
    }
  }
  for (const file of files) {
    try {
      const stat = await Deno.stat(file);
      const mtimeMs = stat.mtime?.getTime() ?? 0;
      if (!newest || mtimeMs > newest.mtimeMs) {
        newest = { path: file, mtimeMs };
      }
    } catch {
      // File vanished during walk: ignore.
    }
  }
  return newest;
}

export async function assessBuildFreshness(
  root: string,
  artifactRel: string,
  sourceRels: string[],
): Promise<BuildFreshness> {
  const repo = resolve(root);
  const artifact = join(repo, artifactRel);
  const artifactStat = await Deno.stat(artifact).catch(() => null);
  if (!artifactStat || !artifactStat.isFile) {
    return {
      status: "absent",
      artifact: artifactRel,
      artifactMtime: null,
      newestSource: null,
      newestSourceMtime: null,
    };
  }
  const artifactMtime = artifactStat.mtime?.getTime() ?? 0;
  const newest = await newestMtime(sourceRels.map((rel) => join(repo, rel)));
  if (newest && newest.mtimeMs > artifactMtime) {
    return {
      status: "stale",
      artifact: artifactRel,
      artifactMtime,
      newestSource: relative(repo, newest.path).replaceAll("\\", "/"),
      newestSourceMtime: newest.mtimeMs,
    };
  }
  return {
    status: "fresh",
    artifact: artifactRel,
    artifactMtime,
    newestSource: newest?.path ?? null,
    newestSourceMtime: newest?.mtimeMs ?? null,
  };
}

export function parseSemver(
  text: string,
): [number, number, number] | null {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

export function versionAtLeast(actual: string, required: string): boolean {
  const a = parseSemver(actual);
  const r = parseSemver(required);
  if (!a || !r) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== r[i]) return a[i] > r[i];
  }
  return true;
}

export function nodeVersionCheck(
  version: string | null,
  required: string,
): { status: "pass" | "warn"; detail: string } {
  if (!version) {
    return {
      status: "warn",
      detail: "not found (needed for GUI npm scripts)",
    };
  }
  if (versionAtLeast(version, required)) {
    return { status: "pass", detail: version };
  }
  return {
    status: "warn",
    detail: `${version} (GUI wants >= ${required})`,
  };
}

async function firstLine(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<string | null> {
  try {
    const res = await runCmd(cmd, args, cwd);
    if (!res.ok) return null;
    const text = (res.stdout || res.stderr).trim();
    return text.split("\n")[0]?.trim() || null;
  } catch {
    return null;
  }
}

async function gitContext(
  root: string,
): Promise<{ item: DoctorItem; branch: string; sha: string }> {
  const gitMarker = join(root, ".git");
  let layout = "main workspace";
  try {
    const stat = await Deno.stat(gitMarker);
    if (stat.isFile) layout = "isolated checkout (worktree)";
  } catch {
    layout = "not a git checkout";
  }
  const shaRes = await runCmd("git", ["rev-parse", "--short=12", "HEAD"], root);
  const branchRes = await runCmd(
    "git",
    ["rev-parse", "--abbrev-ref", "HEAD"],
    root,
  );
  const statusRes = await runCmd("git", ["status", "--porcelain"], root);
  const sha = shaRes.ok ? shaRes.stdout.trim() : "unknown";
  const branch = branchRes.ok ? branchRes.stdout.trim() : "unknown";
  const dirty = statusRes.ok
    ? statusRes.stdout.split("\n").filter((line) => line.trim()).length
    : -1;
  const ok = shaRes.ok && branchRes.ok;
  return {
    item: {
      id: "context",
      status: ok ? "pass" : "fail",
      label: "Context",
      detail: `${layout} · branch ${branch} · HEAD ${sha}${
        dirty >= 0
          ? ` · ${dirty === 0 ? "clean" : `${dirty} dirty path(s)`}`
          : ""
      }`,
    },
    branch,
    sha,
  };
}

async function toolchainItems(root: string): Promise<DoctorItem[]> {
  const items: DoctorItem[] = [];
  const denoV = await firstLine("deno", ["--version"], root);
  const denoOk = denoV !== null && versionAtLeast(denoV, "2.0.0");
  items.push({
    id: "tool-deno",
    status: denoOk ? "pass" : "fail",
    label: "Deno",
    detail: denoV
      ? `${denoV.split(" ").slice(0, 2).join(" ")} (>=2 required)`
      : "not found",
  });

  const gitV = await firstLine("git", ["--version"], root);
  items.push({
    id: "tool-git",
    status: gitV ? "pass" : "fail",
    label: "git",
    detail: gitV ?? "not found",
  });

  const pkgPath = join(root, "gui", "package.json");
  let nodeReq = "22.6.0";
  try {
    const pkg = JSON.parse(await Deno.readTextFile(pkgPath)) as {
      engines?: { node?: string };
    };
    nodeReq = pkg.engines?.node?.replace(/[^0-9.]/g, "") || nodeReq;
  } catch {
    // optional
  }
  const nodeV = await firstLine("node", ["--version"], root);
  const nodeCheck = nodeVersionCheck(nodeV, nodeReq);
  items.push({
    id: "tool-node",
    status: nodeCheck.status,
    label: "Node",
    detail: nodeCheck.detail,
  });
  const npmV = await firstLine("npm", ["--version"], root);
  items.push({
    id: "tool-npm",
    status: npmV ? "pass" : "warn",
    label: "npm",
    detail: npmV ?? "not found (needed for GUI bundle/build)",
  });

  let goReq = "1.27.3";
  try {
    const gomod = await Deno.readTextFile(join(root, "gui", "go.mod"));
    const m = /^go\s+(\d+\.\d+(?:\.\d+)?)/m.exec(gomod);
    if (m) goReq = m[1];
  } catch {
    // optional
  }
  const goV = await firstLine("go", ["version"], join(root, "gui"));
  const goOk = goV !== null && versionAtLeast(goV, goReq);
  items.push({
    id: "tool-go",
    status: goV ? (goOk ? "pass" : "warn") : "warn",
    label: "Go",
    detail: goV
      ? `${
        goV.replace(/^go version\s+/, "").split(" ")[0]
      } (go.mod requires ${goReq})`
      : `not found (GUI build/tests require ${goReq}; Go can auto-fetch toolchains)`,
  });

  const ffmpegV = await firstLine("ffmpeg", ["-version"], root);
  items.push({
    id: "tool-ffmpeg",
    status: ffmpegV ? "pass" : "info",
    label: "ffmpeg",
    detail: ffmpegV ??
      "not found (live capture/replay unavailable; set ffmpeg path in GUI)",
  });

  const ytV = await firstLine("yt-dlp", ["--version"], root);
  items.push({
    id: "tool-ytdlp",
    status: ytV ? "pass" : "info",
    label: "yt-dlp",
    detail: ytV ?? "not found (only needed for feedback VOD --download)",
  });

  const chromium = await findChromiumBinary();
  items.push({
    id: "tool-chromium",
    status: chromium ? "pass" : "warn",
    label: "Chromium",
    detail: chromium ??
      "not found (set CHROME_BIN or install Playwright chromium for overlay CDP/verify:ui)",
  });

  return items;
}

async function buildFreshnessItems(root: string): Promise<DoctorItem[]> {
  const items: DoctorItem[] = [];
  const bundleSources = [
    "s3si.ts",
    "deps.ts",
    "deno.json",
    "deno.lock",
    "src",
  ];
  const bundle = await assessBuildFreshness(
    root,
    "gui/resources/bundle/manifest.json",
    bundleSources,
  );
  items.push({
    id: "build-s3si",
    status: bundle.status === "fresh"
      ? "pass"
      : bundle.status === "stale"
      ? "fail"
      : "info",
    label: "GUI bundle",
    detail: bundle.status === "fresh"
      ? `${bundle.artifact} fresh`
      : bundle.status === "stale"
      ? `STALE BUILD: ${bundle.newestSource} is newer than ${bundle.artifact}; run (cd gui && npm run bundle:s3si)`
      : `${bundle.artifact} absent (not built; run (cd gui && npm run bundle:s3si) before a GUI drive)`,
  });

  const liveSources = [
    "video-analyzer/live_next",
    "video-analyzer/deno.json",
    "video-analyzer/recognition/gold/rosters.json",
    "video-analyzer/temporal/models/hmm.json",
    "video-analyzer/detect/models/context_small_calibration.json",
    "video-analyzer/models_b4/realtime.json",
  ];
  const live = await assessBuildFreshness(
    root,
    "gui/resources/live/manifest.json",
    liveSources,
  );
  items.push({
    id: "build-live",
    status: live.status === "fresh"
      ? "pass"
      : live.status === "stale"
      ? "fail"
      : "info",
    label: "Live bundle",
    detail: live.status === "fresh"
      ? `${live.artifact} fresh`
      : live.status === "stale"
      ? `STALE BUILD: ${live.newestSource} is newer than ${live.artifact}; run (cd gui && npm run bundle:live)`
      : `${live.artifact} absent (not built; run (cd gui && npm run bundle:live) before GUI/manual live)`,
  });

  const nodeModules = await exists(join(root, "gui", "node_modules"));
  items.push({
    id: "gui-node-modules",
    status: nodeModules ? "pass" : "info",
    label: "GUI deps",
    detail: nodeModules
      ? "gui/node_modules present"
      : "gui/node_modules absent (run cd gui && npm ci for npm bundle/mygo scripts)",
  });

  const denoBin = join(
    root,
    "gui",
    "resources",
    `${Deno.build.os === "darwin" ? "darwin" : Deno.build.os}-${
      Deno.build.arch === "x86_64" ? "amd64" : Deno.build.arch
    }`,
    "bin",
    Deno.build.os === "windows" ? "deno.exe" : "deno",
  );
  const hasDenoBin = await exists(denoBin);
  items.push({
    id: "gui-bundled-deno",
    status: hasDenoBin ? "pass" : "info",
    label: "Bundled Deno",
    detail: hasDenoBin
      ? `${denoBin.slice(root.length + 1)} present`
      : "not fetched (run cd gui && npm run fetch:deno before npm run build)",
  });

  const liveDeps = await exists(join(root, "video-analyzer", "node_modules"));
  const assistModel = await exists(
    join(root, "video-analyzer", "models_b4", "assist-yolo.onnx"),
  );
  items.push({
    id: "live-deps",
    status: liveDeps || assistModel ? "pass" : "info",
    label: "Live deps/models",
    detail: `onnxruntime-node ${
      liveDeps ? "present" : "absent (first run downloads it)"
    }; assist model ${
      assistModel
        ? "present"
        : "absent (kernel replay reports observations as unpinned, not stale)"
    }`,
  });

  return items;
}

async function goldenItems(root: string): Promise<DoctorItem[]> {
  const items: DoctorItem[] = [];
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE") ?? "";
  const mediaRoot = Deno.env.get("S3SI_GOLDEN_MEDIA_ROOT") ??
    "/Volumes/SSD/s3si-golden-media";
  const manifestCandidates = [
    Deno.env.get("S3SI_GOLDEN_MANIFEST") ?? "",
    join(mediaRoot, "golden_clips.json"),
    join(root, "video-analyzer", "eval", "golden_clips.json"),
    home ? join(home, "s3si-golden-media", "golden_clips.json") : "",
  ].filter(Boolean);
  let manifest: string | null = null;
  for (const candidate of manifestCandidates) {
    if (await exists(candidate)) {
      manifest = candidate;
      break;
    }
  }
  let mediaCount = 0;
  const truthDir = join(mediaRoot, "truth");
  if (await exists(mediaRoot)) {
    for await (const entry of Deno.readDir(mediaRoot)) {
      if (
        entry.isFile && /\.(mkv|mp4|m4v|webm|mov|ts|avi)$/i.test(entry.name)
      ) {
        mediaCount++;
      }
    }
  }
  let truthCount = 0;
  if (await exists(truthDir)) {
    for await (const entry of Deno.readDir(truthDir)) {
      if (entry.isFile && entry.name.endsWith(".json")) truthCount++;
    }
  }
  items.push({
    id: "golden-media",
    status: manifest && mediaCount > 0 ? "pass" : "info",
    label: "Golden media",
    detail: manifest
      ? `${mediaRoot} · manifest ${manifest} · ${mediaCount} recording(s), ${truthCount} truth file(s)`
      : `manifest not found (checked env/S3SI_GOLDEN_MEDIA_ROOT, /Volumes/SSD/s3si-golden-media, ~/s3si-golden-media)`,
  });

  const obsDir = Deno.env.get("S3SI_GOLDEN_OBS_DIR") ??
    "/Volumes/SSD/s3si-golden-observations";
  let obsCount = 0;
  if (await exists(obsDir)) {
    for await (const entry of Deno.readDir(obsDir)) {
      if (entry.isFile && entry.name.endsWith(".jsonl")) obsCount++;
    }
  }
  let tasks: Record<string, string> = {};
  try {
    const denoJson = JSON.parse(
      await Deno.readTextFile(join(root, "deno.json")),
    ) as { tasks?: Record<string, string> };
    tasks = denoJson.tasks ?? {};
  } catch {
    // ignore
  }
  const replayGolden = typeof tasks["replay:golden"] === "string";
  items.push({
    id: "golden-observations",
    status: obsCount > 0 ? "pass" : "info",
    label: "Golden observations",
    detail: obsCount > 0
      ? `${obsDir} · ${obsCount} stream(s); ${
        replayGolden
          ? "replay:golden task present"
          : "replay:golden task absent on this checkout (verify:fast falls back to replay:kernel --strict-freshness)"
      }`
      : `no *.jsonl in ${obsDir}; verify:fast falls back to checked-in fixtures`,
  });

  return items;
}

async function probeLivePort(port: number): Promise<{
  open: boolean;
  s3si: boolean;
  detail: string;
}> {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const connect = Deno.connect({ hostname: "127.0.0.1", port }).then((conn) => {
    if (cancelled) {
      try {
        conn.close();
      } catch {
        // ignore
      }
      return null;
    }
    return conn;
  }).catch(() => null);
  const timeout = new Promise<null>((resolveTimeout) => {
    timer = setTimeout(() => {
      cancelled = true;
      resolveTimeout(null);
    }, 350);
  });
  const conn = await Promise.race([connect, timeout]);
  if (timer !== undefined) clearTimeout(timer);
  if (!conn) return { open: false, s3si: false, detail: `port ${port} free` };
  try {
    conn.close();
  } catch {
    // ignore
  }
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(1000),
    });
    if (res.ok) {
      const data = await res.json() as Record<string, unknown>;
      const state = data.state as Record<string, unknown> | undefined;
      const health = data.health as Record<string, unknown> | undefined;
      const isS3si = typeof data.mode === "string" &&
        typeof data.health === "object";
      return {
        open: true,
        s3si: isS3si,
        detail: isS3si
          ? `port ${port} in use by a running s3si live server (mode=${
            data.mode ?? "?"
          }, state=${state?.state ?? "?"}, health=${
            health?.status ?? "?"
          }); reuse it or stop it before starting another`
          : `port ${port} in use (HTTP ${res.status} on /healthz; not an s3si live server)`,
      };
    }
    return {
      open: true,
      s3si: false,
      detail:
        `port ${port} in use (HTTP ${res.status} on /healthz; not an s3si live server?)`,
    };
  } catch {
    return {
      open: true,
      s3si: false,
      detail:
        `port ${port} in use (non-HTTP or no /healthz; another process owns it)`,
    };
  }
}

async function hygieneItems(root: string): Promise<DoctorItem[]> {
  const items: DoctorItem[] = [];
  const worktreesDir = join(root, ".accept", "worktrees");
  const worktrees: string[] = [];
  if (await exists(worktreesDir)) {
    for await (const entry of Deno.readDir(worktreesDir)) {
      if (entry.isDirectory) worktrees.push(entry.name);
    }
  }
  worktrees.sort();
  items.push({
    id: "worktrees",
    status: worktrees.length === 0 ? "pass" : "warn",
    label: "Worktrees",
    detail: worktrees.length === 0
      ? ".accept/worktrees empty"
      : `leftover worktrees: ${
        worktrees.join(", ")
      } (clean up with deno task accept cleanup --pr <N>)`,
  });
  items.push({
    id: "artifacts",
    status: "info",
    label: "Artifacts",
    detail: (await exists(join(root, "artifacts")))
      ? "artifacts/ present (keep only intentional evidence)"
      : "artifacts/ absent",
  });
  return items;
}

export async function runDoctor(opts: {
  root?: string;
  port?: number;
} = {}): Promise<DoctorReport> {
  const root = resolve(opts.root ?? REPO_ROOT);
  const items: DoctorItem[] = [];

  const git = await gitContext(root);
  items.push(git.item);
  items.push(...await toolchainItems(root));

  const tree = await checkFeatureSkillTree(root);
  items.push({
    id: "feature-tree",
    status: tree.ok ? "pass" : "fail",
    label: "Feature map",
    detail: tree.ok
      ? `${tree.leaves.length} leaves + ${tree.journeys} indexed 1-to-1; 4-H2 contract satisfied; AGENTS.md entry present (${FEATURES_REL})`
      : `${tree.issues.length} issue(s): ${
        tree.issues.map((i) => i.code).join(", ")
      } (run deno task verify:features)`,
  });
  if (!tree.ok) {
    for (const problem of tree.issues) {
      items.push({
        id: `feature-tree-${problem.code.toLowerCase()}`,
        status: "fail",
        label: "Feature map issue",
        detail: `${problem.file}: ${problem.message}`,
      });
    }
  }

  items.push(...await buildFreshnessItems(root));
  items.push(...await goldenItems(root));

  const port = opts.port ?? 8765;
  const probe = await probeLivePort(port);
  items.push({
    id: "live-port",
    status: probe.open ? (probe.s3si ? "info" : "warn") : "pass",
    label: `Live port ${port}`,
    detail: probe.detail,
  });

  items.push(...await hygieneItems(root));

  const failures = items.filter((item) => item.status === "fail").length;
  const warnings = items.filter((item) => item.status === "warn").length;
  return {
    ok: failures === 0,
    root,
    generatedAt: new Date().toISOString(),
    items,
    failures,
    warnings,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines = [
    "s3si verification doctor",
    "========================",
    `Root: ${report.root}`,
  ];
  const labelWidth = Math.max(...report.items.map((item) => item.label.length));
  for (const item of report.items) {
    const tag = item.status === "pass" ? "OK" : item.status.toUpperCase();
    lines.push(
      `${item.label.padEnd(labelWidth)} : [${tag}] ${item.detail}`,
    );
  }
  lines.push("");
  const verdict = report.ok
    ? report.warnings > 0 ? "PASS WITH WARNINGS" : "PASS"
    : "FAIL";
  lines.push(
    `Result: ${verdict} (${report.failures} failure(s), ${report.warnings} warning(s))`,
  );
  return lines.join("\n");
}

async function main(): Promise<void> {
  let json = false;
  let strict = false;
  let port: number | undefined;
  for (let i = 0; i < Deno.args.length; i++) {
    const arg = Deno.args[i];
    if (arg === "--json") json = true;
    else if (arg === "--strict") strict = true;
    else if (arg === "--port") port = Number(Deno.args[++i]);
    else if (arg === "--help" || arg === "-h") {
      console.log(
        `Usage: deno task doctor [--json] [--strict] [--port <n>]\nChecks checkout context, toolchains, Feature Map tree drift, GUI build freshness, golden assets, live port ${8765} and leftover worktrees.`,
      );
      return;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  const report = await runDoctor({ port });
  if (json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatDoctorReport(report));
  if (!report.ok || (strict && report.warnings > 0)) Deno.exit(1);
}

if (import.meta.main) await main();
