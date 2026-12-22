/**
 * Top-HUD layout calibration.
 *
 * The live camera crops assume the HUD sits at the nominal 1920x1080 geometry
 * used by the offline reference. OBS scenes that scale or letterbox the game
 * can shift the whole row by a dozen pixels, which pushes the icon anchors out
 * of `roster.ts`'s read windows.
 *
 * Primary path: `pipeline.ts` feeds the context model's per-frame `offset`
 * head into `HudOffsetAggregator`, then applies the median after 15 confident
 * HUD frames at zero extra model/latency cost. `HudLayoutCalibrator` below is
 * the older `hud11n_960.onnx` detector, kept exported for compatibility but no
 * longer loaded by the pipeline.
 *
 * Coordinates in `HudDetection` are already in nominal 1920x1080 space, so the
 * offset returned here is directly comparable with the crop geometry.
 */

import * as ort from "onnxruntime-node";
import { ortOptions } from "./ort_options.ts";

/** Pixel offset in nominal 1920x1080 space. */
export type LayoutOffset = { dx: number; dy: number };

/**
 * One HUD detector reading in nominal 1920x1080 space.
 *
 * Classes match `video-analyzer/detect/s3hud/inference.py`:
 * `0=ally_icon`, `1=enemy_icon`, `2=x_mark`.
 */
export type HudDetection = {
  cls: number;
  conf: number;
  cx: number;
  cy: number;
  w: number;
  h: number;
};

export type HudCalibration = {
  dx: number;
  dy: number;
  matched: number;
  confidence: number;
};

/**
 * Nominal top-HUD icon centres in 1920x1080 space.
 *
 * `roster.ts` reads the 560x60 `top` crop, which is the nominal 1120x120
 * `crop=...:400:0` scaled by 0.5, so a slot at `CENTRES[i]` sits at
 * `400 + 2 * CENTRES[i]` in the full frame. `Y0 + BOX_H / 2` scales to 60.
 */
export const NOMINAL_ICON_XS = [580, 674, 754, 838, 1084, 1172, 1264, 1344];
export const NOMINAL_ICON_Y = 60;

const HUD_BAND_TOP = 0;
const HUD_BAND_BOTTOM = 200;
const MIN_CONF = 0.35;
const MAX_DX = 80;
const MAX_DY = 60;
const MIN_MATCHED = 4;

const MODEL_SIZE = 960;
const NMS_IOU = 0.5;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function snap(value: number): number {
  return Math.abs(value) <= 2.5 ? 0 : Math.round(value);
}

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

/**
 * Estimate the HUD translation from one detector frame.
 *
 * Greedy one-to-one matching by smallest Euclidean distance, then a median
 * per axis keeps a stray detection from dragging the result. Returns null
 * until at least four icons agree, so a single icon (or the timer digits) can
 * never calibrate the layout.
 */
export function estimateHudOffset(
  detections: HudDetection[],
): HudCalibration | null {
  const band = detections.filter((detection) =>
    detection.cy >= HUD_BAND_TOP && detection.cy <= HUD_BAND_BOTTOM &&
    detection.conf >= MIN_CONF
  );

  type Candidate = { det: HudDetection; slot: number; distance: number };
  const candidates: Candidate[] = [];
  for (const detection of band) {
    for (let slot = 0; slot < NOMINAL_ICON_XS.length; slot++) {
      // The row is split by the centre timer; a left icon can only own a left
      // slot and vice versa.
      if (slot < 4 && detection.cx >= 960) continue;
      if (slot >= 4 && detection.cx < 960) continue;
      const dx = detection.cx - NOMINAL_ICON_XS[slot];
      const dy = detection.cy - NOMINAL_ICON_Y;
      if (Math.abs(dx) > MAX_DX || Math.abs(dy) > MAX_DY) continue;
      candidates.push({
        det: detection,
        slot,
        distance: Math.hypot(dx, dy),
      });
    }
  }
  candidates.sort((a, b) => a.distance - b.distance);

  const usedDetections = new Set<HudDetection>();
  const usedSlots = new Set<number>();
  const matched: Array<{ dx: number; dy: number; conf: number }> = [];
  for (const candidate of candidates) {
    if (usedDetections.has(candidate.det) || usedSlots.has(candidate.slot)) {
      continue;
    }
    usedDetections.add(candidate.det);
    usedSlots.add(candidate.slot);
    matched.push({
      dx: candidate.det.cx - NOMINAL_ICON_XS[candidate.slot],
      dy: candidate.det.cy - NOMINAL_ICON_Y,
      conf: candidate.det.conf,
    });
  }

  if (matched.length < MIN_MATCHED) return null;

  const dx = clamp(
    snap(median(matched.map((item) => item.dx))),
    -MAX_DX,
    MAX_DX,
  );
  const dy = clamp(
    snap(median(matched.map((item) => item.dy))),
    -MAX_DY,
    MAX_DY,
  );
  const confidence = matched.reduce((sum, item) => sum + item.conf, 0) /
    matched.length;
  return { dx, dy, matched: matched.length, confidence };
}

