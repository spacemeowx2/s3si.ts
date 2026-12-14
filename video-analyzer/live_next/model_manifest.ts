/**
 * Model Artifact Manifest — the machine-enforced admission contract between
 * training and the live runtime.
 *
 * A bare `.onnx` file is not a deployable model.  Before the runtime may load
 * one it must find a sibling `<model>.manifest.json` that:
 *
 *   1. pins the exact bytes (`onnx_sha256`) so a stale or half-copied export
 *      cannot slip in,
 *   2. declares the real input geometry / preprocessing (`input`) so the
 *      runtime stops hard-coding a resolution and feeding a mismatched tensor,
 *   3. declares the decoded output contract and that a finite-value smoke test
 *      already passed (`output.finite_smoke_passed`), and
 *   4. carries the leakage/audit verdict and hold-out precision from the
 *      evaluation gates (`audit`).
 *
 * `loadVerifiedModelManifest()` is the only supported load path.  Strict mode
 * (the default) throws a structured `ModelManifestError` instead of silently
 * running a model that was never admitted.  The explicit `allowUnverified`
 * escape hatch exists for dev/test only and still goes through this module so
 * the runtime guardrail cannot be bypassed by a raw `InferenceSession.create`.
 */

import { dirname, resolve } from "node:path";

export const MODEL_MANIFEST_SCHEMA_VERSION = 1 as const;
export const MODEL_MANIFEST_SUFFIX = ".manifest.json";
export const MODEL_MANIFEST_DEFAULT_MIN_PRECISION = 0.8;

export type ModelInputLayout = "nchw" | "nhwc";
export type ModelColorSpace = "rgb" | "bgr";
export type ModelOutputFormat =
  | "yolo-v8-attributes"
  | "yolo-v8-anchors"
  | "raw";

/** Every declared input layout; the schema's `enum` mirrors this list. */
export const MODEL_INPUT_LAYOUTS: readonly ModelInputLayout[] = [
  "nchw",
  "nhwc",
];

/** Every declared colour space; the schema's `enum` mirrors this list. */
export const MODEL_COLOR_SPACES: readonly ModelColorSpace[] = ["rgb", "bgr"];

/** Every decodable output layout; the schema's `enum` mirrors this list. */
export const MODEL_OUTPUT_FORMATS: readonly ModelOutputFormat[] = [
  "yolo-v8-attributes",
  "yolo-v8-anchors",
  "raw",
];

/**
 * Numeric bounds of the manifest contract.
 *
 * These are the dataclass a schema change has to move: `parseModelManifest()`
 * validates with them and `model_manifest_schema.test.ts` asserts
 * `video-analyzer/schemas/model_manifest.schema.json` declares the same numbers.
 */
export const MODEL_MANIFEST_LIMITS = {
  input: { minSize: 8, channelsMin: 1, channelsMax: 4 },
  output: { classesMin: 1, classesMax: 256 },
  audit: { gateVersionMin: 1 },
} as const;

export interface ModelManifestNormalize {
  /** Multiplicative scale applied before mean/std, e.g. 1/255. */
  scale: number;
  /** Per-channel mean, subtracted after scaling. */
  mean: number[];
  /** Per-channel standard deviation, must be > 0. */
  std: number[];
}

export interface ModelManifestInput {
  width: number;
  height: number;
  channels: number;
  layout: ModelInputLayout;
  color_space: ModelColorSpace;
  normalize: ModelManifestNormalize;
}

export interface ModelManifestOutput {
  format: ModelOutputFormat;
  classes: number;
  /** Decode threshold the runtime must use for this artifact. */
  min_confidence: number;
  /** The export ran a non-NaN / non-Inf smoke test successfully. */
  finite_smoke_passed: boolean;
}

/** YOLO v8 anchors carry `cx, cy, w, h` before the per-class scores. */
export const YOLO_BOX_ATTRIBUTES = 4;

/**
 * Decoded attribute channels of a YOLO v8 export: `4 + classes`.
 *
 * A single-class `assist_marker` export therefore has 5 channels
 * (`[1, 5, N]`), while the legacy two-class export has 6 (`[1, 6, N]`).  This
 * is derived, never hard-coded, so a model with a different class count cannot
 * be decoded with the wrong stride.
 */
export function yoloOutputAttributes(classes: number): number {
  if (!Number.isInteger(classes) || classes < 1) {
    throw new RangeError(
      `yolo output classes must be a positive integer, got ${classes}`,
    );
  }
  return YOLO_BOX_ATTRIBUTES + classes;
}

