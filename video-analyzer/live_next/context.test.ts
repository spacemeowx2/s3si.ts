import { assertEquals } from "../../dev_deps.ts";
import { resizeToRgbChw } from "./context.ts";

const W = 512;
const H = 288;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

Deno.test("resizeToRgbChw reuses the buffer and writes normalized RGB planes", () => {
  const src = new Uint8Array(W * H * 3);
  for (let i = 0; i < src.length; i++) src[i] = (i * 37 + 11) & 0xff;
  const out = new Float32Array(3 * H * W);
  out.fill(Number.NaN);

  const returned = resizeToRgbChw(src, W, H, out);
  assertEquals(returned, out);
  const plane = W * H;
  for (let p = 0; p < plane; p++) {
    const i = p * 3;
    assertEquals(
      out[p],
      Math.fround((src[i + 2] / 255 - MEAN[0]) / STD[0]),
    );
    assertEquals(
      out[plane + p],
      Math.fround((src[i + 1] / 255 - MEAN[1]) / STD[1]),
    );
    assertEquals(
      out[plane * 2 + p],
      Math.fround((src[i] / 255 - MEAN[2]) / STD[2]),
    );
  }

  // A second frame overwrites every element in the same buffer instead of
  // leaking cached values from the previous frame.
  src.fill(255);
  assertEquals(resizeToRgbChw(src, W, H, out), out);
  assertEquals(out[0], Math.fround((1 - MEAN[0]) / STD[0]));
  assertEquals(out[plane], Math.fround((1 - MEAN[1]) / STD[1]));
  assertEquals(out[plane * 2], Math.fround((1 - MEAN[2]) / STD[2]));
  assertEquals(out.every((value) => Number.isFinite(value)), true);
});