/**
 * Median of per-frame offset readings, snapped and clamped like the detector
 * path.  Returns null until `minFrames` samples are available.
 *
 * The context model's `offset` head is a single regression per frame, so a
 * handful of frames warm up the estimate; the median keeps one noisy HUD frame
 * (a fade, a covered icon) from moving the whole row.
 */
export function estimateMedianOffset(
  samples: readonly LayoutOffset[],
  minFrames = 1,
): LayoutOffset | null {
  if (samples.length < Math.max(1, minFrames)) return null;
  return {
    dx: clamp(
      snap(median(samples.map((sample) => sample.dx))),
      -MAX_DX,
      MAX_DX,
    ),
    dy: clamp(
      snap(median(samples.map((sample) => sample.dy))),
      -MAX_DY,
      MAX_DY,
    ),
  };
}

/**
 * Collects the context model's per-frame HUD offsets and reports one median
 * calibration after `targetFrames` confident `hud` frames.
 *
 * This replaces the one-shot `hud11n_960.onnx` detector: the offset comes from
 * the classifier that already runs on every frame, so steady-state cost is
 * zero extra models and zero extra milliseconds.
 */
export class HudOffsetAggregator {
  #samples: LayoutOffset[] = [];
  #targetFrames: number;

  constructor(targetFrames = 15) {
    this.#targetFrames = Math.max(1, targetFrames);
  }

