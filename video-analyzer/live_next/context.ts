/**
 * Deno screen-context classifier (menu / map / finish / result / HUD).
 *
 * MobileNetV3-Large, 512x288 RGB, six logits.  The preprocessing and threshold
 * contract match detect/s3hud/context.py; this module does not call Python.
 */

import * as ort from "onnxruntime-node";
import { ortOptions } from "./ort_options.ts";
import type { LayoutOffset } from "./layout.ts";
import { ortThreads } from "./ocr.ts";

export const CLASSES = [
  "hud",
  "map_open",
  "finish_banner",
  "result_screen",
  "menu",
  "other",
] as const;
export type ContextClass = (typeof CLASSES)[number] | "unknown";
export const SIGNAL_NAMES = [
  "map_open",
  "finish_banner",
  "result_screen",
  "menu",
  "hud",
] as const;
export type Signals = Record<(typeof SIGNAL_NAMES)[number], boolean | null>;

const W = 512;
const H = 288;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

/** Exported for deterministic preprocessing tests. */
export function resizeToRgbChw(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  out: Float32Array,
): Float32Array {
  const plane = H * W;
  // The camera composite is already 512x288.  At that size the bilinear
  // sampling below is an identity map (fx = fy = 0), so convert and normalize
  // directly instead of running the four-tap interpolation.  Write the three
  // channel planes with unrolled loads/stores into the reused float buffer to
  // avoid ~440k per-frame element operations and a 1.8 MB allocation.
  if (srcW === W && srcH === H) {
    for (let p = 0, i = 0; p < plane; p++, i += 3) {
      // ffmpeg input is BGR; the network expects RGB.
      out[p] = (src[i + 2] / 255 - MEAN[0]) / STD[0];
      out[plane + p] = (src[i + 1] / 255 - MEAN[1]) / STD[1];
      out[plane * 2 + p] = (src[i] / 255 - MEAN[2]) / STD[2];
    }
    return out;
  }
  for (let y = 0; y < H; y++) {
    const sy = (y + 0.5) * srcH / H - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sy - y0));
    for (let x = 0; x < W; x++) {
      const sx = (x + 0.5) * srcW / W - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const i00 = (y0 * srcW + x0) * 3;
      const i10 = (y0 * srcW + x1) * 3;
      const i01 = (y1 * srcW + x0) * 3;
      const i11 = (y1 * srcW + x1) * 3;
      const p = y * W + x;
      for (let c = 0; c < 3; c++) {
        // ffmpeg input is BGR; the network expects RGB.
        const cSrc = 2 - c;
        const top = src[i00 + cSrc] * (1 - fx) + src[i10 + cSrc] * fx;
        const bottom = src[i01 + cSrc] * (1 - fx) + src[i11 + cSrc] * fx;
        const value = top * (1 - fy) + bottom * fy;
        out[c * plane + p] = (value / 255 - MEAN[c]) / STD[c];
      }
    }
  }
  return out;
}

function softmax(logits: Float32Array): number[] {
  let max = -Infinity;
  for (const value of logits) if (value > max) max = value;
  const exp = Array.from(logits, (value) => Math.exp(value - max));
  const sum = exp.reduce((a, b) => a + b, 0);
  return exp.map((value) => value / sum);
}

export class ContextClassifier {
  #session: ort.InferenceSession;
  #inputName: string;
  #thresholds: Record<string, number>;
  /** Reused CHW float buffer + tensor: one inference is in flight at a time. */
  #input = new Float32Array(3 * H * W);
  #tensor: ort.Tensor;

  private constructor(
    session: ort.InferenceSession,
    inputName: string,
    thresholds: Record<string, number>,
  ) {
    this.#session = session;
    this.#inputName = inputName;
    this.#thresholds = thresholds;
    this.#tensor = new ort.Tensor("float32", this.#input, [1, 3, H, W]);
  }

  static async create(
    modelPath: string,
    calibrationPath?: string,
  ): Promise<ContextClassifier> {
    // One inference per frame at 10 Hz does not pay for ORT's default thread
    // pool (16 spinning threads on this box cost more than the model itself).
    // S3SI_CONTEXT_EP=dml moves this session to DirectML; default stays CPU.
    // S3SI_ORT_THREADS can still raise the intra-op pool for experiments.
    const ep = Deno.env.get("S3SI_CONTEXT_EP")?.trim().toLowerCase();
    const session = await ort.InferenceSession.create(modelPath, {
      ...ortOptions(ortThreads(1)),
      ...(ep && ep !== "cpu" ? { executionProviders: [ep, "cpu"] } : {}),
    });
    const inputName = session.inputNames[0];
    const thresholds: Record<string, number> = {
      hud: 0.5,
      map_open: 0.5,
      finish_banner: 0.5,
      result_screen: 0.5,
      menu: 0.5,
      other: 0.9,
    };
    if (calibrationPath) {
      try {
        const payload = JSON.parse(
          await Deno.readTextFile(calibrationPath),
        ) as {
          thresholds?: Record<string, number>;
        };
        for (const [key, value] of Object.entries(payload.thresholds ?? {})) {
          if (key in thresholds) thresholds[key] = Number(value);
        }
      } catch {
        // Missing calibration keeps the documented defaults.
      }
    }
    return new ContextClassifier(session, inputName, thresholds);
  }

  async predict(
    frame: Uint8Array,
    width: number,
    height: number,
    t?: number,
  ): Promise<{
    t: number | undefined;
    class: ContextClass;
    confidence: number;
    unknown: boolean;
    signals: Signals;
    probabilities: Record<string, number>;
    /** Predicted top-HUD `(dx, dy)` in nominal 1920x1080 pixels. */
    offset?: LayoutOffset;
  }> {
    resizeToRgbChw(frame, width, height, this.#input);
    const output = await this.#session.run({
      [this.#inputName]: this.#tensor,
    });
    const logits = output[this.#session.outputNames[0]].data as Float32Array;
    // The multi-task model adds a second `offset` head; the older single-task
    // model only exposes `logits`, so the field stays optional.
    let offset: LayoutOffset | undefined;
    if (this.#session.outputNames.length > 1) {
      const offsetOutput = output["offset"] ??
        output[this.#session.outputNames[1]];
      if (offsetOutput) {
        const values = offsetOutput.data as Float32Array;
        offset = { dx: Number(values[0]), dy: Number(values[1]) };
      }
    }
    const probs = softmax(logits);
    const probabilities: Record<string, number> = {};
    let best = 0;
    for (let i = 0; i < CLASSES.length; i++) {
      probabilities[CLASSES[i]] = probs[i];
      if (probs[i] > probs[best]) best = i;
    }
    const cls = CLASSES[best];
    const confidence = probs[best];
    const unknown = cls === "other" ||
      confidence < (this.#thresholds[cls] ?? 0.5);
    const signals: Signals = {
      map_open: null,
      finish_banner: null,
      result_screen: null,
      menu: null,
      hud: null,
    };
    if (!unknown) {
      signals.map_open = cls === "map_open";
      signals.finish_banner = cls === "finish_banner";
      signals.result_screen = cls === "result_screen";
      signals.menu = cls === "menu";
      signals.hud = cls === "hud" || cls === "finish_banner";
    }
    return {
      t,
      class: unknown ? "unknown" : cls,
      confidence,
      unknown,
      signals,
      probabilities,
      ...(offset ? { offset } : {}),
    };
  }
}
