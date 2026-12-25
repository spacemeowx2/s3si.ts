/** User-initiated translation check. No camera, movie, game data or models. */
import {
  type LlmNameOptions,
  recognizeName,
  type TranslationFailure,
  translationFailure,
} from "./llm-name.ts";
import { pixelsToPngDataUrl } from "./png.ts";

// The expected name is deliberately absent from the prompt. A successful
// HTTP response alone does not prove the selected model can read images.
const sample = [
  ".....................",
  ".....................",
  "...####..###..#####..",
  "..#.....#...#...#....",
  "..#.....#...#...#....",
  "..#.....#####...#....",
  "..#.....#...#...#....",
  "..#.....#...#...#....",
  "...####.#...#...#....",
  ".....................",
  ".....................",
];

export async function testTranslation(
  opts: LlmNameOptions,
): Promise<"ok" | TranslationFailure> {
  const pixels = Uint8Array.from(sample.join(""), (c) => c === "#" ? 255 : 0);
  const image = pixelsToPngDataUrl(pixels, sample[0].length, sample.length, 12);
  try {
    const reading = await recognizeName(image, {
      ...opts,
      initialRequest: true,
    });
    return reading.name.toUpperCase() === "CAT" ? "ok" : "response";
  } catch (error) {
    return translationFailure(error);
  }
}

if (import.meta.main) {
  const [url, model, flag] = Deno.args;
  const apiKey = Deno.env.get("S3SI_LLM_API_KEY")?.trim() || undefined;
  Deno.env.delete("S3SI_LLM_API_KEY");
  console.log(
    await testTranslation({
      url,
      model,
      apiKey,
      localLock: Deno.env.get("S3SI_LLM_LOCK"),
      allowRemote: flag === "--allow-remote-llm",
    }),
  );
}
