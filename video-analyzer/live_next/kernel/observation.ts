/**
 * `FrameObservation`: the one thing the sensor half of `live_next` is allowed
 * to say to the recognition half.
 *
 * The live pipeline used to fuse pixels, OCR, ONNX and the recognition state
 * machine in one 2 000-line `process()` method.  That makes every behavioural
 * question ("did this PR change how a death cam pairs with an assist?") cost a
 * GPU, a video and a model download to answer.
 *
 * This module is the seam.  A `FrameObservation` is the complete sensor output
 * for exactly one frame: the screen classifier's signals, the HUD/timer/death/
 * respawn readings, the kill-feed cards and OCR rows, the assist YOLO boxes and
 * the enemy-slot / objective / special-HUD observations.  It is:
 *
 *   - **versioned** (`OBSERVATION_VERSION`), so a recording from an older
 *     pipeline is refused instead of silently re-interpreted;
 *   - **plain JSON**, one object per line, so a 13-disc recording is a few MB
 *     of text that gzip crushes further;
 *   - **model-free**, so replaying it never touches ONNX, ffmpeg or a camera.
 *
 * The writer lives outside this directory (`observation_record.ts`) and the
 * reader lives in `kernel_replay.ts`: `kernel/` itself must not import IO, and
 * `verify/live-next-lint.ts` enforces that.
 *
 * `MatchKernel.step()` accepts a `FrameObservation` and nothing else.  There is
 * no second channel: if a behaviour depends on a sensor value, that value has
 * to be in this struct, which is what keeps "record once, replay forever" true.
 */

/** Bumped whenever a field is removed, renamed or given a new meaning. */
export const OBSERVATION_VERSION = 1;

/** Marker stored in the first JSONL line so a stray file is rejected early. */
export const OBSERVATION_KIND = "s3si.live_next.frame_observation";

/** First-line marker for a recording that pins the sensor/model identity. */
export const OBSERVATION_HEADER_KIND = "header";

/**
 * The first line of a `--record-observations` stream.
 *
 * A `FrameObservation` recording is only meaningful for the model and sensor
 * code that produced it: a newer YOLO export or a changed OCR/preprocessing
 * path can silently change the boxes and text in the stream.  The header pins:
 *
 *   - `modelSha256`: the verified assist model manifest's `onnx_sha256`, or
 *     `null` when the recording ran without an assist model;
 *   - `sensorFingerprint`: a deterministic SHA-256 over the sensor-side source
 *     files (YOLO decode, context classifier, OCR, feed detector/geometry).
 *
 * `kernel_replay.ts` compares both against the active checkout and reports
 * `stale` instead of pretending an old stream describes a new model.  Hand
 * written JSON fixtures have no header and stay `unpinned` (never stale).
 */
export type ObservationHeader = {
  kind: typeof OBSERVATION_HEADER_KIND;
  schemaVersion: number;
  modelSha256: string | null;
  sensorFingerprint: string;
  /** ISO timestamp of the recording, for provenance. */
  recordedAt?: string;
  /** Relative sensor files folded into `sensorFingerprint`. */
  sensorFiles?: string[];
};

/** One JSONL line: a header or a normal frame. */
export type ObservationLine = ObservationHeader | FrameObservation;

/** A classifier/HUD signal: `null` means "the model abstained this frame". */
export type SignalFlag = boolean | null;

/** A timer-like reading (`visible` + optional countdown). */
export type TimerSignal = {
  visible: boolean;
  seconds: number | null;
} | null;

/** What the screen is showing, from the assist machine's point of view. */
export type AssistSceneName = "playfield" | "hidden" | "ended";

/** One physical kill-feed capsule as detected by `feed_cards.ts`. */
export type CardObservation = {
  /** Vertical centre inside the feed crop, in crop pixels. */
  y: number;
  /** Ink-patch fingerprint, normalised to `0..1`. */
  fingerprint: number[];
};