export interface ModelManifestAudit {
  gate_version: number;
  /** Stable digest of the sorted train recording ids. */
  train_video_ids_hash: string;
  /** Stable digest of the sorted hold-out recording ids. */
  eval_video_ids_hash: string;
  /** True only when the leakage gate proved train ∩ holdout = ∅. */
  zero_leakage: boolean;
  split_strategy: string;
  holdout_precision: number;
  holdout_recall: number;
  audit_passed: boolean;
}

export interface ModelManifest {
  schema_version: typeof MODEL_MANIFEST_SCHEMA_VERSION;
  model_id: string;
  task: string;
  onnx_sha256: string;
  input: ModelManifestInput;
  output: ModelManifestOutput;
  audit: ModelManifestAudit;
}

export type ModelManifestErrorCode =
  | "manifest_missing"
  | "manifest_unreadable"
  | "manifest_invalid"
  | "onnx_missing"
  | "onnx_sha256_mismatch"
  | "zero_leakage_violation"
  | "audit_not_passed"
  | "finite_smoke_not_passed"
  | "unsupported_model_contract";

export interface ModelManifestErrorDetails {
  modelPath?: string;
  manifestPath?: string;
  expected?: string;
  actual?: string;
  issues?: string[];
}

/** Structured, machine-readable refusal.  Never a silent fallback. */
export class ModelManifestError extends Error {
  readonly code: ModelManifestErrorCode;
  readonly details: ModelManifestErrorDetails;

  constructor(
    code: ModelManifestErrorCode,
    message: string,
    details: ModelManifestErrorDetails = {},
  ) {
    super(message);
    this.name = "ModelManifestError";
    this.code = code;
    this.details = details;
  }
}

/** Non-finite ONNX output is a hard failure, never an implicit `A = 0`. */
export class NonFiniteModelOutputError extends Error {
  readonly modelId: string;
  readonly total: number;
  readonly nonFinite: number;
  readonly firstIndex: number | null;

  constructor(
    modelId: string,
    check: FiniteTensorCheck,
  ) {
    super(
      `model ${modelId} produced ${check.nonFinite}/${check.total} non-finite ` +
        `output values (first index ${check.firstIndex}); refusing to report ` +
        `an empty detection set`,
    );
    this.name = "NonFiniteModelOutputError";
    this.modelId = modelId;
    this.total = check.total;
    this.nonFinite = check.nonFinite;
    this.firstIndex = check.firstIndex;
  }
}

export interface FiniteTensorCheck {
  finite: boolean;
  total: number;
  nonFinite: number;
  firstIndex: number | null;
}

export interface LoadModelManifestOptions {
  modelPath: string;
  /** Defaults to `manifestPathForModel(modelPath)`. */
  manifestPath?: string;
  /** Dev/test escape hatch; strict is the default. */
  allowUnverified?: boolean;
  /** Reject another detector's manifest; compared via `normalizeModelTask`. */
  expectedTask?: string;
  log?: (line: string) => void;
}

export interface LoadedModelManifest {
  modelPath: string;
  manifestPath: string;
  manifest: ModelManifest | null;
  onnxSha256: string;
  verified: boolean;
  /** Reasons skipped in dev/test mode; empty in strict mode. */
  skipped: string[];
}

const SHA256_RE = /^[0-9a-f]{64}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
): string {
  const value = obj[key];
  if (typeof value !== "string" || value.trim() === "") {
    errors.push(`${path}.${key}: expected a non-empty string`);
    return "";
  }
  return value.trim();
}

function asFiniteNumber(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    errors.push(`${path}.${key}: expected a finite number`);
    return Number.NaN;
  }
  return value;
}

function asBoolean(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
): boolean {
  const value = obj[key];
  if (typeof value !== "boolean") {
    errors.push(`${path}.${key}: expected a boolean`);
    return false;
  }
  return value;
}

function asArray(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
): unknown[] {
  const value = obj[key];
  if (!Array.isArray(value)) {
    errors.push(`${path}.${key}: expected an array`);
    return [];
  }
  return value;
}

function requireRecord(
  value: unknown,
  path: string,
  errors: string[],
): Record<string, unknown> {
  if (!isRecord(value)) {
    errors.push(`${path}: expected an object`);
    return {};
  }
  return value;
}

function asSha256(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
): string {
  const value = asString(obj, key, path, errors);
  if (!value) return "";
  if (!SHA256_RE.test(value)) {
    errors.push(`${path}.${key}: expected a 64-hex SHA-256 string`);
    return "";
  }
  return value.toLowerCase();
}

