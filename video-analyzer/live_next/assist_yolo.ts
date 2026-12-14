/**
 * Full-frame YOLO assist-marker detector.
 *
 * The marker is a small, game-drawn badge, so a learned detector is far more
 * robust than hand-written geometry.  Two Ultralytics YOLO v8 export contracts
 * are admitted, distinguished only by the class count in the manifest:
 *
 *   classes = 1  single-class v8 (`[1, 5, N]`, `assist_marker` only):
 *                `cx, cy, w, h, score_assist`
 *   classes = 2  legacy two-class (`[1, 6, N]`, `direct_kill_marker` +
 *                `assist_marker`): `cx, cy, w, h, score_kill, score_assist`
 *
 * The decoder derives the attribute count as `4 + classes`, so
 * `yolo-v8-attributes` (`[1, 4+classes, anchors]`) and `yolo-v8-anchors`
 * (`[1, anchors, 4+classes]`) both decode to the same normalised boxes.
 *
 * The camera delivers a 640x360 RGB24 `marker` crop at the analyzer rate.  The
 * tensor geometry and preprocessing are resolved from the verified
 * `ModelManifest` (for example 960x576), so the source crop is letterboxed,
 * resized and normalised dynamically instead of hard-coding 640x360.  Boxes
 * are mapped back to normalised `[0, 1]` coordinates in the original frame.
 *
 * Everything except the ONNX call is pure and covered by `assist_yolo.test.ts`.
 */

import type * as ort from "onnxruntime-node";
import { join } from "node:path";
import {
  assertFiniteTensor,
  loadVerifiedModelManifest,
  type ModelManifest,
  ModelManifestError,
  NonFiniteModelOutputError,
  yoloOutputAttributes,
} from "./model_manifest.ts";

export const YOLO_INPUT_W = 640;
export const YOLO_INPUT_H = 384;
export const YOLO_PAD_Y = 12;
/** Legacy two-class export: class 0 is the direct-kill marker. */
export const YOLO_KILL_CLASS = 0;
/** Legacy two-class export: class 1 is the assist marker. */
export const YOLO_ASSIST_CLASS = 1;
/** Single-class export: class 0 *is* the assist marker. */
export const YOLO_SINGLE_ASSIST_CLASS = 0;
/** Legacy two-class output contract (`[1, 6, N]`). */
export const YOLO_CLASSES = 2;
/** Single-class export contract (`[1, 5, N]`). */
export const YOLO_SINGLE_CLASSES = 1;
/** Class counts this decoder can map to a label. */
export const SUPPORTED_ASSIST_CLASSES: readonly number[] = [
  YOLO_SINGLE_CLASSES,
  YOLO_CLASSES,
];
export const YOLO_CONFIDENCE = 0.35;
export const YOLO_IOU = 0.45;

export type YoloFrame = {
  data: Uint8Array;
  width: number;
  height: number;
};

/** Preprocessing contract resolved from `ModelManifest.input`. */
export type YoloInputSpec = {
  /** Tensor width, after letterboxing. */
  width: number;
  /** Tensor height, after letterboxing. */
  height: number;
  layout: "nchw" | "nhwc";
  colorSpace: "rgb" | "bgr";
  normalize: {
    scale: number;
    mean: readonly number[];
    std: readonly number[];
  };
};

/** Legacy 640x360 -> 640x384 behaviour, used when no manifest is available. */
export const DEFAULT_YOLO_INPUT: YoloInputSpec = {
  width: YOLO_INPUT_W,
  height: YOLO_INPUT_H,
  layout: "nchw",
  colorSpace: "rgb",
  normalize: { scale: 1 / 255, mean: [0, 0, 0], std: [1, 1, 1] },
};

export type LetterboxParams = {
  scaleX: number;
  scaleY: number;
  resizedW: number;
  resizedH: number;
  padX: number;
  padY: number;
};

/**
 * Fit a source frame into the tensor with centred letterbox padding.
 *
 * The legacy 640x360 frame into 640x384 yields scale 1, padY 12 and padX 0,
 * while a manifest-declared 960x576 input upscales it to 960x540 with an 18 px
 * band top and bottom.
 */
