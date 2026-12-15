import { assert, assertEquals, fail } from "../../dev_deps.ts";
import { join } from "node:path";
import {
  assistOutputClasses,
  AssistYoloDetector,
  decodeYolo,
  decodeYoloOutput,
  DEFAULT_YOLO_INPUT,
  iou,
  letterboxParams,
  letterboxToNchw,
  nonMaxSuppression,
  preprocessFrame,
  preprocessFrameInto,
  resolveAssistConfidence,
  YOLO_CONFIDENCE,
  YOLO_INPUT_H,
  YOLO_INPUT_W,
  YOLO_PAD_Y,
  type YoloDetection,
  type YoloInputSpec,
} from "./assist_yolo.ts";
import { normX, normY } from "./domain_types.ts";
import {
  fileSha256,
  manifestPathForModel,
  ModelManifestError,
  NonFiniteModelOutputError,
  yoloOutputAttributes,
} from "./model_manifest.ts";

const W = 640;
const H = 360;

function blank(): Uint8Array {
  const data = new Uint8Array(W * H * 3);
  for (let i = 0; i < data.length; i += 3) {
    data[i] = 10;
    data[i + 1] = 20;
    data[i + 2] = 30;
  }
  return data;
}

function frame(data: Uint8Array) {
  return { data, width: W, height: H };
}

/**
 * Build an attribute-major `[4 + classes, N]` tensor from per-anchor rows.
 * Row order is `cx, cy, w, h, score_0[, score_1]`; the default is the legacy
 * two-class contract.
 */
function yoloTensor(rows: number[][], classes = 2): Float32Array {
  const anchors = rows.length;
  const attrs = yoloOutputAttributes(classes);
  const out = new Float32Array(anchors * attrs);
  for (let attr = 0; attr < attrs; attr++) {
    for (let i = 0; i < anchors; i++) {
      out[attr * anchors + i] = rows[i][attr];
    }
  }
  return out;
}

/** Build the transposed `[N, 4 + classes]` (`yolo-v8-anchors`) layout. */
function yoloAnchorsTensor(rows: number[][]): Float32Array {
  const anchors = rows.length;
  const attrs = rows[0].length;
  const out = new Float32Array(anchors * attrs);
  for (let i = 0; i < anchors; i++) {
    for (let attr = 0; attr < attrs; attr++) {
      out[i * attrs + attr] = rows[i][attr];
    }
  }
  return out;
}

/** A detection literal; the coordinates are branded here, not at the caller. */
function detection(
  partial: Omit<Partial<YoloDetection>, "x" | "y"> & {
    x?: number;
    y?: number;
  } = {},
): YoloDetection {
  const { x, y, ...rest } = partial;
  return {
    label: "assist",
    score: 0.9,
    w: 0.05,
    h: 0.09,
    ...rest,
    x: normX(x ?? 0.5),
    y: normY(y ?? 0.5),
  };
}

Deno.test("yolo letterbox: 12 px pad, RGB planes, 0..1", () => {
  const data = blank();
  // Red pixel at the source origin and a green pixel at the source bottom
  // right corner, so both planes and the vertical offset are exercised.
  data[0] = 255;
  data[1] = 0;
  data[2] = 0;
  const last = ((H - 1) * W + (W - 1)) * 3;
  data[last] = 0;
  data[last + 1] = 255;
  data[last + 2] = 0;
  const tensor = letterboxToNchw(frame(data));
  assertEquals(tensor.length, 3 * YOLO_INPUT_W * YOLO_INPUT_H);

  const plane = YOLO_INPUT_W * YOLO_INPUT_H;
  const at = (c: number, x: number, y: number) =>
    tensor[c * plane + y * YOLO_INPUT_W + x];

  // Row 0..11 is the top pad: all three planes must stay black.
  for (let y = 0; y < YOLO_PAD_Y; y++) {
    assertEquals(at(0, 0, y), 0);
    assertEquals(at(1, 0, y), 0);
    assertEquals(at(2, 0, y), 0);
  }
  // Source row 0 lands on input row 12.
  assertEquals(at(0, 0, YOLO_PAD_Y), 1);
  assertEquals(at(1, 0, YOLO_PAD_Y), 0);
  // Normalisation: 10/255, not 10.
  assertEquals(Math.round(at(0, 1, YOLO_PAD_Y) * 255), 10);
  // Bottom pad is black too.
  assertEquals(at(1, W - 1, YOLO_INPUT_H - 1), 0);
  // Source bottom-right green pixel maps to the last content row.
  assertEquals(at(1, W - 1, YOLO_INPUT_H - YOLO_PAD_Y - 1), 1);
});

