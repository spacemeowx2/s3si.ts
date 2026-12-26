/**
 * Observation-stream freshness: the code-level guard against silently
 * replaying an old recording after the model or sensor stack changed.
 *
 * A `FrameObservation` stream is model-free to *replay*, but not model-neutral
 * to *trust*: the assist boxes, OCR rows and screen signals were produced by a
 * specific YOLO export and a specific sensor implementation.  If either moves,
 * the old stream describes a pipeline that no longer exists.
 *
 * The recorder writes an {@link ObservationHeader} as the first JSONL line:
 *
 *   - `modelSha256` = the verified model manifest's `onnx_sha256`;
 *   - `sensorFingerprint` = SHA-256 over the sensor-side source files.
 *
 * `kernel_replay.ts` compares the header with the active checkout:
 *
 *   fresh     both pins match; a 2-second replay is valid
 *   stale     model or sensor changed; never present old numbers as new
 *   unpinned  hand-written fixture without a header (or a model that cannot
 *             be hashed on this machine)
 *
 * IO lives here, outside `kernel/`, so the pure kernel still never reads a file.
 */

import { join } from "node:path";
import {
  OBSERVATION_HEADER_KIND,
  OBSERVATION_VERSION,
  type ObservationHeader,
} from "./kernel/observation.ts";
import { loadVerifiedModelManifest, sha256Hex } from "./model_manifest.ts";

/**
 * Sensor-side files whose bytes define the observation contract.
 *
 * These are the modules that turn pixels into `FrameObservation` fields.  The
 * list is deliberately a pure data table: adding a sensor means adding it here,
 * and the fingerprint changes on every recording/replay.
 */
export const SENSOR_FINGERPRINT_FILES = [
  "assist_yolo.ts",
  "pipeline.ts",
  "team.ts",
  "roster.ts",
  "two_stage_gate.ts",
  "special_hud.ts",
  "context.ts",
  "entry_timer.ts",
  "ocr.ts",
  "ort_options.ts",
  "feed_cards.ts",
  "feed_geometry.ts",
] as const;

export type ActiveObservationPins = {
  /** SHA-256 of the active assist model, or null when it is absent/unreadable. */
  modelSha256: string | null;
  /** SHA-256 over {@link SENSOR_FINGERPRINT_FILES} in this checkout. */
  sensorFingerprint: string;
  sensorFiles: readonly string[];
  /** Model path consulted for `modelSha256`. */
  modelPath: string;
};

export type ObservationFreshnessStatus = "fresh" | "stale" | "unpinned";

export type ObservationFreshness = {
  status: ObservationFreshnessStatus;
  recorded: {
    modelSha256: string | null;
    sensorFingerprint: string;
  } | null;
  active: {
    modelSha256: string | null;
    sensorFingerprint: string;
  };
  reasons: string[];
};

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Deterministic hash over the sensor source files in one `live_next/` dir. */
export async function sensorFingerprint(
  liveNextDir: string,
  files: readonly string[] = SENSOR_FINGERPRINT_FILES,
): Promise<string> {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const file of files) {
    const path = join(liveNextDir, file);
    const bytes = await Deno.readFile(path);
    chunks.push(encoder.encode(`${file}\0${bytes.byteLength}\0`));
    chunks.push(bytes);
    chunks.push(encoder.encode("\0"));
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return await sha256Hex(joined);
}

/** Default assist model path relative to `live_next/`. */
export function defaultAssistModelPathFor(liveNextDir: string): string {
  return join(liveNextDir, "..", "models_b4", "assist-yolo.onnx");
}

/**
 * Hash the active assist model.
 *
 * The verified manifest pins `onnx_sha256`, but this hashes the actual bytes so
 * a model swapped without updating its manifest is still detected.  A missing
 * model is not an error here: the caller reports `unpinned`.
 */
export async function activeModelSha256(
  modelPath: string,
): Promise<string | null> {
  if (!(await exists(modelPath))) return null;
  try {
    const loaded = await loadVerifiedModelManifest({
      modelPath,
      allowUnverified: true,
    });
    return loaded.onnxSha256;
  } catch {
    return null;
  }
}

