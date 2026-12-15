// Copies the live overlay server into the GUI's resources.
//
//   resources/live/video-analyzer/...   runtime scripts + small JSON assets
//   resources/live/models.json          ONNX manifest (sizes + SHA-256)
//   resources/live/manifest.json        version and SHA-256 of every copied file
//
// The ONNX models themselves are NOT copied. The live server downloads them on
// demand into the user data directory, so a GUI install that never opens the
// live page carries no model weight.
//
// Run from gui/: `deno run -A ./scripts/build-live.ts`

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MODEL_MANIFEST } from "../../video-analyzer/live_next/models.ts";

const guiDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const repoDir = resolve(guiDir, "..");
const videoAnalyzer = join(repoDir, "video-analyzer");
const outDir = join(guiDir, "resources", "live");

function toPosix(path: string): string {
  return path.replaceAll("\\", "/");
}

async function run(cmd: string, args: string[], cwd: string): Promise<string> {
  const out = await new Deno.Command(cmd, {
    args,
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) {
    throw new Error(
      `${cmd} ${args.join(" ")} failed:\n${
        new TextDecoder().decode(out.stderr)
      }`,
    );
  }
  return new TextDecoder().decode(out.stdout).trim();
}

async function version(): Promise<string> {
  const explicit = Deno.env.get("S3SI_LIVE_VERSION")?.trim();
  if (explicit) return explicit;
  try {
    return (await run(
      "git",
      ["describe", "--tags", "--always", "--dirty"],
      repoDir,
    ))
      .replace(/^(shell-v|s3si-bundle-|live-bundle-)/, "")
      // `git describe` resolves the nearest tag, which can now be a model
      // release (`video-models-v2`); only strip a `v` that starts a version.
      .replace(/^v(?=\d)/, "");
  } catch {
    return `0.0.0-dev.${Date.now()}`;
  }
}

async function sha256(path: string): Promise<string> {
  const data = await Deno.readFile(path);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function collect(dir: string, prefix: string): Promise<string[]> {
  const files: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    const full = join(dir, entry.name);
    const rel = toPosix(join(prefix, entry.name));
    if (entry.isDirectory) {
      files.push(...await collect(full, rel));
    } else if (entry.isFile) {
      files.push(rel);
    }
  }
  return files;
}

async function copyFile(rel: string): Promise<void> {
  const parts = rel.split("/");
  const underAnalyzer = parts[0] === "video-analyzer" ? parts.slice(1) : parts;
  const src = join(videoAnalyzer, ...underAnalyzer);
  const dst = join(outDir, ...parts);
  await Deno.mkdir(dirname(dst), { recursive: true });
  await Deno.copyFile(src, dst);
}

async function main(): Promise<void> {
  await Deno.remove(outDir, { recursive: true }).catch(() => undefined);
  await Deno.mkdir(outDir, { recursive: true });

  const files: string[] = [];

  // Runtime sources plus the overlay page. Tests, checks, the evaluator, the
  // file runner and the offline kernel workbench (replay/graph/fuzz) are
  // development entry points and are not shipped.
  const skip =
    /(\.test\.ts|_check\.ts|^eval_lomo\.ts$|^run_file\.ts$|^kernel_replay\.ts$|^replay\.ts$|^(?:kernel|graph|fuzz|replay|kernel_replay)\.ts$|\.md$|\.onnx\.data$|\.onnx$|^deno\.lock$)/;
  for (
    const name of await collect(join(videoAnalyzer, "live_next"), "live_next")
  ) {
    const base = name.split("/").at(-1) ?? name;
    // Only runtime text belongs in the bundle: never stray logs, .onnx
    // files, node_modules or a lockfile picked up from a local checkout.
    if (!/\.(ts|html)$/.test(base) || skip.test(base)) continue;
    files.push(`video-analyzer/${name}`);
  }
  files.push("video-analyzer/deno.json");

  // Small runtime JSON assets referenced by absolute paths from server.ts.
  files.push(
    "video-analyzer/recognition/gold/rosters.json",
    "video-analyzer/temporal/models/hmm.json",
    "video-analyzer/detect/models/context_small_calibration.json",
    "video-analyzer/models_b4/realtime.json",
  );

  files.sort();
  for (const rel of files) await copyFile(rel);

  await Deno.writeTextFile(
    join(outDir, "models.json"),
    JSON.stringify(MODEL_MANIFEST, null, 2) + "\n",
  );
  files.push("models.json");

  const manifestFiles: Record<string, string> = {};
  for (const rel of files) {
    manifestFiles[rel] = await sha256(join(outDir, ...rel.split("/")));
  }
  const manifest = {
    version: await version(),
    createdAt: new Date().toISOString(),
    files: manifestFiles,
  };
  await Deno.writeTextFile(
    join(outDir, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );

  const modelBytes = MODEL_MANIFEST.reduce((sum, item) => sum + item.bytes, 0);
  console.log(
    `wrote live ${manifest.version}: ${files.length} script files, ` +
      `${(modelBytes / (1024 * 1024)).toFixed(1)} MB of models stay on demand`,
  );
}

await main();