Deno.test("yolo decode: [1,6,N] boxes map back through the pad", () => {
  const output = yoloTensor([
    // Centre of the letterboxed image -> centre of the original frame.
    [320, 192, 32, 32, 0.1, 0.9],
    // Upper-left area, classified as a direct kill.
    [100, 100, 20, 20, 0.8, 0.1],
    // Below the confidence floor.
    [400, 200, 16, 16, 0.05, 0.1],
  ]);
  const hits = decodeYolo(output, 3);
  assertEquals(hits.length, 2);
  const assist = hits.find((hit) => hit.label === "assist");
  const kill = hits.find((hit) => hit.label === "kill");
  assertEquals(assist?.x, 0.5);
  assertEquals(assist?.y, 0.5);
  assertEquals(Math.round((assist?.w ?? 0) * 1000) / 1000, 0.05);
  assertEquals(kill?.label, "kill");
});

Deno.test("yolo decode: anchors in the letterbox pad are dropped", () => {
  const output = yoloTensor([
    // cy = 4 is inside the 12 px top pad.
    [320, 4, 20, 20, 0.1, 0.9],
  ]);
  assertEquals(decodeYolo(output, 1), []);
});

Deno.test("yolo nms: overlapping same-class boxes collapse, classes do not", () => {
  const a = detection({ score: 0.9 });
  const b = detection({ score: 0.8, x: 0.505 });
  const c = detection({ score: 0.7, label: "kill" });
  assertEquals(Math.round(iou(a, b) * 100) / 100 > 0.45, true);
  assertEquals(nonMaxSuppression([a, b]).length, 1);
  assertEquals(nonMaxSuppression([a, c]).length, 2);
});

Deno.test("yolo detector: a missing model degrades instead of throwing", async () => {
  const lines: string[] = [];
  const detector = await AssistYoloDetector.create({
    modelPath: "/tmp/s3si-no-such-assist-model.onnx",
    log: (line) => lines.push(line),
  });
  assertEquals(detector, null);
  assertEquals(lines.length, 1);
  assertEquals(lines[0].includes("assist detection is disabled"), true);
});

