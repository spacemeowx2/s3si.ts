/**
 * Ranked objective reader check on a real recording.
 *
 * Prints one line per sampled frame with the raw read, the debounced state and
 * the reader cost, then a compact summary.  Run it against a recording that
 * contains the ranked objective HUD:
 *
 *   deno run -A live_next/objective_check.ts \
 *     --file /path/to/ranked.mp4 --start 30 --duration 120 --fps 10
 */
import { readCameraFrames } from "./camera.ts";
import { CtcRecognizer } from "./ocr.ts";
import { ObjectiveScoreTracker, readObjectiveCrop } from "./objective_score.ts";

const HERE = new URL(".", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1",
);
const args = new Map<string, string>();
for (let i = 0; i < Deno.args.length; i += 2) {
  args.set(Deno.args[i], Deno.args[i + 1]);
}
const file = args.get("--file");
if (!file) {
  throw new Error(
    "usage: objective_check.ts --file <video> [--start 0] [--duration 120] " +
      "[--fps 10]",
  );
}
const fps = Number(args.get("--fps") ?? 10);
const duration = args.get("--duration")
  ? Number(args.get("--duration"))
  : undefined;

const rec = await CtcRecognizer.create(
  `${HERE}../recognition/models/ch_PP-OCRv5_rec_mobile_infer.onnx`,
  `${HERE}../recognition/models/ppocrv5_dict.txt`,
);
const recognize = (crop: Parameters<typeof rec.recognize>[0]) =>
  rec.recognize(crop, { pad: 2 });
const reader = new ObjectiveScoreTracker();

let frames = 0;
let readable = 0;
let published = 0;
let msTotal = 0;
let msMax = 0;
let lastState = "";
for await (
  const frame of readCameraFrames({
    file,
    start: args.get("--start") ? Number(args.get("--start")) : undefined,
    duration,
    fps,
    realtime: false,
    includeTeam: false,
  })
) {
  frames++;
  const started = performance.now();
  const raw = await readObjectiveCrop(frame.objective, recognize);
  const state = reader.update(frame.t, raw, 1);
  const ms = performance.now() - started;
  msTotal += ms;
  if (ms > msMax) msMax = ms;
  if (raw) readable++;
  const line = state
    ? `${state.myRemaining}:${state.enemyRemaining} lead=${
      state.myLead >= 0 ? "+" : ""
    }${state.myLead}${state.mode ? ` ${state.mode}` : ""}`
    : "-";
  if (state) published++;
  if (line !== lastState || args.has("--all")) {
    console.log(
      `t=${frame.t.toFixed(1).padStart(7)} raw=${
        raw
          ? `${raw.myRemaining}:${raw.enemyRemaining}` +
            (raw.myPenalty ? ` +${raw.myPenalty}` : "") +
            (raw.enemyPenalty ? ` +${raw.enemyPenalty}` : "") +
            ` conf=${raw.confidence.toFixed(2)}`
          : "-"
      } -> ${line} (${ms.toFixed(1)}ms)`,
    );
    lastState = line;
  }
}
console.log(
  JSON.stringify({
    frames,
    readable,
    published,
    avg_ms: frames ? Number((msTotal / frames).toFixed(2)) : 0,
    max_ms: Number(msMax.toFixed(2)),
  }),
);