function parseNormalize(
  value: unknown,
  channels: number,
  path: string,
  errors: string[],
): ModelManifestNormalize {
  const obj = requireRecord(value, path, errors);
  const scale = asFiniteNumber(obj, "scale", path, errors);
  if (Number.isFinite(scale) && !(scale > 0)) {
    errors.push(`${path}.scale: must be > 0`);
  }
  const mean = asArray(obj, "mean", path, errors);
  const std = asArray(obj, "std", path, errors);
  const parseChannelVector = (
    raw: unknown[],
    name: string,
  ): number[] => {
    const out: number[] = [];
    for (let i = 0; i < raw.length; i++) {
      const item = raw[i];
      if (typeof item !== "number" || !Number.isFinite(item)) {
        errors.push(`${path}.${name}[${i}]: expected a finite number`);
        out.push(Number.NaN);
        continue;
      }
      if (name === "std" && !(item > 0)) {
        errors.push(`${path}.${name}[${i}]: must be > 0`);
      }
      out.push(item);
    }
    if (channels >= 1 && raw.length !== channels) {
      errors.push(
        `${path}.${name}: expected ${channels} values (one per channel), got ${raw.length}`,
      );
    }
    return out;
  };
  return {
    scale,
    mean: parseChannelVector(mean, "mean"),
    std: parseChannelVector(std, "std"),
  };
}

function parseInput(
  value: unknown,
  path: string,
  errors: string[],
): ModelManifestInput {
  const obj = requireRecord(value, path, errors);
  const { minSize, channelsMin, channelsMax } = MODEL_MANIFEST_LIMITS.input;
  const width = asFiniteNumber(obj, "width", path, errors);
  const height = asFiniteNumber(obj, "height", path, errors);
  const channels = asFiniteNumber(obj, "channels", path, errors);
  if (Number.isFinite(width) && (!Number.isInteger(width) || width < minSize)) {
    errors.push(`${path}.width: expected an integer >= ${minSize}`);
  }
  if (
    Number.isFinite(height) && (!Number.isInteger(height) || height < minSize)
  ) {
    errors.push(`${path}.height: expected an integer >= ${minSize}`);
  }
  if (
    Number.isFinite(channels) &&
    (!Number.isInteger(channels) || channels < channelsMin ||
      channels > channelsMax)
  ) {
    errors.push(
      `${path}.channels: expected an integer in ${channelsMin}..${channelsMax}`,
    );
  }

  const layout = asString(obj, "layout", path, errors);
  if (layout && !MODEL_INPUT_LAYOUTS.includes(layout as ModelInputLayout)) {
    errors.push(
      `${path}.layout: expected one of ${MODEL_INPUT_LAYOUTS.join(", ")}`,
    );
  }
  const colorSpace = asString(obj, "color_space", path, errors);
  if (
    colorSpace && !MODEL_COLOR_SPACES.includes(colorSpace as ModelColorSpace)
  ) {
    errors.push(
      `${path}.color_space: expected one of ${MODEL_COLOR_SPACES.join(", ")}`,
    );
  }
  const normalize = parseNormalize(
    obj.normalize,
    Number.isFinite(channels) ? channels : 3,
    `${path}.normalize`,
    errors,
  );
  return {
    width,
    height,
    channels,
    layout: layout === "nhwc" ? "nhwc" : "nchw",
    color_space: colorSpace === "bgr" ? "bgr" : "rgb",
    normalize,
  };
}

const OUTPUT_FORMATS = new Set<string>(MODEL_OUTPUT_FORMATS);

function parseOutput(
  value: unknown,
  path: string,
  errors: string[],
): ModelManifestOutput {
  const obj = requireRecord(value, path, errors);
  const format = asString(obj, "format", path, errors);
  if (format && !OUTPUT_FORMATS.has(format)) {
    errors.push(
      `${path}.format: expected one of ${[...OUTPUT_FORMATS].join(", ")}`,
    );
  }
  const classes = asFiniteNumber(obj, "classes", path, errors);
  const { classesMin, classesMax } = MODEL_MANIFEST_LIMITS.output;
  if (
    Number.isFinite(classes) &&
    (!Number.isInteger(classes) || classes < classesMin ||
      classes > classesMax)
  ) {
    errors.push(
      `${path}.classes: expected an integer in ${classesMin}..${classesMax}`,
    );
  }
  const minConfidence = asFiniteNumber(obj, "min_confidence", path, errors);
  if (
    Number.isFinite(minConfidence) &&
    (minConfidence < 0 || minConfidence > 1)
  ) {
    errors.push(`${path}.min_confidence: expected a number in [0, 1]`);
  }
  return {
    format: OUTPUT_FORMATS.has(format) ? format as ModelOutputFormat : "raw",
    classes,
    min_confidence: minConfidence,
    finite_smoke_passed: asBoolean(
      obj,
      "finite_smoke_passed",
      path,
      errors,
    ),
  };
}