Deno.test("yolo detector: a present ONNX without a manifest is refused", async () => {
  const dir = await Deno.makeTempDir({ prefix: "assist-manifest-" });
  try {
    const modelPath = join(dir, "assist-yolo.onnx");
    await Deno.writeTextFile(modelPath, "not a real onnx export");
    try {
      await AssistYoloDetector.create({ modelPath });
    } catch (error) {
      assertEquals(error instanceof ModelManifestError, true);
      if (error instanceof ModelManifestError) {
        assertEquals(error.code, "manifest_missing");
      }
      return;
    }
    throw new Error("expected the detector to refuse an unmanifested model");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("yolo preprocess: 640x360 upscales to the manifest 960x576", () => {
  const data = blank();
  data[0] = 255;
  data[1] = 0;
  data[2] = 0;
  const last = ((H - 1) * W + (W - 1)) * 3;
  data[last] = 0;
  data[last + 1] = 255;
  data[last + 2] = 0;
  const spec: YoloInputSpec = {
    width: 960,
    height: 576,
    layout: "nchw",
    colorSpace: "rgb",
    normalize: { scale: 1 / 255, mean: [0, 0, 0], std: [1, 1, 1] },
  };
  const tensor = preprocessFrame(frame(data), spec);
  assertEquals(tensor.length, 3 * 960 * 576);
  const plane = 960 * 576;
  const at = (c: number, x: number, y: number) =>
    tensor[c * plane + y * 960 + x];

  // 640x360 into 960x576 is a 1.5x scale => 540 px of content, 18 px pad.
  for (let y = 0; y < 18; y++) {
    assertEquals(at(0, 0, y), 0);
    assertEquals(at(1, 0, y), 0);
    assertEquals(at(2, 0, y), 0);
  }
  assertEquals(at(0, 0, 18) > 0.99, true);
  // The content bottom row keeps the source's bottom-right green pixel.
  assertEquals(at(1, 959, 18 + 540 - 1) > 0.99, true);
  // Below the content box is padding again.
  assertEquals(at(1, 0, 575), 0);
});

Deno.test("yolo preprocess: NHWC and BGR follow the manifest", () => {
  const data = blank();
  // Pure blue at the source origin.
  data[0] = 0;
  data[1] = 0;
  data[2] = 255;
  const spec: YoloInputSpec = {
    width: 960,
    height: 576,
    layout: "nhwc",
    colorSpace: "bgr",
    normalize: { scale: 1 / 255, mean: [0, 0, 0], std: [1, 1, 1] },
  };
  const tensor = preprocessFrame(frame(data), spec);
  const index = (18 * 960 + 0) * 3;
  assertEquals(tensor[index] > 0.99, true);
  assertEquals(tensor[index + 1], 0);
  assertEquals(tensor[index + 2], 0);
});

Deno.test("yolo decode: boxes map through the 960x576 letterbox", () => {
  const output = yoloTensor([
    [480, 288, 48, 48, 0.1, 0.9],
  ]);
  const hits = decodeYolo(output, 1, {
    inputWidth: 960,
    inputHeight: 576,
    padX: 0,
    padY: 18,
    contentWidth: 960,
    contentHeight: 540,
  });
  assertEquals(hits.length, 1);
  assertEquals(hits[0].x, 0.5);
  assertEquals(hits[0].y, 0.5);
  assertEquals(Math.round(hits[0].w * 1000) / 1000, 0.05);
  assertEquals(Math.round(hits[0].h * 1000) / 1000, 0.089);
});

Deno.test("yolo decode: single-class v8 [1,5,N] decodes at the 960x576 letterbox", () => {
  // SpaceTB YOLO v8: one `assist_marker` channel, 960x576 input, 0.45 gate.
  const output = yoloTensor([
    [480, 288, 48, 48, 0.9],
    [480, 288, 48, 48, 0.44],
  ], 1);
  const options = {
    classes: 1,
    format: "yolo-v8-attributes" as const,
    confidence: 0.45,
    inputWidth: 960,
    inputHeight: 576,
    padX: 0,
    padY: 18,
    contentWidth: 960,
    contentHeight: 540,
  };
  const hits = decodeYoloOutput(output, [1, 5, 2], options);
  // The 0.44 anchor sits below the manifest gate; only the 0.9 box survives.
  assertEquals(hits.length, 1);
  assertEquals(hits[0].label, "assist");
  // Float32 scores round-trip as 0.8999999761581421.
  assertEquals(Math.round(hits[0].score * 1000) / 1000, 0.9);
  assertEquals(hits[0].x, 0.5);
  assertEquals(hits[0].y, 0.5);
  assertEquals(Math.round(hits[0].w * 1000) / 1000, 0.05);
  assertEquals(Math.round(hits[0].h * 1000) / 1000, 0.089);
});

Deno.test("yolo decode: single-class attributes and anchors layouts agree", () => {
  const rows = [
    [480, 288, 48, 48, 0.9],
    [200, 150, 24, 24, 0.72],
  ];
  const options = {
    classes: 1,
    confidence: 0.45,
    inputWidth: 960,
    inputHeight: 576,
    padX: 0,
    padY: 18,
    contentWidth: 960,
    contentHeight: 540,
  };
  const attributes = decodeYoloOutput(yoloTensor(rows, 1), [1, 5, 2], {
    ...options,
    format: "yolo-v8-attributes",
  });
  const anchors = decodeYoloOutput(yoloAnchorsTensor(rows), [1, 2, 5], {
    ...options,
    format: "yolo-v8-anchors",
  });
  assertEquals(attributes.length, 2);
  assertEquals(anchors, attributes);
  // `auto` must infer the orientation from `4 + classes`, not from a fixed 6.
  assertEquals(
    decodeYoloOutput(yoloAnchorsTensor(rows), [1, 2, 5], {
      ...options,
      format: "auto",
    }),
    attributes,
  );
});

Deno.test("yolo decode: single-class NMS collapses overlapping anchors", () => {
  const output = yoloTensor([
    [480, 288, 48, 48, 0.9],
    [482, 289, 48, 48, 0.8],
    // A different box, far to the left: kept.
    [100, 200, 24, 24, 0.7],
  ], 1);
  const hits = decodeYolo(output, 3, { classes: 1 });
  assertEquals(hits.length, 2);
  assertEquals(Math.round(hits[0].score * 1000) / 1000, 0.9);
});

Deno.test("yolo decode: two-class and single-class strides stay distinct", () => {
  // The same anchor read as the wrong contract must not decode: 5 attributes
  // is not 6, so a legacy reader cannot silently mis-stride a v8 export.
  const single = yoloTensor([[320, 192, 32, 32, 0.9]], 1);
  assertEquals(decodeYolo(single, 1, { classes: 2 }), []);
  assertEquals(decodeYolo(single, 1, { classes: 1 }).length, 1);
  const legacy = yoloTensor([[320, 192, 32, 32, 0.1, 0.9]]);
  assertEquals(decodeYolo(legacy, 1, { classes: 1 }).length, 0);
  assertEquals(decodeYolo(legacy, 1, { classes: 2 })[0].label, "assist");
});

Deno.test("yolo decode: single-class anchors inside the pad are dropped", () => {
  const output = yoloTensor([[480, 10, 20, 20, 0.9]], 1);
  assertEquals(
    decodeYoloOutput(output, [1, 5, 1], {
      classes: 1,
      inputWidth: 960,
      inputHeight: 576,
      padX: 0,
      padY: 18,
      contentWidth: 960,
      contentHeight: 540,
    }),
    [],
  );
});

Deno.test("yolo decode: a NaN single-class tensor fails fast", () => {
  const output = yoloTensor([[480, 288, 48, 48, 0.9]], 1);
  output[4] = Number.NaN;
  try {
    decodeYoloOutput(output, [1, 5, 1], {
      classes: 1,
      modelId: "assist-yolo-v8",
    });
    fail("expected NonFiniteModelOutputError");
  } catch (error) {
    assert(error instanceof NonFiniteModelOutputError, `got ${error}`);
    assertEquals(error.modelId, "assist-yolo-v8");
    assertEquals(error.nonFinite, 1);
    assertEquals(error.firstIndex, 4);
  }
});

Deno.test("yolo manifest: 1 and 2 classes are admitted, 3 is refused", () => {
  const output = (classes: number) => ({
    output: {
      format: "yolo-v8-attributes" as const,
      classes,
      min_confidence: 0.45,
      finite_smoke_passed: true,
    },
  });
  assertEquals(assistOutputClasses(output(1)), 1);
  assertEquals(assistOutputClasses(output(2)), 2);
  try {
    assistOutputClasses(output(3));
    fail("expected unsupported_model_contract");
  } catch (error) {
    assert(error instanceof ModelManifestError, `got ${error}`);
    assertEquals(error.code, "unsupported_model_contract");
    assertEquals(error.details.expected, "1|2");
    assertEquals(error.details.actual, "3");
  }
});

Deno.test("yolo confidence: the manifest gate wins, a caller override wins over it", () => {
  const manifest = {
    output: {
      format: "yolo-v8-attributes" as const,
      classes: 1,
      min_confidence: 0.45,
      finite_smoke_passed: true,
    },
  };
  assertEquals(resolveAssistConfidence(manifest), 0.45);
  assertEquals(resolveAssistConfidence(manifest, 0.3), 0.3);
  // No manifest (dev-only load) keeps the legacy default.
  assertEquals(resolveAssistConfidence(null), YOLO_CONFIDENCE);
});

Deno.test("yolo preprocess: the legacy 640x384 default is unchanged", () => {
  const data = blank();
  data[0] = 255;
  const tensor = preprocessFrame(frame(data), DEFAULT_YOLO_INPUT);
  assertEquals(letterboxToNchw(frame(data)).length, tensor.length);
  const plane = YOLO_INPUT_W * YOLO_INPUT_H;
  assertEquals(tensor[YOLO_PAD_Y * YOLO_INPUT_W] > 0.99, true);
  assertEquals(
    Math.round(tensor[plane + YOLO_PAD_Y * YOLO_INPUT_W] * 255),
    20,
  );
  assertEquals(
    Math.round(tensor[2 * plane + YOLO_PAD_Y * YOLO_INPUT_W] * 255),
    30,
  );
  assertEquals(tensor[0], 0);
});

/** Reference unoptimized bilinear letterbox to lock exact numerical parity. */
function referencePreprocess(
  src: { data: Uint8Array; width: number; height: number },
  spec: YoloInputSpec,
): Float32Array {
  const params = letterboxParams(src.width, src.height, spec);
  const plane = spec.width * spec.height;
  const out = new Float32Array(plane * 3);
  const channels = spec.colorSpace === "bgr" ? [2, 1, 0] : [0, 1, 2];
  const { scale, mean, std } = spec.normalize;
  for (let y = 0; y < params.resizedH; y++) {
    const sourceY = (y + 0.5) / params.scaleY - 0.5;
    const y0 = Math.max(0, Math.min(src.height - 1, Math.floor(sourceY)));
    const y1 = Math.min(src.height - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sourceY - y0));
    const row = (y + params.padY) * spec.width;
    for (let x = 0; x < params.resizedW; x++) {
      const sourceX = (x + 0.5) / params.scaleX - 0.5;
      const x0 = Math.max(0, Math.min(src.width - 1, Math.floor(sourceX)));
      const x1 = Math.min(src.width - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sourceX - x0));
      const i00 = (y0 * src.width + x0) * 3;
      const i10 = (y0 * src.width + x1) * 3;
      const i01 = (y1 * src.width + x0) * 3;
      const i11 = (y1 * src.width + x1) * 3;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      const p = row + x + params.padX;
      for (let c = 0; c < 3; c++) {
        const ch = channels[c];
        const raw = src.data[i00 + ch] * w00 +
          src.data[i10 + ch] * w10 +
          src.data[i01 + ch] * w01 +
          src.data[i11 + ch] * w11;
        const value = (raw * scale - mean[c]) / std[c];
        if (spec.layout === "nhwc") out[p * 3 + c] = value;
        else out[c * plane + p] = value;
      }
    }
  }
  return out;
}

Deno.test("yolo preprocess: fast precomputed path matches reference across layouts", () => {
  const sw = 16;
  const sh = 9;
  const data = new Uint8Array(sw * sh * 3);
  for (let i = 0; i < data.length; i++) data[i] = (i * 53 + 17) & 255;
  const input = { data, width: sw, height: sh };

  const specs: YoloInputSpec[] = [
    // Identity scale (padY only)
    {
      width: 16,
      height: 12,
      layout: "nchw",
      colorSpace: "rgb",
      normalize: { scale: 1 / 255, mean: [0, 0, 0], std: [1, 1, 1] },
    },
    {
      width: 16,
      height: 12,
      layout: "nhwc",
      colorSpace: "bgr",
      normalize: {
        scale: 1 / 255,
        mean: [0.485, 0.456, 0.406],
        std: [0.229, 0.224, 0.225],
      },
    },
    // 1.5x upscale (same aspect ratio as 640x360 -> 960x576)
    {
      width: 24,
      height: 16,
      layout: "nchw",
      colorSpace: "rgb",
      normalize: { scale: 1 / 255, mean: [0, 0, 0], std: [1, 1, 1] },
    },
    {
      width: 24,
      height: 16,
      layout: "nhwc",
      colorSpace: "bgr",
      normalize: {
        scale: 1 / 255,
        mean: [0.1, 0.2, 0.3],
        std: [0.5, 0.5, 0.5],
      },
    },
  ];

  for (const spec of specs) {
    const expected = referencePreprocess(input, spec);
    const actual = preprocessFrame(input, spec);
    assertEquals(actual.length, expected.length);
    let maxDiff = 0;
    for (let i = 0; i < expected.length; i++) {
      maxDiff = Math.max(maxDiff, Math.abs(actual[i] - expected[i]));
    }
    assert(
      maxDiff <= 1e-6,
      `spec ${spec.width}x${spec.height} ${spec.layout} ${spec.colorSpace} maxDiff=${maxDiff}`,
    );

    // Reusing an output buffer keeps letterbox padding zero and matches.
    const reused = new Float32Array(spec.width * spec.height * 3);
    preprocessFrameInto(input, spec, reused);
    preprocessFrameInto(input, spec, reused);
    assertEquals(reused, actual);
  }
});

const SHA_TRAIN = "b".repeat(64);
const SHA_EVAL = "c".repeat(64);

/** A structurally valid, admissible single/two-class v8 manifest. */
function manifestJson(
  onnxSha256: string,
  classes: number,
  task = "assist-marker",
) {
  return {
    schema_version: 1,
    model_id: `assist-yolo-v8-c${classes}`,
    task,
    onnx_sha256: onnxSha256,
    input: {
      width: 960,
      height: 576,
      channels: 3,
      layout: "nchw",
      color_space: "rgb",
      normalize: { scale: 1 / 255, mean: [0, 0, 0], std: [1, 1, 1] },
    },
    output: {
      format: "yolo-v8-attributes",
      classes,
      min_confidence: 0.45,
      finite_smoke_passed: true,
    },
    audit: {
      gate_version: 1,
      train_video_ids_hash: SHA_TRAIN,
      eval_video_ids_hash: SHA_EVAL,
      zero_leakage: true,
      split_strategy: "recording-holdout",
      holdout_precision: 0.972,
      holdout_recall: 1,
      audit_passed: true,
    },
  };
}

/** Write fake ONNX bytes plus a manifest that pins their SHA-256. */
async function withManifestedModel(
  classes: number,
  fn: (modelPath: string) => Promise<void>,
  task = "assist-marker",
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "assist-v8-" });
  try {
    const modelPath = join(dir, "assist-yolo.onnx");
    await Deno.writeTextFile(modelPath, `fake-onnx-classes-${classes}`);
    const sha = await fileSha256(modelPath);
    await Deno.writeTextFile(
      manifestPathForModel(modelPath),
      JSON.stringify(manifestJson(sha, classes, task), null, 2),
    );
    await fn(modelPath);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
}

