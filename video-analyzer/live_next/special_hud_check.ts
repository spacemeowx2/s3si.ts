/**
 * Pixel-forensics + end-to-end check for the fixed-HUD special events.
 *
 *   deno run -A video-analyzer/live_next/special_hud_check.ts \
 *     --file recordings/2026-12-09.mp4 --start 60 --duration 120
 *
 * It reads the same native top tiles the live camera packs, prints the per-tile
 * glow/dark/plate statistics on demand, then runs the tracker over the clip and
 * reports every special/ready/used/death-with-special event and the per-frame
 * cost.  This is the tool used to calibrate `SpecialHudTracker`; it loads no
 * OCR or context model, so it also runs on a plain Deno install.
 */

import { join } from "node:path";
import { readCameraFrames } from "./camera.ts";
import {
  readSpecialTiles,
  type SpecialEvent,
  SpecialHudTracker,
  type SpecialTileRead,
  WipeoutLatch,
} from "./special_hud.ts";
import { ensureModels } from "./models.ts";

const HERE = import.meta.dirname ?? ".";

type Args = {
  file?: string;
  start: number;
  duration?: number;
  fps: number;
  dumpAt?: number;
  quiet: boolean;
};

function parseArgs(argv: string[]): Args {
  const args: Args = { start: 0, fps: 10, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const value = argv[i + 1];
    switch (key) {
      case "--file":
        args.file = value;
        i++;
        break;
      case "--start":
        args.start = Number(value);
        i++;
        break;
      case "--duration":
        args.duration = Number(value);
        i++;
        break;
      case "--fps":
        args.fps = Number(value);
        i++;
        break;
      case "--dump":
        args.dumpAt = Number(value);
        i++;
        break;
      case "--quiet":
        args.quiet = true;
        break;
      default:
        if (key.startsWith("-")) throw new Error(`unknown option: ${key}`);
    }
  }
  if (!args.file) {
    throw new Error(
      "usage: special_hud_check.ts --file <video> [--start s] [--duration s]",
    );
  }
  return args;
}

const args = parseArgs(Deno.args);
await ensureModels({ rootDir: join(HERE, "..") });

const tracker = new SpecialHudTracker();
const wipeouts = new WipeoutLatch();
const counts = {
  ready: 0,
  used: 0,
  deathWithSpecial: 0,
  wipeouts: 0,
  frames: 0,
  readMs: 0,
};
let dumped = false;
let lastSelf = 4;
let lastEnemy = 4;

for await (
  const frame of readCameraFrames({
    file: args.file,
    start: args.start,
    duration: args.duration,
    fps: args.fps,
    realtime: false,
    includeTeam: false,
    includeHi: true,
  })
) {
  const started = performance.now();
  const reads: SpecialTileRead[] | null = readSpecialTiles(frame.topHi);
  counts.readMs += performance.now() - started;
  counts.frames++;

  if (args.dumpAt !== undefined && !dumped && frame.t >= args.dumpAt) {
    dumped = true;
    console.log(`# tiles at t=${frame.t.toFixed(2)}`);
    console.log(
      reads?.map((r, i) =>
        `  slot ${i}: glow=${r.glow.toFixed(3)} sparkle=${
          r.sparkle.toFixed(3)
        } dark=${r.dark.toFixed(3)} plate=${r.plate.toFixed(3)}`
      ).join("\n") ?? "  (no reads)",
    );
  }

  const events: SpecialEvent[] = tracker.observe(frame.t, reads, {});
  for (const event of events) {
    if (event.type === "special_ready") counts.ready++;
    else if (event.type === "special_used") counts.used++;
    else counts.deathWithSpecial++;
    if (!args.quiet) console.log(JSON.stringify(event));
  }

  // Without the roster ONNX ledger the check derives alive from what it has:
  // the native tiles are read, but the 4v4 counts come from a crude dark-tile
  // mean, which is enough to exercise the wipeout latch on a recording.
  if (reads) {
    const alive = reads.map((read) => (read.dark >= 0.35 ? 0 : 1));
    lastSelf = alive.slice(0, 4).reduce((a, b) => a + b, 0);
    lastEnemy = alive.slice(4, 8).reduce((a, b) => a + b, 0);
  }
  for (
    const event of wipeouts.update(frame.t, {
      self: lastSelf,
      enemy: lastEnemy,
    })
  ) {
    counts.wipeouts++;
    if (!args.quiet) console.log(JSON.stringify(event));
  }
}

console.log(JSON.stringify({
  file: args.file,
  start: args.start,
  duration: args.duration ?? null,
  frames: counts.frames,
  ready: counts.ready,
  used: counts.used,
  death_with_special: counts.deathWithSpecial,
  wipeouts: counts.wipeouts,
  read_ms_per_frame: +(counts.readMs / Math.max(1, counts.frames)).toFixed(3),
  state: tracker.state(),
}));
