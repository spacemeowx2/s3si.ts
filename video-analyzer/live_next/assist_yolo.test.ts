import { assertEquals } from "../../dev_deps.ts";
import {
  type AssistEpisode,
  AssistEpisodeTracker,
  AssistYoloDetector,
  decodeYolo,
  iou,
  letterboxToNchw,
  nonMaxSuppression,
  YOLO_INPUT_H,
  YOLO_INPUT_W,
  YOLO_PAD_Y,
  type YoloDetection,
} from "./assist_yolo.ts";
import { EnemyDeathGate } from "./enemy_death_gate.ts";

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

/** Build a `[1, 6, N]` attribute-major tensor from `[cx,cy,w,h,kill,assist]`. */
function yoloTensor(rows: number[][]): Float32Array {
  const anchors = rows.length;
  const out = new Float32Array(anchors * 6);
  for (let attr = 0; attr < 6; attr++) {
    for (let i = 0; i < anchors; i++) {
      out[attr * anchors + i] = rows[i][attr];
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

Deno.test("yolo episodes: pause freezes the episode clock", () => {
  const tracker = new AssistEpisodeTracker();
  tracker.update(30, [detection()], H);
  tracker.update(30.2, [detection()], H);
  tracker.pause(30.4);
  tracker.resume(33.4);
  // Without the pause shift this would be 3 s old and dropped as static UI;
  // with it the episode is still fresh and ends normally.
  const out = tracker.update(34.6, [], H);
  assertEquals(out.length, 1);
  assertEquals(Math.round(out[0].startT * 10) / 10, 33);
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

/**
 * The pipeline's decision loop without ONNX: the tracker proposes episodes,
 * the gate pairs them with enemy deaths after their ±1.5 s window closes.
 */
function runCausality(options: {
  steps: number;
  detections: (t: number) => YoloDetection[];
  slots: (t: number) => boolean[];
  kills: number[];
}): AssistEpisode[] {
  const tracker = new AssistEpisodeTracker();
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