function parseAudit(
  value: unknown,
  path: string,
  errors: string[],
): ModelManifestAudit {
  const obj = requireRecord(value, path, errors);
  const gateVersion = asFiniteNumber(obj, "gate_version", path, errors);
  const { gateVersionMin } = MODEL_MANIFEST_LIMITS.audit;
  if (
    Number.isFinite(gateVersion) &&
    (!Number.isInteger(gateVersion) || gateVersion < gateVersionMin)
  ) {
    errors.push(
      `${path}.gate_version: expected an integer >= ${gateVersionMin}`,
    );
  }
  const precision = asFiniteNumber(obj, "holdout_precision", path, errors);
  const recall = asFiniteNumber(obj, "holdout_recall", path, errors);
  for (
    const [name, value] of [
      ["holdout_precision", precision],
      ["holdout_recall", recall],
    ] as const
  ) {
    if (Number.isFinite(value) && (value < 0 || value > 1)) {
      errors.push(`${path}.${name}: expected a number in [0, 1]`);
    }
  }
  return {
    gate_version: gateVersion,
    train_video_ids_hash: asSha256(
      obj,
      "train_video_ids_hash",
      path,
      errors,
    ),
    eval_video_ids_hash: asSha256(obj, "eval_video_ids_hash", path, errors),
    zero_leakage: asBoolean(obj, "zero_leakage", path, errors),
    split_strategy: asString(obj, "split_strategy", path, errors),
    holdout_precision: precision,
    holdout_recall: recall,
    audit_passed: asBoolean(obj, "audit_passed", path, errors),
  };
}

/**
 * The one task id the runtime implements.
 *
 * `video-analyzer/schemas/model_manifest.schema.json` is the authority:
 * `properties.task.default` carries this value and `properties.task.pattern`
 * carries the accepted forms.  `model_manifest_schema.test.ts` asserts the two
 * stay equal, so the runtime constant and the published contract cannot drift
 * the way `assist_marker` vs `assist-marker` did (D0).
 */
export const MODEL_MANIFEST_TASK_CANONICAL = "assist-marker";

/**
 * Accepted task ids, case-insensitive: the canonical task and the class name
 * SpaceTB's Ultralytics export writes.  Anything else is refused.
 */
export const MODEL_MANIFEST_TASK_PATTERN = /^assist[-_]marker$/;

/**
 * Normalise a manifest task id for comparison: the export names it after the
 * class (`assist_marker`), the runtime after the task (`assist-marker`).
 */
