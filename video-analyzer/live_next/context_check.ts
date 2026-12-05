/** Compare the Deno context classifier with the Python reference on one frame. */
import { ContextClassifier } from "./context.ts";

const HERE = new URL(".", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1",
);
const args = new Map<string, string>();
for (let i = 0; i < Deno.args.length; i += 2) {
  args.set(Deno.args[i], Deno.args[i + 1]);
}
const video = args.get("--video");
const t = args.get("--t") ?? "157";
if (!video) {
  throw new Error("usage: context_check.ts --video <file> --t <seconds>");
}

const command = new Deno.Command("ffmpeg", {
  args: [
    "-hide_banner",
    "-loglevel",
    "error",
    "-ss",
    t,
    "-i",
    video,
    "-frames:v",
    "1",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "bgr24",
    "-",
  ],
  stdout: "piped",
  stderr: "piped",
});
const result = await command.output();
if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
const frame = result.stdout;
console.log("frame bytes", frame.length);
const classifier = await ContextClassifier.create(
  `${HERE}../detect/models/context_mnv3s_512.onnx`,
  `${HERE}../detect/models/context_small_calibration.json`,
);
const prediction = await classifier.predict(frame, 1920, 1080, Number(t));
console.log(JSON.stringify(prediction, null, 2));
