/**
 * Pull feedback samples and turn them into a replay queue.
 *
 * Sources:
 *   --dir <folder>          local JSON export of the receiver's objects
 *   --r2-bucket <bucket>    R2 bucket, with --keys <file> listing object keys
 *
 * The script never uploads anything. It writes `repro-manifest.json` plus a
 * short Markdown index, and with `--download` calls yt-dlp for the selected
 * section of every report that carries a VOD link.
 *
 * Examples:
 *   deno run -A scripts/pull_feedback_vods.ts --dir ./feedback-export
 *   deno run -A scripts/pull_feedback_vods.ts \
 *     --r2-bucket s3si-share --keys ./feedback-keys.txt \
 *     --download --limit 5 --out ./repro/2026-12-10
 */

import {
  buildReproManifest,
  buildYtDlpArgs,
  type FeedbackSample,
  type ReproItem,
} from "../src/ground_truth/vod.ts";

type Options = {
  dir: string;
  r2Bucket: string;
  keys: string;
  out: string;
  limit: number;
  download: boolean;
  whole: boolean;
  format: string;
  help: boolean;
};

function usage(): string {
  return `Usage: deno run -A scripts/pull_feedback_vods.ts [options]

  --dir <folder>        Read feedback JSON files from a local export
  --r2-bucket <name>    Read object keys from R2 via wrangler
  --keys <file>         Newline-separated R2 object keys (with --r2-bucket)
  --out <folder>        Output folder (default: ./feedback-repro)
  --limit <n>           Keep at most n reports
  --download            Run yt-dlp for each report with a VOD link
  --whole               Download the whole VOD instead of the match section
  --format <selector>   Pass -f <selector> to yt-dlp
  -h, --help            Show this help

R2 export without the list command:
  npx wrangler r2 object list s3si-share --prefix feedback-vod/ > keys.json
  # or paste the object keys into a text file, one per line.`;
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    dir: "",
    r2Bucket: "",
    keys: "",
    out: "./feedback-repro",
    limit: 0,
    download: false,
    whole: false,
    format: "",
    help: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const next = () => {
      const value = args[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    switch (arg) {
      case "--dir":
        options.dir = next();
        break;
      case "--r2-bucket":
        options.r2Bucket = next();
        break;
      case "--keys":
        options.keys = next();
        break;
      case "--out":
        options.out = next();
        break;
      case "--limit":
        options.limit = Number(next());
        if (!Number.isFinite(options.limit) || options.limit < 1) {
          throw new Error("--limit must be a positive number");
        }
        break;
      case "--download":
        options.download = true;
        break;
      case "--whole":
        options.whole = true;
        break;
      case "--format":
        options.format = next();
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

async function collectLocal(dir: string): Promise<FeedbackSample[]> {
  const samples: FeedbackSample[] = [];
  const walk = async (path: string) => {
    for await (const entry of Deno.readDir(path)) {
      const full = `${path.replace(/[\\/]+$/, "")}/${entry.name}`;
      if (entry.isDirectory) {
        await walk(full);
        continue;
      }
      if (!entry.isFile || !entry.name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(
          await Deno.readTextFile(full),
        ) as FeedbackSample;
        if (parsed && typeof parsed.sample_id === "string") {
          samples.push(parsed);
        }
      } catch {
        console.warn(`skip unreadable JSON: ${full}`);
      }
    }
  };
  await walk(dir);
  return samples;
}

async function run(
  cmd: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const output = await new Deno.Command(cmd, {
      args,
      stdout: "piped",
      stderr: "piped",
    }).output();
    const decoder = new TextDecoder();
    return {
      ok: output.success,
      stdout: decoder.decode(output.stdout),
      stderr: decoder.decode(output.stderr),
    };
  } catch (error) {
    return { ok: false, stdout: "", stderr: String(error) };
  }
}

async function collectR2(
  bucket: string,
  keysFile: string,
): Promise<FeedbackSample[]> {
  if (!keysFile) {
    throw new Error(
      "--r2-bucket requires --keys <file> with one object key per line",
    );
  }
  const lines = (await Deno.readTextFile(keysFile))
    .split("\n")
    .map((line) => line.trim().replace(/^"|",?$/g, ""))
    .filter((line) => line.endsWith(".json"));
  if (lines.length === 0) throw new Error(`no .json keys in ${keysFile}`);

  const tmp = await Deno.makeTempDir({ prefix: "s3si-feedback-" });
  const samples: FeedbackSample[] = [];
  try {
    for (const key of lines) {
      const file = `${tmp}/${key.replace(/[\\/]/g, "_")}`;
      console.log(`fetch ${bucket}/${key}`);
      const result = await run("npx", [
        "wrangler",
        "r2",
        "object",
        "get",
        `${bucket}/${key}`,
        "--file",
        file,
      ]);
      if (!result.ok) {
        console.warn(
          `skip ${key}: ${result.stderr.trim() || result.stdout.trim()}`,
        );
        continue;
      }
      try {
        const parsed = JSON.parse(
          await Deno.readTextFile(file),
        ) as FeedbackSample;
        if (parsed && typeof parsed.sample_id === "string") {
          samples.push(parsed);
        }
      } catch {
        console.warn(`skip unparsable object: ${key}`);
      }
    }
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
  return samples;
}

function markdown(
  manifest: ReturnType<typeof buildReproManifest>,
  source: string,
): string {
  const lines = [
    "# Feedback replay queue",
    "",
    `Source: \`${source}\``,
    `Generated: ${manifest.generated_at}`,
    `Reports: ${manifest.total}`,
    "",
    "| Sample | Created | VOD | Section | Errors | Reasons |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const item of manifest.items) {
    const section = item.vod_url ? `${item.start_sec}s–${item.end_sec}s` : "—";
    const errors = item.errors.length ? item.errors.join(", ") : "—";
    const reasons = item.reasons.length ? item.reasons.join(", ") : "—";
    lines.push(
      `| \`${item.sample_id}\` | ${item.created_at ?? "—"} | ${
        item.vod_url || "—"
      } | ${section} | ${errors} | ${reasons} |`,
    );
  }
  lines.push(
    "",
    "Run `scripts/pull_feedback_vods.ts --download` to fetch the sections, then feed the files to `video-analyzer/live_next` for a replay.",
    "",
  );
  return lines.join("\n");
}

async function download(
  item: ReproItem,
  out: string,
  opts: Options,
): Promise<boolean> {
  if (!item.vod_url) {
    console.warn(`skip ${item.sample_id}: no VOD link`);
    return false;
  }
  const dir = `${out.replace(/[\\/]+$/, "")}/vods`;
  await Deno.mkdir(dir, { recursive: true });
  const args = buildYtDlpArgs(item, dir, {
    whole: opts.whole,
    format: opts.format,
  });
  console.log(`yt-dlp ${args.join(" ")}`);
  const result = await run("yt-dlp", args);
  if (!result.ok) {
    console.error(result.stderr.trim() || result.stdout.trim());
  }
  return result.ok;
}

async function main() {
  const options = parseArgs(Deno.args);
  if (options.help) {
    console.log(usage());
    return;
  }
  if (!options.dir && !options.r2Bucket) {
    console.error(usage());
    Deno.exit(2);
  }

  const source = options.dir ? `dir:${options.dir}` : `r2:${options.r2Bucket}`;
  const samples = options.dir
    ? await collectLocal(options.dir)
    : await collectR2(options.r2Bucket, options.keys);
  console.log(`loaded ${samples.length} feedback reports`);

  const manifest = buildReproManifest(samples, {
    source,
    limit: options.limit || undefined,
  });
  await Deno.mkdir(options.out, { recursive: true });
  const jsonPath = `${options.out.replace(/[\\/]+$/, "")}/repro-manifest.json`;
  await Deno.writeTextFile(jsonPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const mdPath = `${options.out.replace(/[\\/]+$/, "")}/README.md`;
  await Deno.writeTextFile(mdPath, markdown(manifest, source));
  console.log(`wrote ${manifest.total} repro items to ${jsonPath}`);
  console.log(`index: ${mdPath}`);

  const withVod = manifest.items.filter((item) => item.vod_url);
  console.log(`${withVod.length} reports have a VOD link`);
  if (!options.download) {
    for (const item of manifest.items.slice(0, 10)) {
      console.log(
        `- ${item.sample_id} ${item.vod_url || "(no VOD)"} ${
          item.vod_url ? `[${item.start_sec}s-${item.end_sec}s]` : ""
        } ${item.errors.join(" ") || item.reasons.join(" ")}`,
      );
    }
    console.log("pass --download to fetch the sections with yt-dlp");
    return;
  }

  let ok = 0;
  for (const item of withVod) {
    if (await download(item, options.out, options)) ok++;
  }
  console.log(`downloaded ${ok}/${withVod.length} sections`);
}

if (import.meta.main) {
  await main();
}