  /** Add one raw offset reading; extra samples past the target are ignored. */
  add(offset: LayoutOffset): void {
    if (this.#samples.length >= this.#targetFrames) return;
    if (!Number.isFinite(offset.dx) || !Number.isFinite(offset.dy)) return;
    this.#samples.push({ dx: offset.dx, dy: offset.dy });
  }

  get count(): number {
    return this.#samples.length;
  }

  get targetFrames(): number {
    return this.#targetFrames;
  }

  get ready(): boolean {
    return this.#samples.length >= this.#targetFrames;
  }

  /** Median offset, or null until enough frames have been collected. */
  estimate(): LayoutOffset | null {
    return estimateMedianOffset(this.#samples, this.#targetFrames);
  }

  reset(): void {
    this.#samples = [];
  }
}

type Box = {
  cls: number;
  conf: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
};

function iou(a: Box, b: Box): number {
  const xx1 = Math.max(a.x1, b.x1);
  const yy1 = Math.max(a.y1, b.y1);
  const xx2 = Math.min(a.x2, b.x2);
  const yy2 = Math.min(a.y2, b.y2);
  const inter = Math.max(0, xx2 - xx1) * Math.max(0, yy2 - yy1);
  const areaA = (a.x2 - a.x1) * (a.y2 - a.y1);
  const areaB = (b.x2 - b.x1) * (b.y2 - b.y1);
  return inter / Math.max(1e-9, areaA + areaB - inter);
}

/** Class-aware NMS, mirroring `detect/s3hud/inference.py`. */
function nms(boxes: Box[], threshold: number): Box[] {
  const kept: Box[] = [];
  const classes = new Set(boxes.map((box) => box.cls));
  for (const cls of classes) {
    const ordered = boxes
      .filter((box) => box.cls === cls)
      .sort((a, b) => b.conf - a.conf);
    while (ordered.length) {
      const best = ordered.shift()!;
      kept.push(best);
      for (let i = ordered.length - 1; i >= 0; i--) {
        if (iou(best, ordered[i]) > threshold) ordered.splice(i, 1);
      }
    }
  }
  return kept;
}

/**
 * Letterbox one BGR frame into a 960x960 RGB CHW float tensor.
 *
 * Same math as `detect/s3hud/inference.py`: uniform scale, grey 114 padding,
 * `/ 255`. The bilinear sample uses half-pixel centres to match OpenCV.
 */
function letterboxTensor(
  frameBgr: Uint8Array,
  width: number,
  height: number,
): {
  tensor: Float32Array;
  scale: number;
  left: number;
  top: number;
} {
  const scale = Math.min(MODEL_SIZE / width, MODEL_SIZE / height);
  const resizedW = Math.round(width * scale);
  const resizedH = Math.round(height * scale);
  const left = Math.round((MODEL_SIZE - resizedW) / 2);
  const top = Math.round((MODEL_SIZE - resizedH) / 2);

  const canvas = new Uint8Array(MODEL_SIZE * MODEL_SIZE * 3);
  canvas.fill(114);

  for (let y = 0; y < resizedH; y++) {
    const sy = (y + 0.5) * height / resizedH - 0.5;
    const y0 = clamp(Math.floor(sy), 0, height - 1);
    const y1 = Math.min(height - 1, y0 + 1);
    const fy = clamp(sy - y0, 0, 1);
    for (let x = 0; x < resizedW; x++) {
      const sx = (x + 0.5) * width / resizedW - 0.5;
      const x0 = clamp(Math.floor(sx), 0, width - 1);
      const x1 = Math.min(width - 1, x0 + 1);
      const fx = clamp(sx - x0, 0, 1);
      const p00 = (y0 * width + x0) * 3;
      const p01 = (y0 * width + x1) * 3;
      const p10 = (y1 * width + x0) * 3;
      const p11 = (y1 * width + x1) * 3;
      const out = ((top + y) * MODEL_SIZE + left + x) * 3;
      for (let c = 0; c < 3; c++) {
        const topValue = frameBgr[p00 + c] * (1 - fx) + frameBgr[p01 + c] * fx;
        const bottomValue = frameBgr[p10 + c] * (1 - fx) +
          frameBgr[p11 + c] * fx;
        const value = topValue * (1 - fy) + bottomValue * fy;
        // Input is BGR, the detector was trained on RGB.
        canvas[out + (2 - c)] = Math.round(value);
      }
    }
  }

  const plane = MODEL_SIZE * MODEL_SIZE;
  const tensor = new Float32Array(3 * plane);
  for (let p = 0; p < plane; p++) {
    tensor[p] = canvas[p * 3] / 255;
    tensor[plane + p] = canvas[p * 3 + 1] / 255;
    tensor[plane * 2 + p] = canvas[p * 3 + 2] / 255;
  }
  return { tensor, scale, left, top };
}

/** Parse the detector's `[4+nc, N]` or `[N, 4+nc]` output. */
function parseDetections(
  data: Float32Array,
  dims: readonly number[],
  width: number,
  height: number,
  scale: number,
  padLeft: number,
  padTop: number,
): HudDetection[] {
  const shape = dims.length > 2 && dims[0] === 1 ? dims.slice(1) : dims;
  if (shape.length !== 2) return [];
  const [a, b] = shape;
  let channels: number;
  let count: number;
  let classMajor: boolean;
  if (a === 7) {
    channels = a;
    count = b;
    classMajor = true;
  } else if (b === 7) {
    channels = b;
    count = a;
    classMajor = false;
  } else if (a <= b) {
    channels = a;
    count = b;
    classMajor = true;
  } else {
    channels = b;
    count = a;
    classMajor = false;
  }
  const classCount = channels - 4;
  if (classCount <= 0) return [];

  const at = (row: number, column: number): number =>
    classMajor ? data[row * count + column] : data[column * channels + row];

  const boxes: Box[] = [];
  for (let n = 0; n < count; n++) {
    let bestClass = 0;
    let bestConf = -Infinity;
    for (let c = 0; c < classCount; c++) {
      const conf = at(4 + c, n);
      if (conf > bestConf) {
        bestConf = conf;
        bestClass = c;
      }
    }
    if (bestConf < MIN_CONF) continue;
    const cx = at(0, n);
    const cy = at(1, n);
    const boxW = at(2, n);
    const boxH = at(3, n);
    // Un-letterbox back to the source frame before NMS so IoU matches the
    // Python reference; the final scale to nominal space is uniform per axis.
    const sx = (cx - padLeft) / scale;
    const sy = (cy - padTop) / scale;
    const sw = boxW / scale;
    const sh = boxH / scale;
    boxes.push({
      cls: bestClass,
      conf: bestConf,
      x1: sx - sw / 2,
      y1: sy - sh / 2,
      x2: sx + sw / 2,
      y2: sy + sh / 2,
    });
  }

  const scaleX = 1920 / width;
  const scaleY = 1080 / height;
  return nms(boxes, NMS_IOU).map((box) => ({
    cls: box.cls,
    conf: box.conf,
    cx: (box.x1 + box.x2) / 2 * scaleX,
    cy: (box.y1 + box.y2) / 2 * scaleY,
    w: (box.x2 - box.x1) * scaleX,
    h: (box.y2 - box.y1) * scaleY,
  }));
}

/**
 * One-shot HUD detector used only for layout calibration.
 *
 * Create it, call `calibrate()` on a confirmed HUD frame, then `dispose()`.
 * The session is released so a long live run keeps no detector memory.
 */
export class HudLayoutCalibrator {
  #session: ort.InferenceSession | null;
  #inputName: string;
  #outputName: string;

  private constructor(
    session: ort.InferenceSession,
    inputName: string,
    outputName: string,
  ) {
    this.#session = session;
    this.#inputName = inputName;
    this.#outputName = outputName;
  }

  static async create(modelPath: string): Promise<HudLayoutCalibrator> {
    const session = await ort.InferenceSession.create(modelPath, {
      ...ortOptions(),
      graphOptimizationLevel: "all",
    });
    return new HudLayoutCalibrator(
      session,
      session.inputNames[0],
      session.outputNames[0],
    );
  }

  async detect(
    frameBgr: Uint8Array,
    width: number,
    height: number,
  ): Promise<HudDetection[]> {
    const session = this.#session;
    if (!session) throw new Error("HudLayoutCalibrator is disposed");
    if (frameBgr.length !== width * height * 3) {
      throw new Error(`frame size ${frameBgr.length} != ${width}x${height}x3`);
    }
    const { tensor, scale, left, top } = letterboxTensor(
      frameBgr,
      width,
      height,
    );
    const output = await session.run({
      [this.#inputName]: new ort.Tensor("float32", tensor, [
        1,
        3,
        MODEL_SIZE,
        MODEL_SIZE,
      ]),
    });
    const result = output[this.#outputName];
    return parseDetections(
      result.data as Float32Array,
      result.dims,
      width,
      height,
      scale,
      left,
      top,
    );
  }

  async calibrate(
    frameBgr: Uint8Array,
    width: number,
    height: number,
  ): Promise<HudCalibration | null> {
    return estimateHudOffset(await this.detect(frameBgr, width, height));
  }

  async dispose(): Promise<void> {
    const session = this.#session;
    this.#session = null;
    if (session) await session.release?.();
  }
}
