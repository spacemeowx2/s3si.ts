/**
 * Run the live OCR/context/temporal pipeline over a recording.
 *
 *   deno run --allow-read --allow-run --allow-ffi --allow-env video-analyzer/live_next/run_file.ts \
 *     --file "recordings/2026-11-29 07-04-37.mkv" --match m1129
 *
 * Add `--record-observations artifacts/match.jsonl.gz` to write the versioned
 * `FrameObservation` stream that `deno task replay:kernel` replays offline.
 *
 * This is the file-mode twin of the live path: the same camera composite, the
 * same context model, the same OCR readers and the same temporal decoder.
 */

import { join } from "node:path";
import type { LayoutOffset } from "./layout.ts";
import { ensureModels } from "./models.ts";
import { parseUiLangOption } from "./ocr.ts";
import { LivePipeline } from "./pipeline.ts";

const HERE = new URL(".", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1",
);
// Boolean flags must not consume the next token; a positional parser would
// break the moment `--team` appears before `--out <path>`.
const BOOLEAN_FLAGS = new Set([
  "--team",
  "--trace",
  "--auto-layout",
  "--no-assist",
]);
const flags = new Map<string, string | true>();
for (let i = 0; i < Deno.args.length; i++) {
  const key = Deno.args[i];
  if (!key.startsWith("--")) throw new Error(`unexpected argument: ${key}`);
  if (BOOLEAN_FLAGS.has(key)) {
    flags.set(key, true);
    continue;
  }
  const value = Deno.args[i + 1];
  if (value === undefined) throw new Error(`missing value for ${key}`);
  flags.set(key, value);
  i++;
}
const value = (key: string): string | undefined => {
  const item = flags.get(key);
  return typeof item === "string" ? item : undefined;
};
const parseOffset = (raw: string): LayoutOffset => {
  const parts = raw.split(",").map((part) => Number(part.trim()));
  if (parts.length !== 2 || !parts.every((part) => Number.isFinite(part))) {
    throw new Error(`--offset expects <dx>,<dy>, got ${raw}`);
  }
  return { dx: Math.round(parts[0]), dy: Math.round(parts[1]) };
};
const file = value("--file");
if (!file) throw new Error("usage: run_file.ts --file <video> [--match m1129]");
// Offline file mode is a serial frame pipeline, so a hardware-derived ORT
// intra-op pool (2-4 threads, capped at 4) cuts ONNX wall time without the
// live path's 10 Hz/jitter constraints.  S3SI_ORT_THREADS still wins when set;
// without --allow-env we simply keep the model defaults.
try {
  if (!Deno.env.get("S3SI_ORT_THREADS")) {
    const cores = navigator.hardwareConcurrency || 4;
    const threads = Math.min(4, Math.max(1, Math.floor(cores / 2)));
    if (threads > 1) Deno.env.set("S3SI_ORT_THREADS", String(threads));
  }
} catch {
  // No env permission: keep the conservative model defaults.
}
const match = value("--match");
const uiLang = parseUiLangOption(value("--ui-lang"));
const out = value("--out");
const obsOut = value("--obs-out");
const recordObservations = value("--record-observations");
const rawOffset = value("--offset");
const assistModel = value("--assist-model");
const observations: string[] = [];

let roster: string[] | null = null;
if (match) {
  try {
    const all = JSON.parse(
      await Deno.readTextFile(`${HERE}../recognition/gold/rosters.json`),
    ) as Record<string, string[]>;
    roster = all[match] ?? null;
  } catch {
    roster = null;
  }
}

await ensureModels();
const pipeline = await LivePipeline.create({
  file,
  start: value("--start") ? Number(value("--start")) : undefined,
  duration: value("--duration") ? Number(value("--duration")) : undefined,
  realtime: false,
  fps: value("--fps") ? Number(value("--fps")) : 10,
  models: join(HERE, "..", "models_b4"),
  recognitionModels: join(HERE, "..", "recognition", "models"),
  contextModel: join(
    HERE,
    "..",
    "detect",
    "models",
    "context_mnv3s_512.onnx",
  ),
  contextCalibration: join(
    HERE,
    "..",
    "detect",
    "models",
    "context_small_calibration.json",
  ),
  hmm: join(HERE, "..", "temporal", "models", "hmm.json"),
  roster,
  uiLang,
  assist: !flags.has("--no-assist"),
  assistModel,
  teamModels: flags.has("--team") ? join(HERE, "..", "models_b4") : undefined,
  layoutOffset: rawOffset ? parseOffset(rawOffset) : undefined,
  autoLayout: flags.has("--auto-layout"),
  recordObservations,
  log: (line) => console.error(line),
  trace: flags.has("--trace"),
  onObservation: obsOut
    ? (observation) => observations.push(JSON.stringify(observation))
    : undefined,
});

const lines: string[] = [];
let deaths = 0;
const runStarted = performance.now();
let kills = 0;
let assists = 0;
for await (const { state, events } of pipeline.run()) {
  for (const event of events) {
    lines.push(JSON.stringify({ event: event.type, ...event }));
    if (event.type === "death") deaths++;
    else if (event.type === "kill") kills++;
    else if (event.type === "assist") assists++;
    console.log(JSON.stringify(event));
  }
  if (state.active && state.t % 30 < 0.11) {
    console.log(JSON.stringify({
      type: "tick",
      t: Number(state.t.toFixed(1)),
      battle_id: state.battle_id,
      kills: state.kills,
      deaths: state.deaths,
      assists: state.assists,
      team_kills: state.team_kills,
      team_deaths: state.team_deaths,
      alive_self: state.alive_self,
      alive_enemy: state.alive_enemy,
      slots: state.slots,
    }));
  }
}

const wallMs = performance.now() - runStarted;
if (out) {
  await Deno.writeTextFile(out, lines.join("\n") + (lines.length ? "\n" : ""));
}
if (obsOut) {
  await Deno.writeTextFile(
    obsOut,
    observations.join("\n") + (observations.length ? "\n" : ""),
  );
}
const sessions = pipeline.fusion.sessions.length;
const fusionDeaths = pipeline.fusion.deaths.length;
console.log(JSON.stringify({
  sessions,
  deaths,
  fusion_deaths: fusionDeaths,
  kills,
  assists,
  feed_rows: pipeline.fusion.kills.length,
  ui_lang: pipeline.uiLang,
  ms_per_frame: pipeline.state.frames > 0
    ? wallMs / pipeline.state.frames
    : null,
  analysis_wall_ms: wallMs,
  state: pipeline.state,
}));
// onnxruntime-node keeps its native worker threads alive; end the file-mode
// process explicitly instead of waiting for an event loop that never drains.
Deno.exit(0);
