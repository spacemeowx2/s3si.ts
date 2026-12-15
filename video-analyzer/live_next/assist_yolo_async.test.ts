import { assert, assertEquals, fail } from "../../dev_deps.ts";
import { join } from "node:path";
import {
  type AssistMetadata,
  type AssistWorkerRequest,
  type AssistWorkerResponse,
  type AssistWorkerTransport,
  AsyncAssistRunner,
  deserializeWorkerError,
  MAX_ASYNC_ASSIST_LAG_SEC,
  serializeWorkerError,
} from "./assist_yolo_async.ts";
import { DEFAULT_YOLO_INPUT, type YoloDetection } from "./assist_yolo.ts";
import { AssistEventMachine } from "./assist_events.ts";
import {
  frameSize,
  normX,
  normY,
  playfieldSec,
  secondsBetween,
  wallSec,
} from "./domain_types.ts";
import { PlayfieldClock } from "./playfield_clock.ts";
import {
  fileSha256,
  manifestPathForModel,
  ModelManifestError,
  NonFiniteModelOutputError,
} from "./model_manifest.ts";
import { TwoStageGate } from "./two_stage_gate.ts";

class FakeWorkerTransport implements AssistWorkerTransport {
  onmessage: ((event: { data: AssistWorkerResponse }) => void) | null = null;
  onerror: ((event: { message?: string; error?: unknown }) => void) | null =
    null;
  posted: AssistWorkerRequest[] = [];
  terminated = false;

