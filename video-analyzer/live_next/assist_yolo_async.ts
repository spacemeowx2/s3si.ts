/**
 * Non-blocking single-flight assist YOLO coordinator for live capture.
 *
 * `onnxruntime-node` executes `InferenceSession.run()` synchronously inside
 * `setImmediate()` on the calling thread's JS event loop.  Running a 960x576
 * YOLO v8 model on the main thread therefore freezes both L1 processing and
 * `camera.ts`'s `ffmpeg.stdout` drain pump for 150-250 ms on mid-range CPUs,
 * overflowing DirectShow's real-time buffer even while the JS queue stays at 0.
 *
 * This module runs `AssistYoloDetector` inside a dedicated Deno Web Worker:
 *
 *   - Preprocessing (`preprocessFrameInto`), ONNX inference, and decoding all
 *     run on the worker OS thread; the main event loop never blocks.
 *   - Single-flight latest-frame semantics: at most one frame is in flight at a
 *     time, so slow CPUs gracefully reduce L2 cadence (~3-4 Hz) without ever
 *     building a backlog or stalling the 10 Hz L1 loop.
 *   - Battle-generation tagging (`reset(battleId)`) ensures an in-flight frame
 *     from a previous match can never leak into a new battle.
 *   - Offline file mode does NOT use this coordinator; it continues to call
 *     `AssistYoloDetector.detect()` synchronously for 100% deterministic replay.
 */

import type {
  AssistYoloOptions,
  YoloDetection,
  YoloFrame,
  YoloInputSpec,
} from "./assist_yolo.ts";
import type { PlayfieldTimeSec } from "./domain_types.ts";
import {
  ModelManifestError,
  type ModelManifestErrorCode,
  type ModelManifestErrorDetails,
  NonFiniteModelOutputError,
} from "./model_manifest.ts";

/**
 * Drop an async L2 result if more playfield time than this elapsed between
 * capture and completion (e.g. OS sleep/hibernate).  Normal inference takes
 * 30-250 ms, well inside this bound and inside the ±1.5 s enemy-death window.
 */
export const MAX_ASYNC_ASSIST_LAG_SEC = 1.5;

export type AssistMetadata = {
  modelId: string;
  input: YoloInputSpec;
  classes: number;
  confidence: number;
  modelSha256: string | null;
  threads: number;
};

export type SerializedWorkerError =
  | {
    kind: "ModelManifestError";
    code: ModelManifestErrorCode;
    message: string;
    details: ModelManifestErrorDetails;
  }
  | {
    kind: "NonFiniteModelOutputError";
    modelId: string;
    total: number;
    nonFinite: number;
    firstIndex: number | null;
  }
  | {
    kind: "Error";
    message: string;
  };

export type AssistWorkerRequest =
  | {
    type: "init";
    options: {
      modelPath: string;
      manifestPath?: string;
      confidence?: number;
      allowUnverifiedManifest?: boolean;
    };
  }
  | {
    type: "detect";
    id: number;
    generation: number;
    frameT: number;
    playfieldT: PlayfieldTimeSec;
    buffer: ArrayBuffer;
    width: number;
    height: number;
  }
  | {
    type: "dispose";
  };

export type AssistWorkerResponse =
  | { type: "log"; line: string }
  | { type: "init_ok"; metadata: AssistMetadata }
  | { type: "init_missing" }
  | { type: "init_err"; error: SerializedWorkerError }
  | {
    type: "detect_ok";
    id: number;
    generation: number;
    frameT: number;
    playfieldT: PlayfieldTimeSec;
    detections: YoloDetection[];
    workerMs: number;
  }
  | {
    type: "detect_err";
    id: number;
    generation: number;
    frameT: number;
    playfieldT: PlayfieldTimeSec;
    error: SerializedWorkerError;
  }
  | { type: "disposed" };

export type AsyncAssistResult = {
  generation: number;
  frameT: number;
  playfieldT: PlayfieldTimeSec;
  detections: YoloDetection[];
  workerMs: number;
  nonFiniteError?: NonFiniteModelOutputError;
  error?: Error;
};

