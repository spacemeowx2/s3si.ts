/**
 * `deno task live:trace` — 10-second, model-free feed-capsule trace.
 *
 *   deno task live:trace --video "recordings/foo.mkv" --range 294..297
 *
 * It decodes only the short window, runs the visual card detector and prints
 * an aligned per-frame table:
 *
 *   (t, y1/y2/yc, x1/x2/textX1, sim, trackId, event)
 *
 * Why this exists: a duplicate or missed kill used to mean hand-writing a
 * throwaway script or re-running the whole batch. The table shows whether a
 * capsule was genuinely new (`appear`), the same card (`same`), pushed up by a
 * new row (`shift_up`), or the same physical card seen again after a gap
 * (`reappear` — the duplicate-count suspect). `vanish` marks the frames where
 * the detector lost it.
 *
 * No ONNX model, no OCR and no `onnxruntime-node` import: this is pure pixel
 * geometry over one ffmpeg crop, so a three-second window finishes quickly.
 */
import { FEED_H, FEED_W, KILLFEED } from "./feed_geometry.ts";
import { detectFeedCards } from "./feed_cards.ts";
import {
  cardSignature,
  CardTrace,
  formatTraceTable,
  parseTraceArgs,
  type TraceOptions,
  type TraceRow,
} from "./trace_format.ts";

const HELP = `live:trace — per-frame kill-feed capsule diagnostics

Usage:
  deno task live:trace --video <path> --range <start>..<end> [options]

Options:
  --video <path>       Recording to inspect (.mkv/.mp4/...)
  --range <a>..<b>     Source seconds to decode, e.g. 294..297
  --fps <n>            Sample rate (default 10, the live analyzer rate)
  --offset <dx>,<dy>   Fixed top-HUD calibration offset in 1920x1080 space
  --json               Emit the rows as JSON instead of the table
  -h, --help           Show this help

Columns: t, y1/y2/yc, x1/x2/textX1, sim, track, event.
Events: appear (new capsule), same, shift_up (pushed by a new row),
        reappear (same card after a gap — duplicate-count suspect), vanish.
`;

// ffmpeg must mirror `camera.ts`: sample at the analysis rate, normalize to
// 1920x1080 and crop the same nominal feed rectangle.
export function traceFfmpegArgs(
  opts: Pick<TraceOptions, "video" | "start" | "end" | "fps" | "offset">,
): string[] {
  const dx = Math.round(opts.offset?.dx ?? 0);
  const dy = Math.round(opts.offset?.dy ?? 0);
  const x = Math.min(1920 - FEED_W, Math.max(0, KILLFEED.x1 + dx));
  const y = Math.min(1080 - FEED_H, Math.max(0, KILLFEED.y1 + dy));
  return [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-ss",
    String(opts.start),
    "-t",
    String(opts.end - opts.start),
    "-i",
    opts.video,
    "-vf",
    `fps=${opts.fps},scale=1920:1080,crop=${FEED_W}:${FEED_H}:${x}:${y}`,
    "-f",
    "rawvideo",
    "-pix_fmt",
    "bgr24",
    "-",
  ];
}

function ffmpegCommand(): string {
  try {
    return Deno.env.get("S3SI_FFMPEG")?.trim() || "ffmpeg";
  } catch {
    return "ffmpeg";
  }
}

async function* readExactly(
  stream: ReadableStream<Uint8Array>,
  size: number,
): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  let buffer = new Uint8Array(size);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      let pos = 0;
      while (pos < value.length) {
        const take = Math.min(size - offset, value.length - pos);
        buffer.set(value.subarray(pos, pos + take), offset);
        offset += take;
        pos += take;
        if (offset === size) {
          yield buffer;
          buffer = new Uint8Array(size);
          offset = 0;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function main(): Promise<void> {
  if (Deno.args.includes("--help") || Deno.args.includes("-h")) {
    console.log(HELP);
    return;
  }
  const args = parseTraceArgs(Deno.args);
  const tracer = new CardTrace();
  const rows: TraceRow[] = [];
  const started = performance.now();

  const child = new Deno.Command(ffmpegCommand(), {
    args: traceFfmpegArgs(args),
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const decoder = new TextDecoder();
  let stderrText = "";
  const drain = (async () => {
    for await (const chunk of child.stderr) stderrText += decoder.decode(chunk);
  })();

  const frameBytes = FEED_W * FEED_H * 3;
  let index = 0;
  try {
    for await (const data of readExactly(child.stdout, frameBytes)) {
      const t = args.start + index / args.fps;
      index++;
      if (t >= args.end - 1e-6) break;
      const frame = { data, width: FEED_W, height: FEED_H };
      const cards = detectCards(frame);
      rows.push(...tracer.update(t, cards));
    }
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {
      // ffmpeg already exited after `-t`.
    }
    await child.status.catch(() => null);
    await drain.catch(() => undefined);
  }

  const elapsedMs = Math.round(performance.now() - started);
  if (index === 0) {
    const tail = stderrText.trim().split("\n").slice(-6).join("\n");
    throw new Error(
      `ffmpeg produced no feed frames${tail ? `:\n${tail}` : ""}`,
    );
  }
  if (args.json) {
    console.log(JSON.stringify(
      {
        video: args.video,
        range: { start: args.start, end: args.end },
        fps: args.fps,
        elapsedMs,
        rows,
      },
      null,
      2,
    ));
  } else {
    console.log(formatTraceTable(rows));
    const count = (event: string) =>
      rows.filter((row) => row.event === event).length;
    console.error(
      `# ${args.video} ${args.start}s..${args.end}s @ ${args.fps}fps — ` +
        `${rows.length} rows, appear=${count("appear")} ` +
        `reappear=${count("reappear")} shift_up=${count("shift_up")} ` +
        `vanish=${count("vanish")} in ${elapsedMs}ms`,
    );
  }
}

function detectCards(
  frame: { data: Uint8Array; width: number; height: number },
) {
  return detectFeedCards(frame).map((card) => ({
    y1: card.y1,
    y2: card.y2,
    yc: card.yc,
    x1: card.x1,
    x2: card.x2,
    textX1: card.textX1,
    signature: cardSignature(frame, card),
  }));
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(
      `live:trace: ${error instanceof Error ? error.message : String(error)}`,
    );
    Deno.exit(1);
  }
}
