/** One-frame Deno OCR check against the Python reference. */
import { parseUiLangOption, SplatoonOCR } from "./ocr.ts";

const HERE = new URL(".", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1",
);
const args = new Map<string, string>();
for (let i = 0; i < Deno.args.length; i += 2) {
  args.set(Deno.args[i], Deno.args[i + 1]);
}
const video = args.get("--video");
const t = args.get("--t") ?? "159";
const match = args.get("--match") ?? "m1129";
if (!video) throw new Error("usage: ocr_check.ts --video <file> --t <seconds>");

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
if (frame.length !== 1920 * 1080 * 3) {
  throw new Error(`frame bytes ${frame.length}`);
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

const ocr = await SplatoonOCR.create(`${HERE}../recognition/models`, {
  uiLang: parseUiLangOption(args.get("--ui-lang")),
});
const started = performance.now();
const timer = await ocr.timer(frame, 1920, 1080);
const death = await ocr.death(frame, 1920, 1080);
const respawn = await ocr.respawn(frame, 1920, 1080);
const feed = await ocr.killfeed(frame, 1920, 1080, roster);
console.log(
  JSON.stringify(
    {
      t,
      timer,
      death,
      respawn,
      feed,
      ui_lang: ocr.uiLang,
      ms: performance.now() - started,
    },
    null,
    2,
  ),
);