  postMessage(message: AssistWorkerRequest): void {
    this.posted.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(data: AssistWorkerResponse): void {
    this.onmessage?.({ data });
  }

  crash(message: string): void {
    this.onerror?.({ message });
  }
}

const META: AssistMetadata = {
  modelId: "assist-yolo-v8",
  input: {
    ...DEFAULT_YOLO_INPUT,
    width: 960,
    height: 576,
  },
  classes: 1,
  confidence: 0.45,
  modelSha256: "a".repeat(64),
  threads: 1,
};

function dummyFrame() {
  return { data: new Uint8Array(4 * 4 * 3), width: 4, height: 4 };
}

function assistBox(x = 0.5, y = 0.5, score = 0.9): YoloDetection {
  return {
    label: "assist",
    score,
    x: normX(x),
    y: normY(y),
    w: 0.05,
    h: 0.09,
  };
}

Deno.test("async assist: single-flight drops overlapping submits until worker replies", () => {
  const transport = new FakeWorkerTransport();
  const runner = AsyncAssistRunner.fromTransport(transport, META);

  assertEquals(runner.busy, false);
  assertEquals(
    runner.submit(dummyFrame(), {
      generation: 1,
      frameT: 1.0,
      playfieldT: playfieldSec(1.0),
    }),
    true,
  );
  assertEquals(runner.busy, true);
  assertEquals(transport.posted.length, 1);

  // While in flight, another submit is dropped immediately (no queue backlog).
  assertEquals(
    runner.submit(dummyFrame(), {
      generation: 1,
      frameT: 1.2,
      playfieldT: playfieldSec(1.2),
    }),
    false,
  );
  assertEquals(transport.posted.length, 1);
  assertEquals(runner.takeResult(1), null);

  const req = transport.posted[0];
  assert(req.type === "detect");
  transport.emit({
    type: "detect_ok",
    id: req.id,
    generation: 1,
    frameT: 1.0,
    playfieldT: playfieldSec(1.0),
    detections: [assistBox()],
    workerMs: 42.5,
  });

  assertEquals(runner.busy, false);
  assertEquals(runner.lastWorkerMs, 42.5);
  const res = runner.takeResult(1);
  assert(res !== null);
  assertEquals(res.detections.length, 1);
  assertEquals(res.frameT, 1.0);
  assertEquals(runner.takeResult(1), null);

  // Now idle: next frame is accepted.
  assertEquals(
    runner.submit(dummyFrame(), {
      generation: 1,
      frameT: 1.3,
      playfieldT: playfieldSec(1.3),
    }),
    true,
  );
  assertEquals(transport.posted.length, 2);
  runner.dispose();
  assertEquals(transport.terminated, true);
});

Deno.test("async assist: battle reset discards in-flight and completed results from prior battle", () => {
  const transport = new FakeWorkerTransport();
  const runner = AsyncAssistRunner.fromTransport(transport, META);

  runner.submit(dummyFrame(), {
    generation: 1,
    frameT: 10.0,
    playfieldT: playfieldSec(10.0),
  });
  // New battle starts while generation 1 is still executing in the worker.
  runner.reset(2);

  const req = transport.posted[0];
  assert(req.type === "detect");
  transport.emit({
    type: "detect_ok",
    id: req.id,
    generation: 1,
    frameT: 10.0,
    playfieldT: playfieldSec(10.0),
    detections: [assistBox()],
    workerMs: 180,
  });

  assertEquals(runner.busy, false);
  assertEquals(runner.takeResult(2), null);
  assertEquals(runner.takeResult(1), null);

  // Completed result for generation 2 is discarded on `discardCompleted()`.
  runner.submit(dummyFrame(), {
    generation: 2,
    frameT: 11.0,
    playfieldT: playfieldSec(11.0),
  });
  const req2 = transport.posted[1];
  assert(req2.type === "detect");
  transport.emit({
    type: "detect_ok",
    id: req2.id,
    generation: 2,
    frameT: 11.0,
    playfieldT: playfieldSec(11.0),
    detections: [assistBox()],
    workerMs: 50,
  });
  runner.discardCompleted();
  assertEquals(runner.takeResult(2), null);
  runner.dispose();
});

Deno.test("async assist: NonFiniteModelOutputError and ModelManifestError round-trip faithfully", () => {
  const manifestErr = new ModelManifestError(
    "unsupported_model_contract",
    "bad classes",
    { expected: "1|2", actual: "3" },
  );
  const restoredManifest = deserializeWorkerError(
    serializeWorkerError(manifestErr),
  );
  assert(restoredManifest instanceof ModelManifestError);
  assertEquals(restoredManifest.code, "unsupported_model_contract");
  assertEquals(restoredManifest.details.actual, "3");

  const transport = new FakeWorkerTransport();
  const runner = AsyncAssistRunner.fromTransport(transport, META);
  runner.submit(dummyFrame(), {
    generation: 1,
    frameT: 2.0,
    playfieldT: playfieldSec(2.0),
  });
  const req = transport.posted[0];
  assert(req.type === "detect");
  const nf = new NonFiniteModelOutputError("assist-yolo-v8", {
    finite: false,
    total: 50,
    nonFinite: 3,
    firstIndex: 4,
  });
  transport.emit({
    type: "detect_err",
    id: req.id,
    generation: 1,
    frameT: 2.0,
    playfieldT: playfieldSec(2.0),
    error: serializeWorkerError(nf),
  });
  const res = runner.takeResult(1);
  assert(res?.nonFiniteError instanceof NonFiniteModelOutputError);
  assertEquals(res.nonFiniteError.modelId, "assist-yolo-v8");
  assertEquals(res.nonFiniteError.nonFinite, 3);
  assertEquals(res.nonFiniteError.firstIndex, 4);
  runner.dispose();
});

Deno.test("async assist: worker crash logs once and disables further submits", () => {
  const logs: string[] = [];
  const transport = new FakeWorkerTransport();
  const runner = AsyncAssistRunner.fromTransport(
    transport,
    META,
    (line) => logs.push(line),
  );

  runner.submit(dummyFrame(), {
    generation: 1,
    frameT: 1.0,
    playfieldT: playfieldSec(1.0),
  });
  transport.crash("native segfault");
  assertEquals(runner.busy, false);
  assertEquals(transport.terminated, true);
  assertEquals(logs.length, 1);
  assert(logs[0].includes("native segfault"));
  assertEquals(
    runner.submit(dummyFrame(), {
      generation: 1,
      frameT: 1.5,
      playfieldT: playfieldSec(1.5),
    }),
    false,
  );
});

Deno.test("async assist: missing model returns null without spawning a worker", async () => {
  const logs: string[] = [];
  const runner = await AsyncAssistRunner.create({
    modelPath: "/tmp/s3si-no-such-async-assist-model.onnx",
    log: (line) => logs.push(line),
  });
  assertEquals(runner, null);
  assertEquals(logs.length, 1);
  assert(logs[0].includes("assist detection is disabled"));
});

Deno.test("async assist: real worker refuses unmanifested model with ModelManifestError", async () => {
  const dir = await Deno.makeTempDir({ prefix: "assist-worker-manifest-" });
  try {
    const modelPath = join(dir, "assist-yolo.onnx");
    await Deno.writeTextFile(modelPath, "not a real onnx");
    try {
      await AsyncAssistRunner.create({ modelPath });
      fail("expected ModelManifestError");
    } catch (error) {
      assert(error instanceof ModelManifestError, `got ${error}`);
      assertEquals(error.code, "manifest_missing");
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("async assist: real worker refuses 3-class manifest before ONNX loads", async () => {
  const dir = await Deno.makeTempDir({ prefix: "assist-worker-3class-" });
  try {
    const modelPath = join(dir, "assist-yolo.onnx");
    await Deno.writeTextFile(modelPath, "fake-onnx-3-class");
    const sha = await fileSha256(modelPath);
    await Deno.writeTextFile(
      manifestPathForModel(modelPath),
      JSON.stringify({
        schema_version: 1,
        model_id: "assist-yolo-bad",
        task: "assist-marker",
        onnx_sha256: sha,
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
          classes: 3,
          min_confidence: 0.45,
          finite_smoke_passed: true,
        },
        audit: {
          gate_version: 1,
          train_video_ids_hash: "b".repeat(64),
          eval_video_ids_hash: "c".repeat(64),
          zero_leakage: true,
          split_strategy: "recording-holdout",
          holdout_precision: 0.99,
          holdout_recall: 0.99,
          audit_passed: true,
        },
      }),
    );
    try {
      await AsyncAssistRunner.create({ modelPath });
      fail("expected unsupported_model_contract");
    } catch (error) {
      assert(error instanceof ModelManifestError, `got ${error}`);
      assertEquals(error.code, "unsupported_model_contract");
      assertEquals(error.details.actual, "3");
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("async assist: 250ms worker latency still emits assist with monotonic PlayfieldClock", () => {
  // Simulate SpaceI5-950 at 10 Hz where each YOLO pass takes 250 ms off-thread
  // (results arrive 3 frames after dispatch).  The main loop ticks every 0.1 s
  // without stalling, and the assist is still conserved and emitted.
  const transport = new FakeWorkerTransport();
  const runner = AsyncAssistRunner.fromTransport(transport, META);
  const clock = new PlayfieldClock();
  const machine = new AssistEventMachine();
  const gate = new TwoStageGate();
  const markerFrame = frameSize(640, 360);

  type InFlight = {
    deliverAt: number;
    req: Extract<AssistWorkerRequest, { type: "detect" }>;
    detections: YoloDetection[];
  };
  let inFlight: InFlight | null = null;
  let lastMarkerT = -Infinity;
  let assists = 0;

  for (let i = 0; i <= 70; i++) {
    const t = Math.round(i * 0.1 * 10) / 10;
    const now = clock.at(wallSec(t));

    // Deliver worker completion once 250 ms has elapsed.
    if (inFlight && t >= inFlight.deliverAt) {
      transport.emit({
        type: "detect_ok",
        id: inFlight.req.id,
        generation: inFlight.req.generation,
        frameT: inFlight.req.frameT,
        playfieldT: inFlight.req.playfieldT,
        detections: inFlight.detections,
        workerMs: 250,
      });
      inFlight = null;
    }

    const l2Open = gate.beginFrame(t);
    let detections: YoloDetection[] = [];
    const completed = runner.takeResult(1);
    if (
      completed &&
      secondsBetween(now, completed.playfieldT) <= MAX_ASYNC_ASSIST_LAG_SEC
    ) {
      detections = completed.detections;
    }
    if (l2Open && !runner.busy && t - lastMarkerT >= 0.19) {
      if (
        runner.submit(dummyFrame(), {
          generation: 1,
          frameT: t,
          playfieldT: now,
        })
      ) {
        lastMarkerT = t;
        gate.noteEvaluated();
        const req = transport.posted[transport.posted.length - 1];
        assert(req.type === "detect");
        // Badge is visible on screen between t = 1.0 and t = 2.4.
        const badgeVisible = t >= 1.0 && t <= 2.4;
        inFlight = {
          deliverAt: Math.round((t + 0.3) * 10) / 10,
          req,
          detections: badgeVisible ? [assistBox(0.5, 0.45, 0.88)] : [],
        };
      }
    }

    // Enemy slot 0 dies at t = 1.0 and stays dead.
    const slots = t < 1.0
      ? [true, true, true, true]
      : [false, true, true, true];
    const tick = machine.tick({
      now,
      scene: "playfield",
      detections,
      slots,
      frame: markerFrame,
    });
    gate.observeDeaths(t, tick.deaths);
    assists += tick.assists.length;
  }

  const { episodes, open, emitted, filtered, pending } = machine.stats;
  assertEquals(assists, 1);
  assertEquals(emitted, 1);
  assertEquals(pending, 0);
  assertEquals(filtered, 0);
  assertEquals(
    episodes.opened,
    episodes.proposed + episodes.deduped + episodes.staticHud + episodes.weak +
      episodes.suppressed + open,
  );
  runner.dispose();
});