export function normalizeModelTask(task: string): string {
  return task.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

/** Alias of {@link normalizeModelTask}, named for what it produces. */
export const canonicalModelTask = normalizeModelTask;

/** True when the runtime has an implementation for this manifest task. */
export function isSupportedModelTask(task: string): boolean {
  // Normalise first, so the loader is as lenient as `expectedTask` is: the
  // schema pins the canonical spelling, this accepts the already-exported ones.
  return MODEL_MANIFEST_TASK_PATTERN.test(normalizeModelTask(task));
}

/**
 * Structural validation.  A structurally valid manifest may still be
 * inadmissible (e.g. `zero_leakage: false`); the loader reports those with
 * dedicated error codes.
 */
export function parseModelManifest(raw: unknown): ModelManifest {
  const errors: string[] = [];
  const obj = requireRecord(raw, "$", errors);
  const schemaVersion = asFiniteNumber(obj, "schema_version", "$", errors);
  if (schemaVersion !== MODEL_MANIFEST_SCHEMA_VERSION) {
    errors.push(
      `$.schema_version: expected ${MODEL_MANIFEST_SCHEMA_VERSION}, got ${schemaVersion}`,
    );
  }
  const manifest: ModelManifest = {
    schema_version: MODEL_MANIFEST_SCHEMA_VERSION,
    model_id: asString(obj, "model_id", "$", errors),
    task: asString(obj, "task", "$", errors),
    onnx_sha256: asSha256(obj, "onnx_sha256", "$", errors),
    input: parseInput(obj.input, "$.input", errors),
    output: parseOutput(obj.output, "$.output", errors),
    audit: parseAudit(obj.audit, "$.audit", errors),
  };
  if (errors.length > 0) {
    throw new ModelManifestError(
      "manifest_invalid",
      `model manifest is invalid:\n${
        errors.map((line) => `- ${line}`).join("\n")
      }`,
      { issues: errors },
    );
  }
  // Structural validation passes, but this runtime only implements one task.
  // Refusing here (not just in `expectedTask`) means a caller that forgets to
  // pass `expectedTask` still cannot load another model's artifact.
  if (!isSupportedModelTask(manifest.task)) {
    throw new ModelManifestError(
      "unsupported_model_contract",
      `$.task: "${manifest.task}" is not a task this runtime implements ` +
        `(expected "${MODEL_MANIFEST_TASK_CANONICAL}"; the exported class name ` +
        `"assist_marker" is normalised, anything else is refused)`,
      {
        expected: MODEL_MANIFEST_TASK_CANONICAL,
        actual: manifest.task,
        issues: [`$.task: unsupported task "${manifest.task}"`],
      },
    );
  }
  return manifest;
}

/** `assist-yolo.onnx` -> `assist-yolo.manifest.json` in the same directory. */
export function manifestPathForModel(modelPath: string): string {
  if (/\.onnx$/i.test(modelPath)) {
    return modelPath.replace(/\.onnx$/i, MODEL_MANIFEST_SUFFIX);
  }
  return `${modelPath}${MODEL_MANIFEST_SUFFIX}`;
}

export function isManifestPathBesideModel(
  modelPath: string,
  manifestPath: string,
): boolean {
  if (!manifestPath.endsWith(MODEL_MANIFEST_SUFFIX)) return false;
  return resolve(dirname(modelPath)) === resolve(dirname(manifestPath));
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  // Copy into a freshly allocated buffer so the digest accepts a plain
  // ArrayBuffer regardless of the caller's SharedArrayBuffer-compatible type.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function fileSha256(path: string): Promise<string> {
  const bytes = await Deno.readFile(path);
  return await sha256Hex(bytes);
}

/** Digest of a recording-id set; order-independent and duplicate-free. */
export async function videoIdsHash(ids: readonly string[]): Promise<string> {
  const sorted = [...new Set(ids)].sort();
  return await sha256Hex(new TextEncoder().encode(JSON.stringify(sorted)));
}

export function checkFiniteTensor(
  data: ArrayLike<number>,
): FiniteTensorCheck {
  let nonFinite = 0;
  let firstIndex: number | null = null;
  for (let i = 0; i < data.length; i++) {
    const value = data[i];
    if (Number.isFinite(value)) continue;
    nonFinite++;
    if (firstIndex === null) firstIndex = i;
  }
  return {
    finite: nonFinite === 0,
    total: data.length,
    nonFinite,
    firstIndex,
  };
}

/** Throw on NaN / ±Infinity instead of decoding an empty detection set. */
export function assertFiniteTensor(
  data: ArrayLike<number>,
  modelId: string,
): FiniteTensorCheck {
  const check = checkFiniteTensor(data);
  if (!check.finite) throw new NonFiniteModelOutputError(modelId, check);
  return check;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

function requireAdmissible(
  manifest: ModelManifest,
  modelPath: string,
  manifestPath: string,
): void {
  if (manifest.audit.zero_leakage !== true) {
    throw new ModelManifestError(
      "zero_leakage_violation",
      `model ${manifest.model_id} has not proved zero train/hold-out leakage`,
      { modelPath, manifestPath, expected: "true", actual: "false" },
    );
  }
  if (manifest.audit.audit_passed !== true) {
    throw new ModelManifestError(
      "audit_not_passed",
      `model ${manifest.model_id} has no passing leakage/eval audit`,
      { modelPath, manifestPath, expected: "true", actual: "false" },
    );
  }
  if (manifest.output.finite_smoke_passed !== true) {
    throw new ModelManifestError(
      "finite_smoke_not_passed",
      `model ${manifest.model_id} has not passed the non-NaN/non-Inf smoke test`,
      { modelPath, manifestPath, expected: "true", actual: "false" },
    );
  }
}

/**
 * Resolve and verify the manifest for a model file.
 *
 * Strict mode throws `ModelManifestError`; there is no silent fallback.  The
 * `allowUnverified` flag is an explicit dev/test escape hatch that is still
 * routed through this function so the static guardrail stays meaningful.
 */
export async function loadVerifiedModelManifest(
  options: LoadModelManifestOptions,
): Promise<LoadedModelManifest> {
  const modelPath = options.modelPath;
  const manifestPath = options.manifestPath ?? manifestPathForModel(modelPath);
  const skipped: string[] = [];
  const log = options.log ?? (() => undefined);

  if (!(await fileExists(modelPath))) {
    throw new ModelManifestError(
      "onnx_missing",
      `model file not found: ${modelPath}`,
      { modelPath, manifestPath },
    );
  }
  const onnxSha256 = await fileSha256(modelPath);

  if (!(await fileExists(manifestPath))) {
    if (!options.allowUnverified) {
      throw new ModelManifestError(
        "manifest_missing",
        `model ${modelPath} has no sibling ${MODEL_MANIFEST_SUFFIX}; ` +
          `refusing to load an unadmitted ONNX artifact`,
        { modelPath, manifestPath },
      );
    }
    skipped.push("manifest_missing");
    log(
      `DEV: loaded ${modelPath} without a model manifest; ` +
        `run the audit gate before shipping`,
    );
    return {
      modelPath,
      manifestPath,
      manifest: null,
      onnxSha256,
      verified: false,
      skipped,
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(await Deno.readTextFile(manifestPath));
  } catch (error) {
    throw new ModelManifestError(
      "manifest_unreadable",
      `${manifestPath}: cannot read manifest JSON (${
        error instanceof Error ? error.message : String(error)
      })`,
      { modelPath, manifestPath },
    );
  }

  let manifest: ModelManifest;
  try {
    manifest = parseModelManifest(raw);
  } catch (error) {
    if (error instanceof ModelManifestError && !options.allowUnverified) {
      throw new ModelManifestError(error.code, error.message, {
        ...error.details,
        modelPath,
        manifestPath,
      });
    }
    skipped.push("manifest_invalid");
    log(
      `DEV: ${manifestPath} is invalid; continuing because ` +
        `allowUnverified is set (${
          error instanceof Error ? error.message : error
        })`,
    );
    return {
      modelPath,
      manifestPath,
      manifest: null,
      onnxSha256,
      verified: false,
      skipped,
    };
  }

  if (manifest.onnx_sha256.toLowerCase() !== onnxSha256) {
    if (!options.allowUnverified) {
      throw new ModelManifestError(
        "onnx_sha256_mismatch",
        `${modelPath}: SHA-256 does not match ${manifestPath} ` +
          `(manifest=${manifest.onnx_sha256}, actual=${onnxSha256})`,
        {
          modelPath,
          manifestPath,
          expected: manifest.onnx_sha256,
          actual: onnxSha256,
        },
      );
    }
    skipped.push("onnx_sha256_mismatch");
    log(`DEV: ${modelPath} SHA-256 differs from its manifest; continuing`);
  }

  if (
    options.expectedTask &&
    normalizeModelTask(manifest.task) !==
      normalizeModelTask(options.expectedTask)
  ) {
    throw new ModelManifestError(
      "unsupported_model_contract",
      `${modelPath}: manifest task "${manifest.task}" does not match ` +
        `"${options.expectedTask}" (task ids are compared after folding ` +
        `case and "-"/"_" separators)`,
      {
        modelPath,
        manifestPath,
        expected: options.expectedTask,
        actual: manifest.task,
      },
    );
  }

  if (manifest.audit.zero_leakage !== true) {
    if (!options.allowUnverified) {
      requireAdmissible(manifest, modelPath, manifestPath);
    }
    skipped.push("zero_leakage_violation");
  }
  if (manifest.audit.audit_passed !== true) {
    if (!options.allowUnverified) {
      requireAdmissible(manifest, modelPath, manifestPath);
    }
    skipped.push("audit_not_passed");
  }
  if (manifest.output.finite_smoke_passed !== true) {
    if (!options.allowUnverified) {
      requireAdmissible(manifest, modelPath, manifestPath);
    }
    skipped.push("finite_smoke_not_passed");
  }
  if (skipped.length > 0) {
    log(
      `DEV: ${manifestPath} skipped admission checks: ${skipped.join(", ")}`,
    );
    return {
      modelPath,
      manifestPath,
      manifest,
      onnxSha256,
      verified: false,
      skipped,
    };
  }

  return {
    modelPath,
    manifestPath,
    manifest,
    onnxSha256,
    verified: true,
    skipped: [],
  };
}
