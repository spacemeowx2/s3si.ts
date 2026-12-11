/**
 * Full-frame YOLO assist-marker detector.
 *
 * The marker is a small, game-drawn badge, so a learned detector is far more
 * robust than hand-written geometry.  The model is a 2-class Ultralytics YOLO
 * export (`0 = direct_kill_marker`, `1 = assist_marker`) with a single
 * `[1, 6, N]` output: `cx, cy, w, h, score_kill, score_assist`.
 *
 * The camera already delivers a 640x360 RGB24 `marker` crop at the analyzer
 * rate; this module letterboxes it to `640x384` (12 px top/bottom), builds the
 * `[1, 3, 384, 640]` NCHW tensor, runs the session and maps boxes back to
 * normalised `[0, 1]` coordinates in the *original* frame.
 *
 * Everything except the ONNX call is pure and covered by `assist_yolo.test.ts`.
 */

import type * as ort from "onnxruntime-node";
import { join } from "node:path";

export const YOLO_INPUT_W = 640;
export const YOLO_INPUT_H = 384;
export const YOLO_PAD_Y = 12;
export const YOLO_KILL_CLASS = 0;
export const YOLO_ASSIST_CLASS = 1;
export const YOLO_CLASSES = 2;
export const YOLO_CONFIDENCE = 0.35;
export const YOLO_IOU = 0.45;

export type YoloFrame = {
  data: Uint8Array;
  width: number;
  height: number;
};

export type YoloDetection = {
  label: "kill" | "assist";
  score: number;
  /** Centre and size in normalised coordinates of the original frame. */
  x: number;
  y: number;
  w: number;
  h: number;
};

/**
 * Letterbox a 640x360 RGB24 frame into the `[1, 3, 384, 640]` NCHW tensor the
 * model expects: 12 px of black padding top and bottom, RGB planes, 0..1.
 */
export function letterboxToNchw(frame: YoloFrame): Float32Array {
  const { data, width, height } = frame;
  const plane = YOLO_INPUT_W * YOLO_INPUT_H;
  const out = new Float32Array(plane * 3);
  for (let y = 0; y < YOLO_INPUT_H; y++) {
    const srcY = y - YOLO_PAD_Y;
    const row = y * YOLO_INPUT_W;
    if (srcY < 0 || srcY >= height) continue; // black pad, planes already 0
    const srcRow = srcY * width;
    for (let x = 0; x < YOLO_INPUT_W; x++) {
      const sx = Math.min(width - 1, x);
      const i = (srcRow + sx) * 3;
      const p = row + x;
      out[p] = data[i] / 255;
      out[plane + p] = data[i + 1] / 255;
      out[plane * 2 + p] = data[i + 2] / 255;
    }
  }
  return out;
}