/** Compute the active pins once; replay/evidence shares them across streams. */
export async function activeObservationPins(
  liveNextDir: string,
  modelPath = defaultAssistModelPathFor(liveNextDir),
): Promise<ActiveObservationPins> {
  return {
    modelSha256: await activeModelSha256(modelPath),
    sensorFingerprint: await sensorFingerprint(liveNextDir),
    sensorFiles: SENSOR_FINGERPRINT_FILES,
    modelPath,
  };
}

/**
 * Compare a recorded header with the active pins.
 *
 * A missing header (hand-written fixture) is `unpinned`, never `stale`.
 * A missing *active* model is also `unpinned`: this machine cannot prove the
 * model changed, and inventing a failure would break replay on a laptop that
 * has no weights.  A recorded model pin with a different active hash is stale.
 */
export function compareObservationFreshness(
  header: ObservationHeader | null,
  active: ActiveObservationPins,
): ObservationFreshness {
  const activePins = {
    modelSha256: active.modelSha256,
    sensorFingerprint: active.sensorFingerprint,
  };
  if (!header) {
    return {
      status: "unpinned",
      recorded: null,
      active: activePins,
      reasons: [
        "stream has no ObservationHeader (hand-written fixture or legacy recording)",
      ],
    };
  }
  const recorded = {
    modelSha256: header.modelSha256,
    sensorFingerprint: header.sensorFingerprint,
  };
  const reasons: string[] = [];
  if (header.schemaVersion !== OBSERVATION_VERSION) {
    reasons.push(
      `recorded schemaVersion ${header.schemaVersion} != active ${OBSERVATION_VERSION}`,
    );
  }
  if (header.sensorFingerprint !== active.sensorFingerprint) {
    reasons.push(
      `recorded sensorFingerprint ${
        short(header.sensorFingerprint)
      } != active ${short(active.sensorFingerprint)}`,
    );
  }
  if (header.modelSha256 !== null) {
    if (active.modelSha256 === null) {
      return {
        status: "unpinned",
        recorded,
        active: activePins,
        reasons: [
          ...reasons,
          `recorded modelSha256 ${
            short(header.modelSha256)
          } has no active model to compare (${active.modelPath})`,
        ],
      };
    }
    if (header.modelSha256 !== active.modelSha256) {
      reasons.push(
        `recorded_sha ${short(header.modelSha256)} != active_sha ${
          short(active.modelSha256)
        }`,
      );
    }
  } else if (active.modelSha256 !== null) {
    // The recording ran without an assist model; the active checkout has one.
    // This is not a proven mismatch (the stream may legitimately have no boxes)
    // but the model identity is not pinned, so do not call it fresh.
    return {
      status: "unpinned",
      recorded,
      active: activePins,
      reasons: [
        ...reasons,
        `recording has no modelSha256; active model is ${
          short(active.modelSha256)
        }`,
      ],
    };
  }
  if (reasons.length > 0) {
    return { status: "stale", recorded, active: activePins, reasons };
  }
  return {
    status: "fresh",
    recorded,
    active: activePins,
    reasons: [],
  };
}

function short(sha: string): string {
  return sha.slice(0, 12);
}

/** Build the first-line header for a new recording. */
export async function buildObservationHeader(options: {
  liveNextDir: string;
  modelSha256: string | null;
  recordedAt?: string;
}): Promise<ObservationHeader> {
  return {
    kind: OBSERVATION_HEADER_KIND,
    schemaVersion: OBSERVATION_VERSION,
    modelSha256: options.modelSha256,
    sensorFingerprint: await sensorFingerprint(options.liveNextDir),
    recordedAt: options.recordedAt ?? new Date().toISOString(),
    sensorFiles: [...SENSOR_FINGERPRINT_FILES],
  };
}

/** One-line human message for a stale stream (CLI + logs). */
export function formatStaleObservations(
  name: string,
  freshness: ObservationFreshness,
  recordCommand: string,
): string {
  const lines = [
    `STALE_OBSERVATIONS ${name}: recorded stream does not match the active sensor/model`,
  ];
  for (const reason of freshness.reasons) lines.push(`  - ${reason}`);
  lines.push(
    "  recorded model sha:",
    freshness.recorded?.modelSha256 ?? "none",
  );
  lines.push("  active   model sha:", freshness.active.modelSha256 ?? "none");
  lines.push(`  re-record: ${recordCommand}`);
  return lines.join("\n");
}