Deno.test("yolo detector: a 3-class manifest is refused before ONNX loads", async () => {
  await withManifestedModel(3, async (modelPath) => {
    try {
      await AssistYoloDetector.create({ modelPath });
      fail("expected unsupported_model_contract");
    } catch (error) {
      assert(error instanceof ModelManifestError, `got ${error}`);
      assertEquals(error.code, "unsupported_model_contract");
      assertEquals(error.details.expected, "1|2");
    }
  });
});

Deno.test("yolo detector: the export's `assist_marker` task id is admitted", async () => {
  // SpaceTB's manifest names the task after the class (`assist_marker`) while
  // the detector asks for `assist-marker`; punctuation must not reject a valid
  // artifact.
  await withManifestedModel(1, async (modelPath) => {
    let failure: unknown = null;
    try {
      await AssistYoloDetector.create({ modelPath });
    } catch (error) {
      failure = error;
    }
    assert(failure !== null, "fake ONNX bytes must not open a session");
    assertEquals(
      failure instanceof ModelManifestError &&
        failure.code === "unsupported_model_contract",
      false,
    );
  }, "assist_marker");
});

Deno.test("yolo detector: a 1-class manifest passes the contract gate", async () => {
  await withManifestedModel(1, async (modelPath) => {
    let failure: unknown = null;
    try {
      await AssistYoloDetector.create({ modelPath });
    } catch (error) {
      failure = error;
    }
    // The fake bytes cannot open a session, but the manifest contract itself
    // must not be what rejects a single-class v8 export.
    assert(failure !== null, "fake ONNX bytes must not open a session");
    assertEquals(
      failure instanceof ModelManifestError &&
        failure.code === "unsupported_model_contract",
      false,
    );
  });
});
