/** Smoke test the live camera composite and the OCR/context models on it. */
import { readCameraFrames } from "./camera.ts";
import { ContextClassifier } from "./context.ts";
import { parseUiLangOption, SplatoonOCR } from "./ocr.ts";

const HERE = new URL(".", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1",
);
const args = new Map<string, string>();
for (let i = 0; i < Deno.args.length; i += 2) {
  args.set(Deno.args[i], Deno.args[i + 1]);
}
const file = args.get("--file")!;
const start = Number(args.get("--start") ?? 159);
const match = args.get("--match") ?? "m1129";
if (!file) {
  throw new Error("usage: camera_check.ts --file <video> --start <seconds>");
}

let roster: string[] | null = null;
try {
  const all = JSON.parse(
    await Deno.readTextFile(`${HERE}../recognition/gold/rosters.json`),
  ) as Record<string, string[]>;
  roster = all[match] ?? null;
} catch {
  roster = null;
}

const context = await ContextClassifier.create(
  `${HERE}../detect/models/context_mnv3s_512.onnx`,
  `${HERE}../detect/models/context_small_calibration.json`,
);
const ocr = await SplatoonOCR.create(`${HERE}../recognition/models`, {
  uiLang: parseUiLangOption(args.get("--ui-lang")),
});

let count = 0;
for await (
  const frame of readCameraFrames({
    file,
    start,
    duration: 0.2,
    realtime: false,
    fps: 10,
  })
) {
  const t0 = performance.now();
  const prediction = await context.predict(frame.context, 512, 288, frame.t);
  const ctxMs = performance.now() - t0;
  const t1 = performance.now();
  const timer = await ocr.timerCrop(frame.timer);
  const death = await ocr.deathCrop(frame.death);
  const respawn = await ocr.respawnCrop(frame.respawn);
  const feed = await ocr.killfeedCrop(frame.feed, roster);
  const ocrMs = performance.now() - t1;
  console.log(JSON.stringify(
    {
      t: frame.t,
      context: {
        class: prediction.class,
        confidence: prediction.confidence,
        signals: prediction.signals,
      },
      ctxMs: ctxMs.toFixed(1),
      timer,
      death,
      respawn,
      feed,
      ui_lang: ocr.uiLang,
      ocrMs: ocrMs.toFixed(1),
    },
    null,
    2,
  ));
  if (++count >= 2) break;
}
