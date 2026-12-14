import { assert, assertEquals, fail } from "../../dev_deps.ts";
import { join } from "node:path";
import {
  type AssistEpisode,
  AssistEpisodeTracker,
  assistOutputClasses,
  AssistYoloDetector,
  decodeYolo,
  decodeYoloOutput,
  DEFAULT_YOLO_INPUT,
  iou,
  letterboxToNchw,
  nonMaxSuppression,
  preprocessFrame,
  resolveAssistConfidence,
  YOLO_CONFIDENCE,
  YOLO_INPUT_H,
  YOLO_INPUT_W,
  YOLO_PAD_Y,
  type YoloDetection,
  type YoloInputSpec,
} from "./assist_yolo.ts";
import { EnemyDeathGate } from "./enemy_death_gate.ts";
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

function detection(
  partial: Partial<YoloDetection> = {},
): YoloDetection {
  return {
    label: "assist",
    score: 0.9,
    x: 0.5,
    y: 0.5,
    w: 0.05,
    h: 0.09,
    ...partial,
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

Deno.test("yolo episodes: one marker over four frames is one episode", () => {
  const tracker = new AssistEpisodeTracker();
  const out = [];
  for (let i = 0; i < 4; i++) {
    out.push(...tracker.update(10 + i * 0.2, [detection()], H));
  }
  out.push(...tracker.update(11.8, [], H));
  assertEquals(out.length, 1);
  assertEquals(out[0].votes, 4);
});

Deno.test("yolo episodes: a static badge never reports", () => {
  const tracker = new AssistEpisodeTracker();
  const out = [];
  for (let i = 0; i < 40; i++) {
    out.push(...tracker.update(20 + i * 0.2, [detection()], H));
  }
  assertEquals(out.length, 0);
});

Deno.test("yolo episodes: a pause freezes age but keeps pipeline timestamps", () => {
  const tracker = new AssistEpisodeTracker();
  tracker.update(30, [detection()], H);
  tracker.update(30.2, [detection()], H);
  tracker.pause(30.4);
  tracker.resume(33.4);
  // Without the pause the episode is 4.6 s old at t=34.6 and would be dropped
  // as static UI; on the playfield clock it is only 1.6 s old and ends normally.
  const out = tracker.update(34.6, [], H);
  assertEquals(out.length, 1);
  // The event stays on the pipeline clock: the death gate pairs it with raw
  // `frame.t` deaths, so shifting it by the pause length broke the ±1.5 s
  // window (D2).
  assertEquals(out[0].startT, 30);
  assertEquals(out[0].endT, 30.2);
});

Deno.test("yolo episodes: a badge visible for 2 s is an assist, not fixed UI", () => {
  // The emit happens one `maxGap` after the last hit, and the old age check ran
  // from "now", so any marker that lived >= maxAge - maxGap (3.0 - 1.0 = 2.0 s)
  // was dropped as a fixed UI element.  en1's third badge lived exactly 2.0 s.
  const tracker = new AssistEpisodeTracker();
  const out: AssistEpisode[] = [];
  for (let i = 0; i <= 10; i++) {
    out.push(...tracker.update(10 + i * 0.2, [detection()], H));
  }
  out.push(...tracker.update(13.2, [], H));
  assertEquals(out.length, 1);
  assertEquals(out[0].votes, 11);
});

Deno.test("assist clock: a paused marker still pairs with its real death time", () => {
  // D2: `enemy_death_gate` records deaths from raw `frame.t`, while the tracker
  // used to shift episode timestamps by the pause length.  After a 3 s death
  // cam the ±1.5 s pairing window no longer contained the death.
  const tracker = new AssistEpisodeTracker();
  const gate = new EnemyDeathGate();
  gate.updateSlots(30, ALIVE);
  tracker.update(30, [detection()], H);
  tracker.update(30.2, [detection()], H);
  tracker.pause(30.4);
  // The enemy dies at 30.6 while the playfield is hidden (death cam).
  gate.updateSlots(30.6, [false, true, true, true]);
  tracker.resume(33.4);
  const out = tracker.update(34.6, [], H);
  assertEquals(out.length, 1);
  assertEquals(gate.consumeAssist(out[0].startT, out[0].endT)?.slot, 0);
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

/**
 * The pipeline's decision loop without ONNX: the tracker proposes episodes,
 * the gate pairs them with enemy deaths after their ±1.5 s window closes.
 */
function runCausality(options: {
  steps: number;
  detections: (t: number) => YoloDetection[];
  slots: (t: number) => boolean[];
  kills: number[];
  tracker?: AssistEpisodeTracker;
}): AssistEpisode[] {
  const tracker = options.tracker ?? new AssistEpisodeTracker();
  const gate = new EnemyDeathGate();
  const pending: Array<{ episode: AssistEpisode; decideAt: number }> = [];
  const emitted: AssistEpisode[] = [];
  let killIndex = 0;
  for (let i = 0; i < options.steps; i++) {
    const t = Math.round((10 + i * 0.2) * 10) / 10;
    while (killIndex < options.kills.length && options.kills[killIndex] <= t) {
      gate.consumeKill(options.kills[killIndex]);
      killIndex++;
    }
    gate.updateSlots(t, options.slots(t));
    for (const episode of tracker.update(t, options.detections(t), H)) {
      pending.push({ episode, decideAt: episode.endT + 1.5 });
    }
    for (let p = pending.length - 1; p >= 0; p--) {
      if (pending[p].decideAt > t) continue;
      const { episode } = pending[p];
      if (gate.consumeAssist(episode.startT, episode.endT)) {
        emitted.push(episode);
      }
      pending.splice(p, 1);
    }
  }
  return emitted;
}

const ALIVE = [true, true, true, true];

Deno.test("causality: one death and one kill leave no assist", () => {
  const emitted = runCausality({
    steps: 40,
    detections: () => [detection()],
    slots: () => ALIVE,
    kills: [],
  });
  assertEquals(emitted.length, 0);
  // With the kill spending the only death, the marker has nothing to explain.
  const withKill = runCausality({
    steps: 40,
    detections: (t) => (t < 12 ? [detection()] : []),
    slots: (t) => (t >= 10.4 && t < 13 ? [false, true, true, true] : ALIVE),
    kills: [10.2],
  });
  assertEquals(withKill.length, 0);
});

Deno.test("causality: two deaths back one kill and one marker", () => {
  const emitted = runCausality({
    steps: 40,
    detections: (t) => (t >= 10.2 && t < 11.4 ? [detection()] : []),
    slots: (t) => t >= 10.4 && t < 13.2 ? [false, false, true, true] : ALIVE,
    kills: [10.2],
  });
  assertEquals(emitted.length, 1);
});

Deno.test("causality: a marker without any enemy death is rejected", () => {
  const emitted = runCausality({
    steps: 40,
    detections: (t) => (t >= 10.2 && t < 11.4 ? [detection()] : []),
    slots: () => ALIVE,
    kills: [],
  });
  assertEquals(emitted.length, 0);
});

Deno.test("yolo episodes: velocity prediction links a fast pan", () => {
  // The marker accelerates: 40 px, 40 px, 55 px, then 63 px per frame at 360p.
  // The last step is outside the 58 px still radius, so only the learned
  // velocity can link it (prediction residual ~20 px).  With the old
  // pixel/normalised unit mismatch the prediction was a frame-width off and
  // the episode split at the last step.
  const tracker = new AssistEpisodeTracker();
  const xs = [0.3, 0.411, 0.522, 0.675, 0.85];
  const out: AssistEpisode[] = [];
  for (let i = 0; i < xs.length; i++) {
    out.push(
      ...tracker.update(10 + i * 0.2, [detection({ x: xs[i], y: 0.5 })], H),
    );
  }
  out.push(...tracker.update(12.0, [], H));
  assertEquals(out.length, 1);
  assertEquals(out[0].votes, 5);
});

Deno.test("yolo episodes: a badge re-detected after a dropout is one event", () => {
  // Two hits, a 1.2 s detection dropout (> maxGap 1.0 s) and two more hits at
  // the same spot.  The second burst used to start a second episode, clear
  // minVotes and spend a second enemy death.
  const tracker = new AssistEpisodeTracker();
  const out: AssistEpisode[] = [];
  for (const t of [10, 10.2]) out.push(...tracker.update(t, [detection()], H));
  out.push(...tracker.update(11.4, [], H));
  assertEquals(out.length, 1);
  for (const t of [11.6, 11.8]) {
    out.push(...tracker.update(t, [detection()], H));
  }
  out.push(...tracker.update(13.0, [], H));
  assertEquals(out.length, 1);
  assertEquals(tracker.deduped, 1);
});

Deno.test("yolo episodes: a second badge elsewhere still reports", () => {
  const tracker = new AssistEpisodeTracker();
  const out: AssistEpisode[] = [];
  for (const t of [10, 10.2]) out.push(...tracker.update(t, [detection()], H));
  out.push(...tracker.update(11.4, [], H));
  for (const t of [11.6, 11.8]) {
    out.push(...tracker.update(t, [detection({ x: 0.2 })], H));
  }
  out.push(...tracker.update(13.0, [], H));
  assertEquals(out.length, 2);
  assertEquals(tracker.deduped, 0);
});

Deno.test("yolo episodes: two interleaved badges each keep their own anchor", () => {
  // Badge A alone in the frame, then both A and B, then both flicker and come
  // back.  A single `#lastEmit` anchor was overwritten by B, so A's return was
  // reported as a second assist (and B's return was then compared against A).
  const tracker = new AssistEpisodeTracker();
  const both = [detection({ x: 0.3 }), detection({ x: 0.7 })];
  const out: AssistEpisode[] = [];
  for (const t of [10, 10.2]) {
    out.push(...tracker.update(t, both, H));
  }
  out.push(...tracker.update(11.4, [], H));
  assertEquals(out.length, 2);
  for (const t of [11.6, 11.8]) {
    out.push(...tracker.update(t, both, H));
  }
  out.push(...tracker.update(13.0, [], H));
  assertEquals(out.length, 2);
  assertEquals(tracker.deduped, 2);
});

Deno.test("yolo episodes: the horizontal dedupe radius uses the frame width", () => {
  // `x` is normalised by width, so a 0.035 dx is 22.4 px on a 640x360 frame and
  // 12.6 px if it were scaled by the height.  The 18 px radius must not fold
  // this badge: scaling x by `frameHeight` used to widen it to 1.78x.
  const tracker = new AssistEpisodeTracker();
  const out: AssistEpisode[] = [];
  for (const t of [10, 10.2]) out.push(...tracker.update(t, [detection()], H));
  out.push(...tracker.update(11.4, [], H));
  for (const t of [11.6, 11.8]) {
    out.push(
      ...tracker.update(t, [detection({ x: 0.5 + 0.035 })], H),
    );
  }
  out.push(...tracker.update(13.0, [], H));
  assertEquals(out.length, 2);
  assertEquals(tracker.deduped, 0);
  // A vertical offset of the same normalised size is inside the radius, so the
  // fold still works and the fix only touched the horizontal axis.
  const vertical = new AssistEpisodeTracker();
  const vout: AssistEpisode[] = [];
  for (const t of [10, 10.2]) {
    vout.push(...vertical.update(t, [detection()], H));
  }
  vout.push(...vertical.update(11.4, [], H));
  for (const t of [11.6, 11.8]) {
    vout.push(...vertical.update(t, [detection({ y: 0.5 + 0.035 })], H));
  }
  vout.push(...vertical.update(13.0, [], H));
  assertEquals(vout.length, 1);
  assertEquals(vertical.deduped, 1);
});

Deno.test("yolo episodes: the same badge outside the dedupe window reports", () => {
  const tracker = new AssistEpisodeTracker();
  const out: AssistEpisode[] = [];
  for (const t of [10, 10.2]) out.push(...tracker.update(t, [detection()], H));
  out.push(...tracker.update(11.4, [], H));
  // 2.4 s after the first marker ended: a fresh assist, not a flicker.
  for (const t of [12.6, 12.8]) {
    out.push(...tracker.update(t, [detection()], H));
  }
  out.push(...tracker.update(14.0, [], H));
  assertEquals(out.length, 2);
  assertEquals(tracker.deduped, 0);
});

Deno.test("yolo episodes: dedupeWindowSeconds 0 restores one event per burst", () => {
  const tracker = new AssistEpisodeTracker({ dedupeWindowSeconds: 0 });
  const out: AssistEpisode[] = [];
  for (const t of [10, 10.2]) out.push(...tracker.update(t, [detection()], H));
  out.push(...tracker.update(11.4, [], H));
  for (const t of [11.6, 11.8]) {
    out.push(...tracker.update(t, [detection()], H));
  }
  out.push(...tracker.update(13.0, [], H));
  assertEquals(out.length, 2);
  assertEquals(tracker.deduped, 0);
});

Deno.test("yolo episodes: reset forgets the dedupe anchor", () => {
  const tracker = new AssistEpisodeTracker();
  for (const t of [10, 10.2]) tracker.update(t, [detection()], H);
  tracker.update(11.4, [], H);
  tracker.reset();
  const out: AssistEpisode[] = [];
  for (const t of [11.6, 11.8]) {
    out.push(...tracker.update(t, [detection()], H));
  }
  out.push(...tracker.update(13.0, [], H));
  assertEquals(out.length, 1);
  assertEquals(tracker.deduped, 0);
});

Deno.test("causality: one flickering badge spends one enemy death", () => {
  // Two enemies die at 10.4 and no kill is read, so a split marker would have
  // two deaths to spend.  The dedupe keeps it at one assist.
  const scenario = {
    steps: 70,
    detections: (t: number) =>
      (t >= 10.2 && t < 10.6) || (t >= 11.6 && t < 12.0) ? [detection()] : [],
    slots: (t: number) =>
      t >= 10.4 && t < 15 ? [false, false, true, true] : ALIVE,
    kills: [],
  };
  assertEquals(runCausality(scenario).length, 1);
  // The guard is the only thing that folds the two bursts: without it the
  // second burst spends the second death.
  assertEquals(
    runCausality({
      ...scenario,
      tracker: new AssistEpisodeTracker({ dedupeWindowSeconds: 0 }),
    }).length,
    2,
  );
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
