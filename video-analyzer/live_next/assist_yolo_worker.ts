/**
 * Background Deno Worker hosting `AssistYoloDetector` for live capture.
 *
 * Isolating `onnxruntime-node` in this worker moves its synchronous N-API
 * `InferenceSession.run()` call onto a dedicated OS thread so the main server
 * event loop (L1 inference + `ffmpeg.stdout` draining + HTTP/WS serving) never
 * stalls during a 960x576 YOLO pass.
 *
 * Model admission still goes strictly through `AssistYoloDetector.create()`,
 * which enforces `loadVerifiedModelManifest()`.
 */

import { AssistYoloDetector } from "./assist_yolo.ts";
import {
  type AssistWorkerRequest,
  type AssistWorkerResponse,
  serializeWorkerError,
} from "./assist_yolo_async.ts";

interface WorkerScope {
  onmessage: ((event: MessageEvent<AssistWorkerRequest>) => void) | null;
  postMessage(message: AssistWorkerResponse): void;
  close(): void;
}

const scope = self as unknown as WorkerScope;

let detector: AssistYoloDetector | null = null;

function post(message: AssistWorkerResponse): void {
  scope.postMessage(message);
}

scope.onmessage = async (event: MessageEvent<AssistWorkerRequest>) => {
  const msg = event.data;
  if (msg.type === "init") {
    try {
      detector = await AssistYoloDetector.create({
        ...msg.options,
        log: (line) => post({ type: "log", line }),
      });
      if (!detector) {
        post({ type: "init_missing" });
        return;
      }
      post({
        type: "init_ok",
        metadata: {
          modelId: detector.modelId,
          input: detector.input,
          classes: detector.classes,
          confidence: detector.confidence,
          modelSha256: detector.modelSha256,
          threads: detector.threads,
        },
      });
    } catch (error) {
      post({ type: "init_err", error: serializeWorkerError(error) });
    }
    return;
  }

  if (msg.type === "detect") {
    if (!detector) {
      post({
        type: "detect_ok",
        id: msg.id,
        generation: msg.generation,
        frameT: msg.frameT,
        playfieldT: msg.playfieldT,
        detections: [],
        workerMs: 0,
      });
      return;
    }
    const started = performance.now();
    try {
      const detections = await detector.detect({
        data: new Uint8Array(msg.buffer),
        width: msg.width,
        height: msg.height,
      });
      post({
        type: "detect_ok",
        id: msg.id,
        generation: msg.generation,
        frameT: msg.frameT,
        playfieldT: msg.playfieldT,
        detections,
        workerMs: performance.now() - started,
      });
    } catch (error) {
      post({
        type: "detect_err",
        id: msg.id,
        generation: msg.generation,
        frameT: msg.frameT,
        playfieldT: msg.playfieldT,
        error: serializeWorkerError(error),
      });
    }
    return;
  }

  if (msg.type === "dispose") {
    await detector?.dispose().catch(() => undefined);
    detector = null;
    post({ type: "disposed" });
    scope.close();
  }
};