/** One OCR row attached to the feed crop. */
export type FeedRowObservation = {
  marker?: string | null;
  victim?: string | null;
  key?: string | null;
  confidence?: number;
  y?: number;
};

/** A first-class causal input (assist YOLO / enemy-death) for the feed. */
export type FeedEventObservation = {
  source: "card" | "yolo" | "enemy_death";
  id?: string | number;
  marker?: string | null;
  victim?: string | null;
  confidence?: number;
  y?: number;
};

/** One decoded assist-marker box in normalised marker-crop coordinates. */
export type AssistDetectionObservation = {
  label: "kill" | "assist";
  score: number;
  x: number;
  y: number;
  w: number;
  h: number;
};

/** The top-HUD enemy ledger as read this frame (or `null` when unreadable). */
export type EnemyObservation = {
  /** Four enemy slots, `true` = alive. `null` = no usable reading. */
  slots: boolean[] | null;
  /** Aggregate alive count when per-slot state is unavailable. */
  count: number | null;
};

/** Ranked objective counters, already debounced by `objective_score.ts`. */
export type ObjectiveObservation = {
  myRemaining: number;
  enemyRemaining: number;
  myPenalty?: number;
  enemyPenalty?: number;
  myLead: number;
  mode?: string;
} | null;

/** Native top-HUD special tiles, already decoded by `special_hud.ts`. */
export type SpecialObservation = {
  self: boolean[] | null;
  enemy: boolean[] | null;
} | null;

/**
 * Everything one frame of the live sensor stack observed.
 *
 * Field names deliberately mirror the temporal `Observation` / pipeline cache
 * so a reader can diff the recording against `pipeline.ts` without a mapping
 * table.  The only additions are `v`/`kind`/`frame` (identity), `frameMs`
 * (wall-clock cost), `assists` (YOLO boxes), `enemy`/`objective`/`special`
 * (gate ground truth) and `screen.active` (the battle-visibility gate the
 * pipeline computes from OCR freshness, which cannot be re-derived from a
 * single frame).
 */
export type FrameObservation = {
  /** Schema version; must equal {@link OBSERVATION_VERSION}. */
  v: number;
  /** Marker `OBSERVATION_KIND`; optional when hand-writing a trace. */
  kind?: string;
  /** Monotonic frame index in the recording. */
  frame: number;
  /** Analyzer clock (`frame.t`), seconds since capture start. */
  t: number;
  /** Wall-clock milliseconds for this frame, when known. */
  frameMs?: number;
  screen: {
    /** Battle visibility gate the pipeline derived from OCR freshness. */
    active: boolean;
    /** Effective scene for the assist machine (recorded for diagnostics). */
    scene?: AssistSceneName;
    map_open: SignalFlag;
    hud: SignalFlag;
    menu: SignalFlag;
    finish_banner: SignalFlag;
    result_screen: SignalFlag;
  };
  /** Effective, freshness-gated timer reading (already nulled when stale). */
  timer: TimerSignal;
  /** Effective death-banner state. `null` = banner surface unknown (map). */
  death_banner: SignalFlag;
  /** Effective respawn countdown, when visible and the frame is active. */
  respawn: TimerSignal;
  feed: {
    /** True when the feed crop was actually inspected this frame. */
    observed: boolean;
    cards: CardObservation[];
    rows: FeedRowObservation[];
    events: FeedEventObservation[];
  };
  /** Assist YOLO detections for this frame (empty when inference was skipped). */
  assists: AssistDetectionObservation[];
  /** True when L2 actually ran on this frame (even if it found nothing). */
  assistEvaluated?: boolean;
  /** A high-confidence enemy X, not yet confirmed as an enemy death. */
  probeAssist?: boolean;
  /** Marker crop geometry the normalised assist boxes belong to. */
  markers: { width: number; height: number };
  enemy: EnemyObservation;
  objective: ObjectiveObservation;
  special: SpecialObservation;
};

