/**
 * Quick local regression probe. Requires the installed analyzer models,
 * ffmpeg and the 2026-12-01 08-07-44 golden recording. No uploads or LLM.
 *
 * deno run -A --config video-analyzer/deno.json verify/live-entry.ts <media-dir>
 *
 * A result screen must stay idle. The same battle must open once whether
 * capture began on the result screen or during gameplay. Exercise the real
 * context, OCR and session logic before the observation recorder.
 */
import { join } from "node:path";
import { ffmpegCommand } from "../video-analyzer/live_next/camera.ts";
import {
  DEFAULT_VIDEO_ANALYZER_ROOT as root,
  MODEL_MANIFEST,
} from "../video-analyzer/live_next/models.ts";
import { LivePipeline } from "../video-analyzer/live_next/pipeline.ts";

const fps = 10;
export const resultFrames = 8;
const battleFrames = 22;
export const sourceName = "2026-12-01 08-07-44.mkv";

// Use only the model files pinned by this checkout. Never repair a cache or
// download a different model while investigating a regression.
export async function checkModels() {
  for (const { relPath, sha256 } of MODEL_MANIFEST) {
    const bytes = await Deno.readFile(join(root, relPath));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    if (hash.toHex() !== sha256) {
      throw new Error(`Unexpected model: ${relPath}`);
    }
  }
}

export async function sample(source: string, file: string, inset: boolean) {
  const scale = inset
    ? "scale=1728:972,pad=1920:1080:96:54:black"
    : "scale=1920:1080";
  const graph = [
    `[0:v]fps=${fps},trim=end_frame=${resultFrames},setpts=PTS-STARTPTS[idle]`,
    `[1:v]fps=${fps},trim=end_frame=${battleFrames},setpts=PTS-STARTPTS[play]`,
    `[idle][play]concat=n=2:v=1:a=0,${scale}[out]`,
  ].join(";");
  // Both starts decode the same lossless, independently seekable frames.
  const result = await new Deno.Command(ffmpegCommand(), {
    args: [
      "-nostdin",
      "-v",
      "error",
      "-ss",
      "320",
      "-t",
      "1",
      "-i",
      source,
      "-ss",
      "80",
      "-t",
      "2.5",
      "-i",
      source,
      "-filter_complex",
      graph,
      "-map",
      "[out]",
      "-c:v",
      "ffv1",
      "-g",
      "1",
      file,
    ],
  }).output();
  if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
}

async function observe(file: string, includeResult: boolean) {
  const models = join(root, "models_b4");
  const leading = includeResult ? resultFrames : 0;
  const pipeline = await LivePipeline.create({
    file,
    start: leading ? 0 : resultFrames / fps,
    fps,
    realtime: true,
    models,
    teamModels: models,
    autoLayout: true,
    uiLang: "auto",
    recognitionModels: join(root, "recognition", "models"),
    contextModel: join(root, "detect", "models", "context_mnv3s_512.onnx"),
    contextCalibration: join(
      root,
      "detect",
      "models",
      "context_small_calibration.json",
    ),
  });
  let frames = 0, result = 0, hud = 0, timer = 0, active = 0, starts = 0;
  let insetReads = 0, suppressed = false;
  let premature = false, activeAtEnd = false;
  try {
    for await (const { state, events } of pipeline.run()) {
      starts += events.filter((e) => e.type === "session_start").length;
      // Finalization can emit session_end for the last frame a second time.
      if (state.frames === frames) continue;
      frames = state.frames;
      if (frames <= leading) {
        if (state.context === "result_screen" || state.context === "menu") {
          result++;
        }
        if (state.active || starts) premature = true;
        if (state.entry_suppressed) suppressed = true;
        continue;
      }
      if (state.signals?.hud) hud++;
      if (state.timer_valid) {
        timer++;
        if (state.timer_source === "inset") insetReads++;
      }
      if (state.active) active++;
      activeAtEnd = state.active;
    }
  } finally {
    pipeline.dispose();
  }
  // Allow one normal 2 Hz OCR interval for entry. A single late timer hit
  // or an activation on only the last frame is not a usable overlay.
  const steady = battleFrames - Math.ceil(fps / 2);
  const pass = frames === leading + battleFrames && result === leading &&
    suppressed === includeResult && !premature && starts === 1 &&
    activeAtEnd && hud >= steady && timer >= steady && active >= steady;
  return {
    pass,
    result,
    premature,
    frames: frames - leading,
    hud,
    timer,
    insetReads,
    suppressed,
    starts,
    active,
  };
}

// A desktop restart creates a fresh process. Do the same for each case:
// no session, worker or native ONNX thread pool can leak across starts.
// Failed cases (including a process crash) are reported, never retried.
if (import.meta.main && Deno.args[0] === "--observe") {
  await checkModels();
  const inset = Deno.args[2] === "inset";
  const includeResult = Deno.args[3] === "result";
  const observation = await observe(Deno.args[1], includeResult);
  const pass = observation.pass && (observation.insetReads > 0) === inset;
  console.log(JSON.stringify({ inset, includeResult, ...observation, pass }));
  Deno.exit(pass ? 0 : 1);
} else if (import.meta.main) {
  const media = Deno.args[0] ?? Deno.env.get("S3SI_GOLDEN_MEDIA_ROOT");
  if (!media) throw new Error("Pass the local golden media directory");
  const source = join(media, sourceName);
  const dir = await Deno.makeTempDir({ prefix: "s3si-live-entry-" });
  let passed = true;
  try {
    for (const inset of [false, true]) {
      const file = join(dir, inset ? "inset.mkv" : "full.mkv");
      await sample(source, file, inset);
      for (const includeResult of [false, true]) {
        const run = new Deno.Command(Deno.execPath(), {
          args: [
            "run",
            "-A",
            "--config",
            join(root, "deno.json"),
            import.meta.filename!,
            "--observe",
            file,
            inset ? "inset" : "full",
            includeResult ? "result" : "direct",
          ],
          stdin: "null",
          stdout: "inherit",
          stderr: "inherit",
        }).spawn();
        const status = await run.status;
        if (!status.success) {
          console.error(JSON.stringify({ inset, includeResult, status }));
          passed = false;
        }
      }
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
  Deno.exit(passed ? 0 : 1);
}