export function letterboxParams(
  frameWidth: number,
  frameHeight: number,
  spec: Pick<YoloInputSpec, "width" | "height"> = DEFAULT_YOLO_INPUT,
): LetterboxParams {
  if (!(frameWidth > 0) || !(frameHeight > 0)) {
    throw new RangeError(`invalid frame size ${frameWidth}x${frameHeight}`);
  }
  const scale = Math.min(spec.width / frameWidth, spec.height / frameHeight);
  const resizedW = Math.max(1, Math.round(frameWidth * scale));
  const resizedH = Math.max(1, Math.round(frameHeight * scale));
  return {
    scaleX: resizedW / frameWidth,
    scaleY: resizedH / frameHeight,
    resizedW,
    resizedH,
    padX: Math.floor((spec.width - resizedW) / 2),
    padY: Math.floor((spec.height - resizedH) / 2),
  };
}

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
 * Letterbox + normalise a source RGB24 frame into the tensor layout the
 * manifest declares.  Bilinear sampling keeps scale-1 pixels exact while
 * upscaling a 640x360 crop to the model's 960x576 input.
 */
export function preprocessFrame(
  frame: YoloFrame,
  spec: YoloInputSpec = DEFAULT_YOLO_INPUT,
): Float32Array {
  if (frame.data.length < frame.width * frame.height * 3) {
    throw new RangeError(
      `frame buffer is ${frame.data.length} bytes, expected ${
        frame.width * frame.height * 3
      } for ${frame.width}x${frame.height} RGB24`,
    );
  }
  if (spec.normalize.mean.length !== 3 || spec.normalize.std.length !== 3) {
    throw new RangeError("3-channel preprocessing needs 3 mean/std values");
  }
  const params = letterboxParams(frame.width, frame.height, spec);
  const plane = spec.width * spec.height;
  const out = new Float32Array(plane * 3);
  const channels = spec.colorSpace === "bgr" ? [2, 1, 0] : [0, 1, 2];
  const { scale, mean, std } = spec.normalize;

  for (let y = 0; y < params.resizedH; y++) {
    const sourceY = (y + 0.5) / params.scaleY - 0.5;
    const y0 = Math.max(0, Math.min(frame.height - 1, Math.floor(sourceY)));
    const y1 = Math.min(frame.height - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sourceY - y0));
    const row = (y + params.padY) * spec.width;
    for (let x = 0; x < params.resizedW; x++) {
      const sourceX = (x + 0.5) / params.scaleX - 0.5;
      const x0 = Math.max(0, Math.min(frame.width - 1, Math.floor(sourceX)));
      const x1 = Math.min(frame.width - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sourceX - x0));

      const i00 = (y0 * frame.width + x0) * 3;
      const i10 = (y0 * frame.width + x1) * 3;
      const i01 = (y1 * frame.width + x0) * 3;
      const i11 = (y1 * frame.width + x1) * 3;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const p = row + x + params.padX;
      for (let c = 0; c < 3; c++) {
        const channel = channels[c];
        const raw = frame.data[i00 + channel] * w00 +
          frame.data[i10 + channel] * w10 +
          frame.data[i01 + channel] * w01 +
          frame.data[i11 + channel] * w11;
        const value = (raw * scale - mean[c]) / std[c];
        if (spec.layout === "nhwc") {
          out[p * 3 + c] = value;
        } else {
          out[c * plane + p] = value;
        }
      }
    }
  }
  return out;
}

/**
 * Legacy helper: letterbox a 640x360 RGB24 frame into `[1, 3, 384, 640]`.
 * Kept as the no-manifest fallback so old callers and tests stay valid.
 */