/** Minimal worker-like transport so tests can drive the runner deterministically. */
export interface AssistWorkerTransport {
  onmessage: ((event: { data: AssistWorkerResponse }) => void) | null;
  onerror: ((event: { message?: string; error?: unknown }) => void) | null;
  postMessage(message: AssistWorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
}

export function serializeWorkerError(error: unknown): SerializedWorkerError {
  if (error instanceof ModelManifestError) {
    return {
      kind: "ModelManifestError",
      code: error.code,
      message: error.message,
      details: error.details,
    };
  }
  if (error instanceof NonFiniteModelOutputError) {
    return {
      kind: "NonFiniteModelOutputError",
      modelId: error.modelId,
      total: error.total,
      nonFinite: error.nonFinite,
      firstIndex: error.firstIndex,
    };
  }
  return {
    kind: "Error",
    message: error instanceof Error ? error.message : String(error),
  };
}

export function deserializeWorkerError(error: SerializedWorkerError): Error {
  if (error.kind === "ModelManifestError") {
    return new ModelManifestError(error.code, error.message, error.details);
  }
  if (error.kind === "NonFiniteModelOutputError") {
    return new NonFiniteModelOutputError(error.modelId, {
      finite: false,
      total: error.total,
      nonFinite: error.nonFinite,
      firstIndex: error.firstIndex,
    });
  }
  return new Error(error.message);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

export class AsyncAssistRunner {
  #worker: AssistWorkerTransport | null;
  #metadata: AssistMetadata;
  #busy = false;
  #completed: AsyncAssistResult | null = null;
  #disposed = false;
  #nextId = 1;
  #generation = 0;
  #lastWorkerMs = 0;
  #log?: (line: string) => void;
  #warnedCrash = false;

  private constructor(
    worker: AssistWorkerTransport,
    metadata: AssistMetadata,
    log?: (line: string) => void,
  ) {
    this.#worker = worker;
    this.#metadata = metadata;
    this.#log = log;
    this.#attachHandlers(worker);
  }

  /**
   * Create a runner backed by a custom transport (used by unit tests to drive
   * single-flight and generation-reset behaviour deterministically).
   */
  static fromTransport(
    worker: AssistWorkerTransport,
    metadata: AssistMetadata,
    log?: (line: string) => void,
  ): AsyncAssistRunner {
    return new AsyncAssistRunner(worker, metadata, log);
  }

  /**
   * Spawn the background Deno Worker and initialise `AssistYoloDetector` inside
   * it.  Returns `null` (without spawning a worker) when the model file is
   * absent; re-throws `ModelManifestError` when an unverified or invalid model
   * is refused by the admission gate.
   */
  static async create(
    options: AssistYoloOptions,
  ): Promise<AsyncAssistRunner | null> {
    if (!(await fileExists(options.modelPath))) {
      options.log?.(
        `assist model not found at ${options.modelPath}; assist detection is disabled`,
      );
      return null;
    }

    const workerUrl = new URL("./assist_yolo_worker.ts", import.meta.url).href;
    const worker = new Worker(workerUrl, { type: "module" });

    try {
      const metadata = await new Promise<AssistMetadata | null>(
        (resolve, reject) => {
          worker.onmessage = (event: MessageEvent<AssistWorkerResponse>) => {
            const msg = event.data;
            if (msg.type === "log") {
              options.log?.(msg.line);
              return;
            }
            if (msg.type === "init_ok") {
              resolve(msg.metadata);
              return;
            }
            if (msg.type === "init_missing") {
              resolve(null);
              return;
            }
            if (msg.type === "init_err") {
              reject(deserializeWorkerError(msg.error));
            }
          };
          worker.onerror = (event: ErrorEvent) => {
            event.preventDefault?.();
            reject(
              new Error(
                event.message || "assist worker failed during initialization",
              ),
            );
          };
          const initReq: AssistWorkerRequest = {
            type: "init",
            options: {
              modelPath: options.modelPath,
              manifestPath: options.manifestPath,
              confidence: options.confidence,
              allowUnverifiedManifest: options.allowUnverifiedManifest,
            },
          };
          worker.postMessage(initReq);
        },
      );

      if (!metadata) {
        worker.terminate();
        return null;
      }
      return new AsyncAssistRunner(
        worker as unknown as AssistWorkerTransport,
        metadata,
        options.log,
      );
    } catch (error) {
      worker.terminate();
      throw error;
    }
  }

  get metadata(): AssistMetadata {
    return this.#metadata;
  }

  get modelId(): string {
    return this.#metadata.modelId;
  }

  get input(): YoloInputSpec {
    return this.#metadata.input;
  }

  get classes(): number {
    return this.#metadata.classes;
  }

  get confidence(): number {
    return this.#metadata.confidence;
  }

  get threads(): number {
    return this.#metadata.threads;
  }

  get modelSha256(): string | null {
    return this.#metadata.modelSha256;
  }

  /** True while one inference request is currently executing in the worker. */
  get busy(): boolean {
    return this.#busy;
  }

  /** Wall time of the most recently completed worker inference, in ms. */
  get lastWorkerMs(): number {
    return this.#lastWorkerMs;
  }

  /**
   * Start a new battle generation: discard any completed result and ignore any
   * still-in-flight inference from an earlier battle when it finishes.
   */
  reset(generation: number): void {
    this.#generation = generation;
    this.#completed = null;
  }

  /** Drop any unconsumed completed result (e.g. battle ended or reconnect). */
  discardCompleted(): void {
    this.#completed = null;
  }

  /**
   * Submit one frame for off-thread inference.  Returns `false` immediately
   * when a frame is already in flight (single-flight) or the worker is closed.
   */
  submit(
    frame: YoloFrame,
    meta: {
      generation: number;
      frameT: number;
      playfieldT: PlayfieldTimeSec;
    },
  ): boolean {
    if (this.#disposed || this.#busy || !this.#worker) return false;
    this.#generation = meta.generation;
    const copy = frame.data.slice();
    this.#busy = true;
    const req: AssistWorkerRequest = {
      type: "detect",
      id: this.#nextId++,
      generation: meta.generation,
      frameT: meta.frameT,
      playfieldT: meta.playfieldT,
      buffer: copy.buffer,
      width: frame.width,
      height: frame.height,
    };
    this.#worker.postMessage(req, [copy.buffer]);
    return true;
  }

  /**
   * Consume the latest completed inference result for `currentGeneration`, if
   * one is ready.  Stale results from earlier generations are discarded.
   */
  takeResult(currentGeneration: number): AsyncAssistResult | null {
    const ready = this.#completed;
    if (!ready) return null;
    this.#completed = null;
    if (ready.generation !== currentGeneration) return null;
    return ready;
  }

  /** Terminate the background worker.  Safe to call more than once. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#busy = false;
    this.#completed = null;
    const worker = this.#worker;
    this.#worker = null;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    }
  }

  #attachHandlers(worker: AssistWorkerTransport): void {
    worker.onmessage = (event) => {
      if (this.#disposed) return;
      const msg = event.data;
      if (msg.type === "log") {
        this.#log?.(msg.line);
        return;
      }
      if (msg.type === "detect_ok") {
        this.#busy = false;
        this.#lastWorkerMs = msg.workerMs;
        if (msg.generation !== this.#generation) return;
        this.#completed = {
          generation: msg.generation,
          frameT: msg.frameT,
          playfieldT: msg.playfieldT,
          detections: msg.detections,
          workerMs: msg.workerMs,
        };
        return;
      }
      if (msg.type === "detect_err") {
        this.#busy = false;
        if (msg.generation !== this.#generation) return;
        const err = deserializeWorkerError(msg.error);
        this.#completed = {
          generation: msg.generation,
          frameT: msg.frameT,
          playfieldT: msg.playfieldT,
          detections: [],
          workerMs: 0,
          ...(err instanceof NonFiniteModelOutputError
            ? { nonFiniteError: err }
            : { error: err }),
        };
      }
    };
    worker.onerror = (event) => {
      if (this.#disposed) return;
      this.#busy = false;
      this.#completed = null;
      const detail = event.message ||
        (event.error instanceof Error
          ? event.error.message
          : String(event.error ?? "unknown worker error"));
      if (!this.#warnedCrash) {
        this.#warnedCrash = true;
        this.#log?.(
          `[assist] worker crashed (${detail}); disabling live assist detection`,
        );
      }
      this.dispose();
    };
  }
}