/** Intersection over union of two normalised boxes. */
export function iou(a: YoloDetection, b: YoloDetection): number {
  const ax0 = a.x - a.w / 2;
  const ay0 = a.y - a.h / 2;
  const ax1 = a.x + a.w / 2;
  const ay1 = a.y + a.h / 2;
  const bx0 = b.x - b.w / 2;
  const by0 = b.y - b.h / 2;
  const bx1 = b.x + b.w / 2;
  const by1 = b.y + b.h / 2;
  const ix = Math.max(0, Math.min(ax1, bx1) - Math.max(ax0, bx0));
  const iy = Math.max(0, Math.min(ay1, by1) - Math.max(ay0, by0));
  const inter = ix * iy;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/** Class-aware greedy NMS. */
export function nonMaxSuppression(
  detections: YoloDetection[],
  threshold = YOLO_IOU,
): YoloDetection[] {
  const kept: YoloDetection[] = [];
  const sorted = [...detections].sort((a, b) => b.score - a.score);
  for (const candidate of sorted) {
    const overlaps = kept.some((other) =>
      other.label === candidate.label && iou(other, candidate) > threshold
    );
    if (!overlaps) kept.push(candidate);
  }
  return kept;
}

/**
 * Decode a `[1, 6, N]` Ultralytics output.
 *
 * Boxes are in *letterbox pixels* (the standard ONNX export), so they are
 * divided by the input size and then the 12 px pad is removed from `y`.
 * Anchors whose centre falls inside the pad are dropped.
 */
export function decodeYolo(
  output: Float32Array,
  anchors: number,
  confidence = YOLO_CONFIDENCE,
): YoloDetection[] {
  if (anchors <= 0 || output.length < anchors * 6) return [];
  const stride = anchors;
  const detections: YoloDetection[] = [];
  for (let i = 0; i < anchors; i++) {
    const kill = output[4 * stride + i];
    const assist = output[5 * stride + i];
    const isAssist = assist >= kill;
    const score = isAssist ? assist : kill;
    if (!Number.isFinite(score) || score < confidence) continue;
    const cx = output[i];
    const cy = output[stride + i];
    const w = output[2 * stride + i];
    const h = output[3 * stride + i];
    if (!(w > 0) || !(h > 0)) continue;
    const x = cx / YOLO_INPUT_W;
    const y = (cy - YOLO_PAD_Y) / (YOLO_INPUT_H - YOLO_PAD_Y * 2);
    const nw = w / YOLO_INPUT_W;
    const nh = h / (YOLO_INPUT_H - YOLO_PAD_Y * 2);
    if (x < 0 || x > 1 || y < 0 || y > 1) continue;
    detections.push({
      label: isAssist ? "assist" : "kill",
      score: Math.min(1, score),
      x,
      y,
      w: Math.min(1, nw),
      h: Math.min(1, nh),
    });
  }
  return nonMaxSuppression(detections);
}

export type AssistYoloOptions = {
  /** Explicit model file; when omitted the caller resolves the default. */
  modelPath: string;
  confidence?: number;
  /** Optional one-time diagnostic sink. */
  log?: (line: string) => void;
};

/** `<modelsDir>/assist-yolo.onnx`, the runtime default. */
export function defaultAssistModelPath(modelsDir: string): string {
  return join(modelsDir, "assist-yolo.onnx");
}

/** Same env override as the OCR stack, without importing its ONNX module. */
function threads(fallback: number): number {
  try {
    const raw = Deno.env.get("S3SI_ORT_THREADS")?.trim();
    if (raw) {
      const value = Number(raw);
      if (Number.isFinite(value) && value >= 1) return Math.floor(value);
    }
  } catch {
    // No env permission: keep the default.
  }
  return Math.max(1, Math.floor(fallback));
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

/**
 * ONNX session wrapper.  `create` returns `null` (after one log line) when the
 * model has not been trained/copied yet, so `live_next` keeps running with
 * assists disabled instead of failing at startup.
 */
type OrtModule = typeof import("onnxruntime-node");

export class AssistYoloDetector {
  #ort: OrtModule;
  #session: ort.InferenceSession;
  #inputName: string;
  #confidence: number;

  private constructor(
    ortModule: OrtModule,
    session: ort.InferenceSession,
    inputName: string,
    confidence: number,
  ) {
    this.#ort = ortModule;
    this.#session = session;
    this.#inputName = inputName;
    this.#confidence = confidence;
  }

  static async create(
    options: AssistYoloOptions,
  ): Promise<AssistYoloDetector | null> {
    const path = options.modelPath;
    if (!(await exists(path))) {
      options.log?.(
        `assist model not found at ${path}; assist detection is disabled`,
      );
      return null;
    }
    // Loaded lazily so the pure decoder / tracker can be unit tested without
    // pulling the native binding into the test process.
    const ort = await import("onnxruntime-node");
    const session = await ort.InferenceSession.create(path, {
      intraOpNumThreads: threads(1),
      interOpNumThreads: 1,
    });
    const inputName = session.inputNames[0];
    if (!inputName) {
      options.log?.(`assist model ${path} exposes no input; disabled`);
      return null;
    }
    return new AssistYoloDetector(
      ort,
      session,
      inputName,
      options.confidence ?? YOLO_CONFIDENCE,
    );
  }

  /** Run the model on one 640x360 RGB24 frame. */
  async detect(frame: YoloFrame): Promise<YoloDetection[]> {
    const tensor = new this.#ort.Tensor("float32", letterboxToNchw(frame), [
      1,
      3,
      YOLO_INPUT_H,
      YOLO_INPUT_W,
    ]);
    // Name the feed map explicitly: an object literal with a computed key is
    // not assignable to `OnnxValueMapType` under some TypeScript versions.
    const feeds: Record<string, ort.Tensor> = {};
    feeds[this.#inputName] = tensor;
    const result = await this.#session.run(feeds);
    // `Object.values()` loses the concrete `OnnxValue` member, so `.dims` and
    // `.data` are not accessible on the union.  Pick the output by name and
    // narrow with `instanceof` instead.
    const outputName = this.#session.outputNames[0];
    const first = outputName ? result[outputName] : undefined;
    if (!(first instanceof this.#ort.Tensor)) return [];
    const dims = first.dims;
    // `[1, 6, N]` is the documented layout; accept `[1, N, 6]` too so a
    // transposed export cannot silently produce garbage.
    const data = first.data;
    if (!(data instanceof Float32Array) || dims.length !== 3) return [];
    const attrs = dims[1];
    const anchors = dims[2];
    if (attrs === anchorAttrs() && anchors > 0) {
      return decodeYolo(data, anchors, this.#confidence);
    }
    if (anchors === anchorAttrs() && attrs > 0) {
      return decodeYolo(
        transpose(data, attrs, anchors),
        attrs,
        this.#confidence,
      );
    }
    return [];
  }
}

function anchorAttrs(): number {
  return 4 + YOLO_CLASSES;
}

function transpose(
  data: Float32Array,
  rows: number,
  cols: number,
): Float32Array {
  const out = new Float32Array(data.length);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      out[c * rows + r] = data[r * cols + c];
    }
  }
  return out;
}

/** One tracked marker: several hits over its ~1.5-2 s life become one event. */
export type AssistEpisode = {
  startT: number;
  endT: number;
  x: number;
  y: number;
  votes: number;
  assistVotes: number;
  /** Mean confidence of the assist votes. */
  confidence: number;
};

export type EpisodeTrackerOptions = {
  maxGapSeconds?: number;
  maxAgeSeconds?: number;
  /** Association radius as a fraction of the frame height. */
  linkDistancePct?: number;
  minVotes?: number;
};

type OpenEpisode = {
  startT: number;
  lastT: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  frames: number;
  assist: number;
  score: number;
  emitted: boolean;
};

/**
 * Collapse per-frame detections into one episode per marker.
 *
 * A panning camera moves the badge and Splatoon 3 clamps off-screen markers to
 * the edge, so association uses a velocity prediction plus a still-position
 * fallback.  Anything that is still on screen after `maxAgeSeconds` is a fixed
 * UI element, not a splat, and is dropped.
 */
export class AssistEpisodeTracker {
  #open: OpenEpisode[] = [];
  #pausedAt: number | null = null;
  #maxGap: number;
  #maxAge: number;
  #linkPct: number;
  #minVotes: number;

  constructor(options: EpisodeTrackerOptions = {}) {
    this.#maxGap = options.maxGapSeconds ?? 1.0;
    this.#maxAge = options.maxAgeSeconds ?? 3.0;
    this.#linkPct = options.linkDistancePct ?? 0.09;
    this.#minVotes = options.minVotes ?? 2;
  }

  reset(): void {
    this.#open = [];
    this.#pausedAt = null;
  }

  /** Drop every open episode (menu, result screen, session boundary). */
  suppress(): void {
    this.#open = [];
    this.#pausedAt = null;
  }

  /** Freeze the clock while the playfield is hidden (open map, death cam). */
  pause(t: number): void {
    if (this.#pausedAt === null) this.#pausedAt = t;
  }

  resume(t: number): void {
    if (this.#pausedAt === null) return;
    const dt = Math.max(0, t - this.#pausedAt);
    for (const episode of this.#open) {
      episode.startT += dt;
      episode.lastT += dt;
    }
    this.#pausedAt = null;
  }

  update(
    t: number,
    detections: readonly YoloDetection[],
    frameHeight = 360,
  ): AssistEpisode[] {
    const predicted = Math.max(10, frameHeight * this.#linkPct);
    const still = Math.max(16, frameHeight * this.#linkPct * 1.8);
    for (const detection of detections) {
      if (detection.label !== "assist") continue;
      let best: OpenEpisode | null = null;
      let bestDist = Infinity;
      for (const episode of this.#open) {
        const dt = t - episode.lastT;
        if (dt > this.#maxGap) continue;
        // `vx` / `vy` are normalised units per second, so the predicted
        // position must stay normalised and only the final distance is scaled
        // to pixels.  Adding `vx * dt` straight to `x * frameHeight` was a
        // 360x unit mismatch that silently disabled the prediction.
        const predictedX = episode.x + episode.vx * dt;
        const predictedY = episode.y + episode.vy * dt;
        const predictedDist = Math.hypot(
          (detection.x - predictedX) * frameHeight,
          (detection.y - predictedY) * frameHeight,
        );
        const stillDist = Math.hypot(
          (detection.x - episode.x) * frameHeight,
          (detection.y - episode.y) * frameHeight,
        );
        if (predictedDist > predicted && stillDist > still) continue;
        const dist = Math.min(predictedDist, stillDist);
        if (dist >= bestDist) continue;
        best = episode;
        bestDist = dist;
      }
      if (!best) {
        best = {
          startT: t,
          lastT: t,
          x: detection.x,
          y: detection.y,
          vx: 0,
          vy: 0,
          // The creating frame already counts; `frames` gates the emit.
          frames: 1,
          assist: 0,
          score: 0,
          emitted: false,
        };
        this.#open.push(best);
      } else {
        const dt = Math.max(1e-3, t - best.lastT);
        best.vx = best.vx * 0.5 +
          ((detection.x - best.x) / dt) * 0.5;
        best.vy = best.vy * 0.5 +
          ((detection.y - best.y) / dt) * 0.5;
      }
      if (t !== best.lastT) best.frames++;
      best.lastT = t;
      best.x = detection.x;
      best.y = detection.y;
      best.assist++;
      best.score += detection.score;
    }

    const out: AssistEpisode[] = [];
    const keep: OpenEpisode[] = [];
    for (const episode of this.#open) {
      const stale = t - episode.lastT > this.#maxGap;
      const aged = t - episode.startT > this.#maxAge;
      if (stale || aged) {
        // A marker still visible after `maxAge` is fixed UI: drop it.
        if (
          !episode.emitted && stale && !aged &&
          episode.frames >= 2 && episode.assist >= this.#minVotes
        ) {
          episode.emitted = true;
          out.push({
            startT: episode.startT,
            endT: episode.lastT,
            x: episode.x,
            y: episode.y,
            votes: episode.assist,
            assistVotes: episode.assist,
            confidence: episode.assist ? episode.score / episode.assist : 0,
          });
        }
        continue;
      }
      keep.push(episode);
    }
    this.#open = keep;
    return out;
  }
}