export function letterboxToNchw(frame: YoloFrame): Float32Array {
  return preprocessFrame(frame, DEFAULT_YOLO_INPUT);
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

export type YoloDecodeOptions = {
  confidence?: number;
  /**
   * Class count of the export: `1` = assist-only `[1, 5, N]`, `2` = legacy
   * kill+assist `[1, 6, N]`.  Defaults to the legacy contract.
   */
  classes?: number;
  /** Tensor width, defaults to the legacy 640. */
  inputWidth?: number;
  /** Tensor height, defaults to the legacy 384. */
  inputHeight?: number;
  /** Letterbox padding inside the tensor. */
  padX?: number;
  padY?: number;
  /** Resized content size inside the tensor, defaults to the unpadded area. */
  contentWidth?: number;
  contentHeight?: number;
};

/**
 * Decode one Ultralytics output, `[4 + classes, N]` attribute-major.
 *
 * Boxes are in *letterbox pixels* (the standard ONNX export), so they are
 * mapped through the same letterbox geometry used for preprocessing and then
 * normalised to `[0, 1]` in the original frame.  Anchors whose centre falls
 * inside the pad are dropped.
 *
 * With `classes === 1` the only score column (class 0, i.e.
 * `YOLO_SINGLE_ASSIST_CLASS`) *is* the assist marker.  With `classes === 2`
 * the higher of columns 4/5 wins, and a tie goes to the assist column, which
 * is the legacy behaviour.
 *
 * `options` may be a bare confidence number for the legacy call shape.
 */
export function decodeYolo(
  output: Float32Array,
  anchors: number,
  options: number | YoloDecodeOptions = {},
): YoloDetection[] {
  const opts = typeof options === "number" ? { confidence: options } : options;
  const classes = opts.classes ?? YOLO_CLASSES;
  if (!SUPPORTED_ASSIST_CLASSES.includes(classes)) return [];
  const attrs = yoloOutputAttributes(classes);
  if (anchors <= 0 || output.length < anchors * attrs) return [];
  const confidence = opts.confidence ?? YOLO_CONFIDENCE;
  const inputWidth = opts.inputWidth ?? YOLO_INPUT_W;
  const inputHeight = opts.inputHeight ?? YOLO_INPUT_H;
  const padX = opts.padX ?? 0;
  const padY = opts.padY ?? YOLO_PAD_Y;
  const contentWidth = opts.contentWidth ?? inputWidth - padX * 2;
  const contentHeight = opts.contentHeight ?? inputHeight - padY * 2;
  const stride = anchors;
  const detections: YoloDetection[] = [];
  for (let i = 0; i < anchors; i++) {
    let label: YoloDetection["label"] = "assist";
    let score = -Infinity;
    for (let c = 0; c < classes; c++) {
      const value = output[(4 + c) * stride + i];
      // `>=` keeps the legacy tie-break: the assist column wins an exact tie.
      if (!(value >= score)) continue;
      score = value;
      label = classes === YOLO_SINGLE_CLASSES
        ? "assist"
        : c === YOLO_KILL_CLASS
        ? "kill"
        : "assist";
    }
    if (!Number.isFinite(score) || score < confidence) continue;
    const cx = output[i];
    const cy = output[stride + i];
    const w = output[2 * stride + i];
    const h = output[3 * stride + i];
    if (!(w > 0) || !(h > 0)) continue;
    if (!(contentWidth > 0) || !(contentHeight > 0)) continue;
    const x = (cx - padX) / contentWidth;
    const y = (cy - padY) / contentHeight;
    const nw = w / contentWidth;
    const nh = h / contentHeight;
    if (x < 0 || x > 1 || y < 0 || y > 1) continue;
    detections.push({
      label,
      score: Math.min(1, score),
      x,
      y,
      w: Math.min(1, nw),
      h: Math.min(1, nh),
    });
  }
  return nonMaxSuppression(detections);
}

/** Layout half of the decode contract, resolved from the manifest. */
export type YoloOutputLayout =
  | "yolo-v8-attributes"
  | "yolo-v8-anchors"
  | "raw"
  | "auto";

export type AssistOutputDecodeOptions = YoloDecodeOptions & {
  /** Declared output layout; `auto`/`raw` accept either orientation. */
  format?: YoloOutputLayout;
  /**
   * When set, a tensor containing NaN / ±Infinity throws a structured
   * `NonFiniteModelOutputError` instead of decoding to an empty set.
   */
  modelId?: string;
};

/**
 * Decode a YOLO output tensor of any admitted `[1, C, N]` / `[1, N, C]`
 * orientation.
 *
 * The attribute count is `4 + classes`, so a single-class v8 export
 * (`[1, 5, N]`) and the legacy two-class export (`[1, 6, N]`) both decode.
 * A manifest that pins `yolo-v8-attributes` / `yolo-v8-anchors` is obeyed
 * exactly; `auto` and `raw` infer the orientation from the attribute count
 * rather than assuming 6.  Anything that does not match returns `[]` so a
 * transposed or truncated export cannot silently produce garbage.
 */
export function decodeYoloOutput(
  output: Float32Array,
  dims: readonly number[],
  options: AssistOutputDecodeOptions = {},
): YoloDetection[] {
  if (dims.length !== 3 || dims[0] !== 1) return [];
  const classes = options.classes ?? YOLO_CLASSES;
  if (!SUPPORTED_ASSIST_CLASSES.includes(classes)) return [];
  if (options.modelId) assertFiniteTensor(output, options.modelId);
  const attrsCount = yoloOutputAttributes(classes);
  const attrs = dims[1];
  const anchors = dims[2];
  if (!(attrs > 0) || !(anchors > 0)) return [];
  const format = options.format ?? "auto";
  if (format === "yolo-v8-attributes") {
    return attrs === attrsCount ? decodeYolo(output, anchors, options) : [];
  }
  if (format === "yolo-v8-anchors") {
    return anchors === attrsCount
      ? decodeYolo(transpose(output, attrs, anchors), attrs, options)
      : [];
  }
  if (attrs === attrsCount) return decodeYolo(output, anchors, options);
  if (anchors === attrsCount) {
    return decodeYolo(
      transpose(output, attrs, anchors),
      attrs,
      options,
    );
  }
  return [];
}

export type AssistYoloOptions = {
  /** Explicit model file; when omitted the caller resolves the default. */
  modelPath: string;
  /** Overrides `output.min_confidence` from the manifest (tests only). */
  confidence?: number;
  /** Defaults to `manifestPathForModel(modelPath)`. */
  manifestPath?: string;
  /**
   * Dev/test only: load an unadmitted model.  Strict mode is the default and
   * the static guardrail still requires this call to go through
   * `loadVerifiedModelManifest`.
   */
  allowUnverifiedManifest?: boolean;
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

function allowUnverifiedFromEnv(): boolean {
  try {
    return /^(?:1|true|yes)$/i.test(
      Deno.env.get("S3SI_ALLOW_UNVERIFIED_MODEL") ?? "",
    );
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

function inputSpecFromManifest(
  manifest: ModelManifest,
): YoloInputSpec {
  return {
    width: manifest.input.width,
    height: manifest.input.height,
    layout: manifest.input.layout,
    colorSpace: manifest.input.color_space,
    normalize: {
      scale: manifest.input.normalize.scale,
      mean: manifest.input.normalize.mean,
      std: manifest.input.normalize.std,
    },
  };
}

/**
 * Admitted class counts for the assist detector.
 *
 * A SpaceTB YOLO v8 re-export is single-class (`assist_marker`, `[1, 5, N]`),
 * while older artifacts are the two-class conditional export
 * (`direct_kill_marker` + `assist_marker`, `[1, 6, N]`).  Both are supported;
 * anything else is a contract mismatch, never a silent empty detection set.
 */
export function assistOutputClasses(
  manifest: Pick<ModelManifest, "output">,
  details: { modelPath?: string; manifestPath?: string } = {},
): number {
  const classes = manifest.output.classes;
  if (SUPPORTED_ASSIST_CLASSES.includes(classes)) return classes;
  throw new ModelManifestError(
    "unsupported_model_contract",
    `assist model declares ${classes} classes; the decoder supports ` +
      `${SUPPORTED_ASSIST_CLASSES.join(" (single-class v8) or ")}`,
    {
      ...details,
      expected: SUPPORTED_ASSIST_CLASSES.join("|"),
      actual: String(classes),
    },
  );
}

/**
 * Decode threshold for one artifact: the manifest's `min_confidence` (0.45 for
 * the v8 export) wins, an explicit caller override still wins over that.
 */
export function resolveAssistConfidence(
  manifest: Pick<ModelManifest, "output"> | null,
  override?: number,
): number {
  if (override !== undefined) return override;
  return manifest?.output.min_confidence ?? YOLO_CONFIDENCE;
}

/**
 * ONNX session wrapper.  `create` returns `null` (after one log line) when the
 * model has not been trained/copied yet, so `live_next` keeps running with
 * assists disabled instead of failing at startup.  A present model without a
 * valid manifest is a hard, structured failure.
 */
type OrtModule = typeof import("onnxruntime-node");

export class AssistYoloDetector {
  #ort: OrtModule;
  #session: ort.InferenceSession;
  #inputName: string;
  #input: YoloInputSpec;
  #modelId: string;
  #format: ModelManifest["output"]["format"] | "auto";
  #classes: number;
  #confidence: number;
  #nonFiniteAlerts = 0;

  private constructor(
    ortModule: OrtModule,
    session: ort.InferenceSession,
    inputName: string,
    manifest: ModelManifest | null,
    confidence?: number,
  ) {
    this.#ort = ortModule;
    this.#session = session;
    this.#inputName = inputName;
    this.#input = manifest
      ? inputSpecFromManifest(manifest)
      : DEFAULT_YOLO_INPUT;
    this.#modelId = manifest?.model_id ?? "assist-yolo-unverified";
    this.#format = manifest ? manifest.output.format : "auto";
    this.#classes = manifest ? assistOutputClasses(manifest) : YOLO_CLASSES;
    this.#confidence = resolveAssistConfidence(manifest, confidence);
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

    // The manifest is the admission gate: no model reaches the session
    // without it unless the caller explicitly opts into dev mode.
    const loaded = await loadVerifiedModelManifest({
      modelPath: path,
      manifestPath: options.manifestPath,
      allowUnverified: options.allowUnverifiedManifest ??
        allowUnverifiedFromEnv(),
      expectedTask: "assist-marker",
      log: options.log,
    });
    const manifest = loaded.manifest;
    if (manifest) {
      // 1 class (v8 assist-only) and 2 classes (legacy kill+assist) are both
      // admitted; the attribute count follows from this number.
      assistOutputClasses(manifest, {
        modelPath: path,
        manifestPath: loaded.manifestPath,
      });
      if (manifest.input.channels !== 3) {
        throw new ModelManifestError(
          "unsupported_model_contract",
          `assist model ${path} declares ${manifest.input.channels} input ` +
            `channels; RGB preprocessing needs 3`,
          {
            modelPath: path,
            manifestPath: loaded.manifestPath,
            expected: "3",
            actual: String(manifest.input.channels),
          },
        );
      }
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
      manifest,
      options.confidence,
    );
  }

  /** Tensor input contract resolved from the verified manifest. */
  get input(): YoloInputSpec {
    return this.#input;
  }

  /** Decoded class count: 1 for the v8 export, 2 for the legacy artifact. */
  get classes(): number {
    return this.#classes;
  }

  /** Active decode threshold (`manifest.output.min_confidence` by default). */
  get confidence(): number {
    return this.#confidence;
  }

  /** Non-finite outputs observed so far; always zero in a healthy run. */
  get nonFiniteAlerts(): number {
    return this.#nonFiniteAlerts;
  }

  /** Run the model on one source RGB24 frame at the manifest resolution. */
  async detect(frame: YoloFrame): Promise<YoloDetection[]> {
    const params = letterboxParams(frame.width, frame.height, this.#input);
    const tensor = new this.#ort.Tensor(
      "float32",
      preprocessFrame(frame, this.#input),
      this.#input.layout === "nhwc"
        ? [1, this.#input.height, this.#input.width, 3]
        : [1, 3, this.#input.height, this.#input.width],
    );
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
    const data = first.data;
    if (!(data instanceof Float32Array) || dims.length !== 3) return [];

    // `decodeYoloOutput` fails fast on NaN / ±Infinity.  A v4 export once
    // produced all-NaN output and the old decoder silently returned zero
    // detections, which looked like `A = 0` in the evaluation report instead
    // of a broken model.  `[1, 4+classes, N]` is the documented layout;
    // `yolo-v8-anchors` and `auto` also accept `[1, N, 4+classes]` so a
    // transposed export cannot silently produce garbage.
    try {
      return decodeYoloOutput(data, dims, {
        classes: this.#classes,
        format: this.#format,
        modelId: this.#modelId,
        confidence: this.#confidence,
        inputWidth: this.#input.width,
        inputHeight: this.#input.height,
        padX: params.padX,
        padY: params.padY,
        contentWidth: params.resizedW,
        contentHeight: params.resizedH,
      });
    } catch (error) {
      if (error instanceof NonFiniteModelOutputError) {
        this.#nonFiniteAlerts++;
      }
      throw error;
    }
  }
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
  /** Same-badge dedupe window from the previous emit; `0` disables it. */
  dedupeWindowSeconds?: number;
  /** Same-badge radius as a fraction of the frame height. */
  dedupeRadiusPct?: number;
};

/** Default same-badge window: one badge life plus one analyzer frame. */
export const EPISODE_DEDUPE_SECONDS = 1.5;
/** Default same-badge radius as a fraction of the frame height (~18 px @360p). */
export const EPISODE_DEDUPE_RADIUS_PCT = 0.05;

type OpenEpisode = {
  /** Pipeline clock, reported on emit and paired with deaths. */
  startT: number;
  lastT: number;
  /** Playfield clock: gap, age and velocity. */
  startP: number;
  lastP: number;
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
 * Anchor of a badge that was just emitted: one per marker, so two interleaved
 * assists cannot overwrite each other.
 */
type EmittedCluster = {
  x: number;
  y: number;
  /** Playfield-clock time of the marker's last hit. */
  endP: number;
};

/** Analyzer frame aspect (640x360 marker crop by default). */
export const ANALYZER_FRAME_ASPECT = 16 / 9;

/**
 * Collapse per-frame detections into one episode per marker.
 *
 * Association uses a velocity prediction plus a still-position fallback; a
 * marker still visible after `maxAgeSeconds` is fixed UI and is dropped.
 *
 * A badge that flickers across `maxGapSeconds` starts a second episode at the
 * same place, and each one would spend a different enemy death (SpaceTB 13-48:
 * 9 events vs 7 truth).  Every emitted episode is therefore a dedupe anchor: a
 * new episode inside `dedupeWindowSeconds` and `dedupeRadiusPct` of it is
 * folded into the same cluster.
 *
 * Two clocks: gap/age/velocity use the *playfield* clock (an open map or death
 * cam freezes time), while the emitted `startT`/`endT` stay on the *pipeline*
 * clock because `enemy_death_gate` pairs them with raw `frame.t` deaths.
 * Shifting the event timestamps by the pause length (the old behaviour) moved
 * the ±1.5 s pairing window off the real death.
 */
export class AssistEpisodeTracker {
  #open: OpenEpisode[] = [];
  #pausedAt: number | null = null;
  #pausedTotal = 0;
  #maxGap: number;
  #maxAge: number;
  #linkPct: number;
  #minVotes: number;
  #dedupeWindow: number;
  #dedupePct: number;
  /** Recently emitted badges; re-detections near one are not a new assist. */
  #recentEmits: EmittedCluster[] = [];
  #deduped = 0;

  constructor(options: EpisodeTrackerOptions = {}) {
    this.#maxGap = options.maxGapSeconds ?? 1.0;
    this.#maxAge = options.maxAgeSeconds ?? 3.0;
    this.#linkPct = options.linkDistancePct ?? 0.09;
    this.#minVotes = options.minVotes ?? 2;
    this.#dedupeWindow = options.dedupeWindowSeconds ??
      EPISODE_DEDUPE_SECONDS;
    this.#dedupePct = options.dedupeRadiusPct ?? EPISODE_DEDUPE_RADIUS_PCT;
  }

  /** Episodes folded into a recent marker instead of being reported. */
  get deduped(): number {
    return this.#deduped;
  }

  reset(): void {
    this.#open = [];
    this.#pausedAt = null;
    this.#pausedTotal = 0;
    this.#recentEmits = [];
    this.#deduped = 0;
  }

  /** Drop every open episode (menu, result screen, session boundary). */
  suppress(): void {
    this.#open = [];
    this.#pausedAt = null;
    this.#recentEmits = [];
  }

  /** Freeze the clock while the playfield is hidden (open map, death cam). */
  pause(t: number): void {
    if (this.#pausedAt === null) this.#pausedAt = t;
  }

  /** Resume the playfield clock; the hidden interval is not counted as age. */
  resume(t: number): void {
    if (this.#pausedAt === null) return;
    this.#pausedTotal += Math.max(0, t - this.#pausedAt);
    this.#pausedAt = null;
  }

  /** Pipeline time minus every pause seen so far. */
  #clock(t: number): number {
    return (this.#pausedAt ?? t) - this.#pausedTotal;
  }

  /**
   * Drop dedupe anchors past the window (`0` disables the fold).  The horizon
   * exceeds it because the fold is decided when the successor goes stale, up
   * to `maxGap` after the last detection; see `#matchRecentEmit`.
   */
  #pruneEmits(now: number): void {
    if (this.#dedupeWindow <= 0) {
      this.#recentEmits = [];
      return;
    }
    const horizon = this.#dedupeWindow + this.#maxAge + this.#maxGap;
    this.#recentEmits = this.#recentEmits.filter((cluster) =>
      now - cluster.endP <= horizon
    );
  }

  /**
   * Nearest recently emitted badge this episode continues, if any.
   *
   * `x` is normalised by the width, so scaling it by `frameHeight` widened the
   * horizontal radius by the 16:9 aspect.  Linking keeps that legacy
   * convention on purpose: re-tuning it would move the AB baseline.
   */
  #matchRecentEmit(
    episode: OpenEpisode,
    frameHeight: number,
    frameWidth: number,
  ): EmittedCluster | null {
    if (this.#dedupeWindow <= 0) return null;
    const radius = Math.max(12, frameHeight * this.#dedupePct);
    let best: EmittedCluster | null = null;
    let bestDist = Infinity;
    for (const cluster of this.#recentEmits) {
      const gap = episode.startP - cluster.endP;
      if (gap < 0 || gap > this.#dedupeWindow) continue;
      const dist = Math.hypot(
        (episode.x - cluster.x) * frameWidth,
        (episode.y - cluster.y) * frameHeight,
      );
      if (dist > radius || dist >= bestDist) continue;
      best = cluster;
      bestDist = dist;
    }
    return best;
  }

  /**
   * Advance the tracker by one frame.
   *
   * Must tick on *every* playfield frame, including frames without a detection:
   * a marker only becomes an event once it goes stale.
   */
  update(
    t: number,
    detections: readonly YoloDetection[],
    frameHeight = 360,
    frameWidth = frameHeight * ANALYZER_FRAME_ASPECT,
  ): AssistEpisode[] {
    const now = this.#clock(t);
    this.#pruneEmits(now);
    const predicted = Math.max(10, frameHeight * this.#linkPct);
    const still = Math.max(16, frameHeight * this.#linkPct * 1.8);
    for (const detection of detections) {
      if (detection.label !== "assist") continue;
      let best: OpenEpisode | null = null;
      let bestDist = Infinity;
      for (const episode of this.#open) {
        const dt = now - episode.lastP;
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
          startP: now,
          lastP: now,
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
        const dt = Math.max(1e-3, now - best.lastP);
        best.vx = best.vx * 0.5 +
          ((detection.x - best.x) / dt) * 0.5;
        best.vy = best.vy * 0.5 +
          ((detection.y - best.y) / dt) * 0.5;
      }
      if (t !== best.lastT) best.frames++;
      best.lastT = t;
      best.lastP = now;
      best.x = detection.x;
      best.y = detection.y;
      best.assist++;
      best.score += detection.score;
    }

    const out: AssistEpisode[] = [];
    const keep: OpenEpisode[] = [];
    for (const episode of this.#open) {
      // Both bounds use the playfield clock.  `age` runs from the marker's own
      // last hit, not from "now": the emit happens one `maxGap` after it
      // disappears, so measuring from `now` dropped every badge older than
      // `maxAge - maxGap` (2.0 s with the defaults) as fixed UI.
      const stale = now - episode.lastP > this.#maxGap;
      const aged = episode.lastP - episode.startP > this.#maxAge;
      if (stale || aged) {
        // A marker continuously visible for `maxAge` is fixed UI: drop it.
        if (
          !episode.emitted && stale && !aged &&
          episode.frames >= 2 && episode.assist >= this.#minVotes
        ) {
          episode.emitted = true;
          // Same badge re-detected after a dropout: one marker, one event.
          // Anchors are per-marker, so an interleaved second badge keeps its
          // own window instead of being overwritten by the latest emit.
          const anchor = this.#matchRecentEmit(
            episode,
            frameHeight,
            frameWidth,
          );
          if (anchor) {
            this.#deduped++;
            // Slide the cluster so a long flicker stays one event.
            anchor.endP = episode.lastP;
            anchor.x = episode.x;
            anchor.y = episode.y;
            continue;
          }
          out.push({
            startT: episode.startT,
            endT: episode.lastT,
            x: episode.x,
            y: episode.y,
            votes: episode.assist,
            assistVotes: episode.assist,
            confidence: episode.assist ? episode.score / episode.assist : 0,
          });
          this.#recentEmits.push({
            x: episode.x,
            y: episode.y,
            endP: episode.lastP,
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