export class ObservationDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ObservationDecodeError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Encode one observation as a single JSONL line.
 *
 * `JSON.stringify` is deterministic for the object literal order defined above,
 * and the encoder refuses non-finite numbers: a NaN must fail at record time,
 * not after it has poisoned a 13-disc corpus.
 */
export function encodeFrameObservation(observation: FrameObservation): string {
  return JSON.stringify(observation, (_key, value) => {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new ObservationDecodeError(
        `observation ${observation.frame} has a non-finite number (${value})`,
      );
    }
    return value;
  });
}

/**
 * Decode one JSONL line into a `FrameObservation`.
 *
 * Validation is structural and cheap: the replay path is run over recordings
 * produced by this repository, so the goal is a clear error for the wrong
 * version / a truncated line, not a hostile-input parser.  The kernel still
 * sanitises adversarial streams (see `kernel.ts`), because the fuzz gate feeds
 * it values a camera never would.
 */
export function decodeFrameObservation(line: string): FrameObservation {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (error) {
    throw new ObservationDecodeError(
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(value)) {
    throw new ObservationDecodeError("observation must be a JSON object");
  }
  if (value.v !== OBSERVATION_VERSION) {
    throw new ObservationDecodeError(
      `unsupported observation version ${
        JSON.stringify(value.v)
      }; expected ${OBSERVATION_VERSION}`,
    );
  }
  if (value.kind !== undefined && value.kind !== OBSERVATION_KIND) {
    throw new ObservationDecodeError(
      `unexpected observation kind ${JSON.stringify(value.kind)}`,
    );
  }
  if (!isRecord(value.screen)) {
    throw new ObservationDecodeError("observation.screen must be an object");
  }
  if (!isRecord(value.feed)) {
    throw new ObservationDecodeError("observation.feed must be an object");
  }
  if (!isRecord(value.markers)) {
    throw new ObservationDecodeError("observation.markers must be an object");
  }
  if (!isRecord(value.enemy)) {
    throw new ObservationDecodeError("observation.enemy must be an object");
  }
  if (finite(value.t) === null) {
    throw new ObservationDecodeError("observation.t must be a finite number");
  }
  if (finite(value.frame) === null) {
    throw new ObservationDecodeError(
      "observation.frame must be a finite number",
    );
  }
  return value as unknown as FrameObservation;
}

/** True when `value` is a decodable observation (used by the file sniffers). */
export function isFrameObservation(value: unknown): value is FrameObservation {
  return isRecord(value) && value.v === OBSERVATION_VERSION &&
    isRecord(value.screen) && isRecord(value.feed);
}

/** True when `value` is an observation header rather than a frame. */
export function isObservationHeader(
  value: unknown,
): value is ObservationHeader {
  return isRecord(value) && value.kind === OBSERVATION_HEADER_KIND &&
    typeof value.schemaVersion === "number";
}

/** Encode the first line of a pinned recording. */
export function encodeObservationHeader(header: ObservationHeader): string {
  return JSON.stringify(header);
}

/** Decode and validate an observation header line. */
export function decodeObservationHeader(line: string): ObservationHeader {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (error) {
    throw new ObservationDecodeError(
      `invalid observation header JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!isObservationHeader(value)) {
    throw new ObservationDecodeError("line is not an observation header");
  }
  if (value.schemaVersion !== OBSERVATION_VERSION) {
    throw new ObservationDecodeError(
      `unsupported observation header version ${value.schemaVersion}; expected ${OBSERVATION_VERSION}`,
    );
  }
  if (
    value.modelSha256 !== null &&
    (typeof value.modelSha256 !== "string" ||
      !/^[0-9a-f]{64}$/i.test(value.modelSha256))
  ) {
    throw new ObservationDecodeError(
      "observation header modelSha256 must be null or a 64-hex sha256",
    );
  }
  if (
    typeof value.sensorFingerprint !== "string" ||
    value.sensorFingerprint.length === 0
  ) {
    throw new ObservationDecodeError(
      "observation header sensorFingerprint must be a non-empty string",
    );
  }
  return value;
}
