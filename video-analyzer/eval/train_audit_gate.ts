/**
 * Hard pre-training leakage gate for YOLO / visual-model datasets.
 *
 * The unit of leakage is a recording, never a frame. Frames sampled from one
 * battle look almost identical, so a per-frame train/val split leaks the same
 * scene into both sides and every metric becomes an in-sample wiring check.
 *
 * This gate therefore:
 *   1. derives one `video_id` per entry (content hash, explicit id, or path),
 *   2. requires the train split to share zero `video_id`s with val/test/eval,
 *   3. rejects any recording that appears in two different splits,
 *   4. validates recording-level hold-out / K-fold folds, and
 *   5. exits non-zero with the conflicting ids instead of writing a pass.
 *
 * Run it before training:
 *   deno task audit:train --manifest video-analyzer/detect/data/meta.json
 */
import { dirname, resolve } from "node:path";
import { auditEvalReport } from "./eval_report.ts";
import {
  checkFiniteTensor,
  fileSha256,
  isManifestPathBesideModel,
  loadVerifiedModelManifest,
  manifestPathForModel,
  MODEL_MANIFEST_DEFAULT_MIN_PRECISION,
  type ModelManifest,
  ModelManifestError,
  parseModelManifest,
  videoIdsHash,
} from "../live_next/model_manifest.ts";

export type SplitRole = "train" | "val" | "test" | "eval";
export type AuditVerdict = "pass" | "fail" | "incomplete";
export type AuditMode = "split" | "kfold" | "invalid";

export interface DatasetFrame {
  /** Recording file name or `sha256:<hex>` content hash. */
  video_id: string;
  frame?: string;
  path?: string;
}

interface ParsedSplit {
  role: SplitRole;
  name: string;
  frames: DatasetFrame[];
}

interface ParsedFold {
  name: string;
  val: DatasetFrame[];
  train: DatasetFrame[] | null;
}

export interface ParsedManifest {
  mode: AuditMode;
  splits: ParsedSplit[];
  folds: ParsedFold[];
  videos: DatasetFrame[];
  errors: string[];
}

export interface LeakConflict {
  kind: "train_eval" | "eval_eval";
  video_id: string;
  splits: string[];
}

export interface FoldAuditIssue {
  code: string;
  severity: "leak" | "incomplete";
  message: string;
  video_id?: string;
  folds?: string[];
}

export interface SplitSummary {
  role: SplitRole;
  entries: number;
  videos: string[];
}

export interface FoldSummary {
  name: string;
  val_entries: number;
  train_entries: number | null;
  videos: string[];
}

export interface TrainAuditResult {
  tool: "train_audit_gate";
  schema_version: number;
  generated_at: string;
  source: string | null;
  mode: AuditMode;
  verdict: AuditVerdict;
  exit_code: 0 | 1 | 2;
  checked_entries: number;
  checked_videos: number;
  splits: Record<string, SplitSummary>;
  folds: FoldSummary[];
  conflicts: LeakConflict[];
  fold_conflicts: FoldAuditIssue[];
  errors: string[];
}

const ROLE_ALIASES: Record<string, SplitRole> = {
  train: "train",
  training: "train",
  val: "val",
  valid: "val",
  validation: "val",
  dev: "val",
  test: "test",
  holdout: "test",
  "hold-out": "test",
  eval: "eval",
  evaluation: "eval",
};

const EVAL_ROLES: SplitRole[] = ["val", "test", "eval"];

const GENERIC_DIRS = new Set([
  "data",
  "dataset",
  "datasets",
  "eval",
  "evaluation",
  "frame",
  "frames",
  "holdout",
  "image",
  "images",
  "img",
  "imgs",
  "label",
  "labeled",
  "labels",
  "out",
  "output",
  "outputs",
  "raw",
  "screenshots",
  "test",
  "tests",
  "train",
  "training",
  "val",
  "valid",
  "validation",
]);

const GENERIC_WORD = /^(?:frame|frm|img|image|sample|shot)$/i;
const GENERIC_STEM = /^(?:frame|frm|img|image|sample|shot)?[_\-. ]?\d+$/i;
const FRAME_SUFFIX =
  /(?:[_\-. ](?:frame|frm|img|image|sample|shot)?[_\-. ]?\d{3,})$/i;
const HASH_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;
const HASH_FIELDS = [
  "content_sha256",
  "video_sha256",
  "video_hash",
  "content_hash",
  "sha256",
] as const;

function posix(path: string): string {
  return path.replaceAll("\\", "/");
}

function isHash(value: string): boolean {
  return HASH_RE.test(value.trim());
}

function hashId(value: string): string {
  const match = HASH_RE.exec(value.trim());
  return match ? `sha256:${match[1].toLowerCase()}` : value.trim();
}

/**
 * Derive a recording id from a frame/media path.
 *
 * Order of preference:
 *   1. the basename with frame index and extension stripped
 *   2. the nearest parent directory that is not a generic container
 *      (`frames/`, `data/`, `train/`, ...)
 *
 * A bare `0001.jpg` with no useful parent yields an empty string; callers must
 * treat that as a parse error rather than silently grouping unrelated frames.
 */
export function videoIdFromPath(input: string): string {
  const norm = posix(input.trim()).replace(/^(?:\.\/)+/, "").replace(
    /\/+$/,
    "",
  );
  if (!norm) return "";
  const segments = norm.split("/").filter((segment) => segment !== "");
  const file = segments.pop() ?? "";
  const dot = file.lastIndexOf(".");
  const stem = dot > 0 ? file.slice(0, dot) : file;
  const stripped = stem.replace(FRAME_SUFFIX, "").trim();
  const own = (stripped || stem).trim();
  if (own && !GENERIC_WORD.test(own) && !GENERIC_STEM.test(own)) return own;

  for (let i = segments.length - 1; i >= 0; i--) {
    const parent = segments[i].trim();
    if (!parent || GENERIC_DIRS.has(parent.toLowerCase())) continue;
    if (GENERIC_WORD.test(parent) || GENERIC_STEM.test(parent)) continue;
    return parent;
  }
  return "";
}

function normalizeVideoId(value: string, location: string, errors: string[]) {
  const trimmed = value.trim();
  if (!trimmed) {
    errors.push(`${location}: missing video_id`);
    return "";
  }
  return isHash(trimmed) ? hashId(trimmed) : trimmed;
}

function pickHash(
  obj: Record<string, unknown>,
  location: string,
  errors: string[],
): string | null {
  let chosen: string | null = null;
  for (const field of HASH_FIELDS) {
    if (!Object.hasOwn(obj, field)) continue;
    const raw = obj[field];
    if (raw === null || raw === undefined) continue;
    if (typeof raw !== "string" || !isHash(raw)) {
      errors.push(
        `${location}.${field}: expected a 64-hex SHA-256 string`,
      );
      continue;
    }
    const normalized = hashId(raw);
    if (chosen !== null && chosen !== normalized) {
      errors.push(
        `${location}: conflicting content hashes (${chosen} vs ${normalized})`,
      );
      continue;
    }
    chosen = normalized;
  }
  return chosen;
}

function firstPathLike(obj: Record<string, unknown>): string | null {
  for (const key of ["path", "file", "frame_path", "video", "recording"]) {
    const value = obj[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return null;
}

function parseFrameEntry(
  raw: unknown,
  location: string,
  errors: string[],
): DatasetFrame | null {
  if (typeof raw === "string") {
    const value = raw.trim();
    if (!value) {
      errors.push(`${location}: empty entry`);
      return null;
    }
    if (isHash(value)) return { video_id: hashId(value) };
    const id = normalizeVideoId(videoIdFromPath(value), location, errors);
    if (!id) return null;
    return { video_id: id, path: value };
  }

  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push(`${location}: expected a string or object entry`);
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const hash = pickHash(obj, location, errors);

  let explicit = "";
  if (Object.hasOwn(obj, "video_id")) {
    if (typeof obj.video_id !== "string") {
      errors.push(`${location}.video_id: expected a string`);
    } else {
      explicit = normalizeVideoId(obj.video_id, location, errors);
    }
  }

  const path = firstPathLike(obj);
  let derived = "";
  if (path) {
    derived = normalizeVideoId(videoIdFromPath(path), location, errors);
  }

  // A content hash is the strongest identity: the same recording renamed
  // between splits must still collide.
  const videoId = hash ?? explicit ?? derived;
  if (!videoId) {
    errors.push(
      `${location}: cannot derive video_id; set video_id, content_sha256 or a recording path`,
    );
    return null;
  }

  const frameRaw = obj.frame ?? obj.frame_index ?? obj.t;
  const frame = typeof frameRaw === "string" || typeof frameRaw === "number"
    ? String(frameRaw)
    : undefined;
  const entry: DatasetFrame = { video_id: videoId };
  if (frame !== undefined) entry.frame = frame;
  if (path) entry.path = path;
  return entry;
}

function parseFrameList(
  raw: unknown,
  location: string,
  errors: string[],
): DatasetFrame[] {
  let list: unknown[];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const container = obj.frames ?? obj.entries ?? obj.records ?? obj.files;
    if (!Array.isArray(container)) {
      errors.push(`${location}: expected a frames array`);
      return [];
    }
    list = container;
  } else {
    errors.push(`${location}: expected a frames array`);
    return [];
  }

  const frames: DatasetFrame[] = [];
  for (let i = 0; i < list.length; i++) {
    const entry = parseFrameEntry(list[i], `${location}[${i}]`, errors);
    if (entry) frames.push(entry);
  }
  return frames;
}

function canonicalRole(key: string): SplitRole | null {
  return ROLE_ALIASES[key.trim().toLowerCase()] ?? null;
}

function addSplit(
  splits: ParsedSplit[],
  role: SplitRole,
  name: string,
  frames: DatasetFrame[],
  errors: string[],
): void {
  const existing = splits.find((split) => split.role === role);
  if (existing) {
    errors.push(
      `duplicate split role "${role}" (${existing.name} and ${name}); keep one name per role`,
    );
    return;
  }
  splits.push({ role, name, frames });
}

function parseSplitMap(
  value: Record<string, unknown>,
  location: string,
  splits: ParsedSplit[],
  errors: string[],
): void {
  for (const [key, raw] of Object.entries(value)) {
    const role = canonicalRole(key);
    if (!role) {
      errors.push(`${location}.${key}: unknown split name`);
      continue;
    }
    addSplit(
      splits,
      role,
      key,
      parseFrameList(raw, `${location}.${key}`, errors),
      errors,
    );
  }
}

function parseSplitArray(
  value: unknown[],
  location: string,
  splits: ParsedSplit[],
  errors: string[],
): void {
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`${location}[${i}]: expected a split object`);
      continue;
    }
    const obj = item as Record<string, unknown>;
    const rawName = obj.name ?? obj.role ?? obj.split;
    if (typeof rawName !== "string") {
      errors.push(`${location}[${i}]: split is missing name/role`);
      continue;
    }
    const role = canonicalRole(rawName);
    if (!role) {
      errors.push(`${location}[${i}]: unknown split role "${rawName}"`);
      continue;
    }
    addSplit(
      splits,
      role,
      rawName,
      parseFrameList(item, `${location}[${i}]`, errors),
      errors,
    );
  }
}

function parseVideos(
  raw: unknown,
  location: string,
  errors: string[],
): DatasetFrame[] {
  if (!Array.isArray(raw)) {
    errors.push(`${location}: expected a videos array`);
    return [];
  }
  const videos: DatasetFrame[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const entry = parseFrameEntry(raw[i], `${location}[${i}]`, errors);
    if (!entry) continue;
    if (seen.has(entry.video_id)) continue;
    seen.add(entry.video_id);
    videos.push({ video_id: entry.video_id });
  }
  return videos;
}

function parseFolds(
  raw: unknown[],
  location: string,
  errors: string[],
): ParsedFold[] {
  const folds: ParsedFold[] = [];
  const names = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`${location}[${i}]: expected a fold object`);
      continue;
    }
    const obj = item as Record<string, unknown>;
    const rawName = obj.name ?? obj.id ?? obj.fold;
    const name = typeof rawName === "string" && rawName.trim()
      ? rawName.trim()
      : `fold_${i}`;
    if (names.has(name)) {
      errors.push(`${location}[${i}]: duplicate fold name "${name}"`);
      continue;
    }
    names.add(name);

    const valRaw = obj.val ?? obj.validation ?? obj.valid;
    if (valRaw === undefined) {
      errors.push(
        `${location}[${i}] (${name}): fold has no val/validation list`,
      );
      continue;
    }
    const val = parseFrameList(
      valRaw,
      `${location}[${i}].val`,
      errors,
    );
    const trainRaw = obj.train ?? obj.training;
    const train = trainRaw === undefined
      ? null
      : parseFrameList(trainRaw, `${location}[${i}].train`, errors);
    folds.push({ name, val, train });
  }
  return folds;
}

/**
 * Parse a dataset manifest.
 *
 * Accepted shapes:
 *   { "splits": { "train": [...], "val": [...], "test": [...] } }
 *   { "splits": [ { "name": "train", "frames": [...] } ] }
 *   { "train": [...], "val": [...], "test": [...] }
 *   { "videos": [...], "folds": [ { "name": "fold0", "val": [...] } ] }
 *
 * Entries are strings (`"recordings/m1129/frame_0001.jpg"`, `"m1129"`,
 * `"sha256:<hex>"`) or objects with `video_id`, `content_sha256`/`sha256`
 * and/or `path`.
 */
export function parseDatasetManifest(raw: unknown): ParsedManifest {
  const errors: string[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      mode: "invalid",
      splits: [],
      folds: [],
      videos: [],
      errors: ["manifest must be a JSON object"],
    };
  }
  const obj = raw as Record<string, unknown>;
  const hasFolds = Object.hasOwn(obj, "folds");
  const hasSplits = Object.hasOwn(obj, "splits");
  if (hasFolds && hasSplits) {
    errors.push("manifest cannot mix `splits` and `folds`");
  }

  const splits: ParsedSplit[] = [];
  if (hasSplits) {
    if (Array.isArray(obj.splits)) {
      parseSplitArray(obj.splits, "splits", splits, errors);
    } else if (
      obj.splits !== null && typeof obj.splits === "object" &&
      !Array.isArray(obj.splits)
    ) {
      parseSplitMap(
        obj.splits as Record<string, unknown>,
        "splits",
        splits,
        errors,
      );
    } else {
      errors.push("splits must be an object or array");
    }
  } else if (!hasFolds) {
    for (const [key, value] of Object.entries(obj)) {
      const role = canonicalRole(key);
      if (!role) continue;
      addSplit(
        splits,
        role,
        key,
        parseFrameList(value, key, errors),
        errors,
      );
    }
  }

  const folds = hasFolds
    ? Array.isArray(obj.folds)
      ? parseFolds(obj.folds, "folds", errors)
      : (errors.push("folds must be an array"), [])
    : [];
  if (hasFolds && folds.length === 0 && !errors.length) {
    errors.push("folds must contain at least one fold");
  }

  const videos = Object.hasOwn(obj, "videos")
    ? parseVideos(obj.videos, "videos", errors)
    : [];

  const mode: AuditMode = splits.length > 0 && folds.length > 0
    ? "invalid"
    : folds.length > 0
    ? "kfold"
    : splits.length > 0
    ? "split"
    : "invalid";
  if (mode === "invalid" && !errors.length) {
    errors.push("manifest declares no train/val/test splits or folds");
  }
  return { mode, splits, folds, videos, errors };
}

function splitNames(names: Iterable<string>): string[] {
  const rank = (name: string): number => {
    const role = canonicalRole(name);
    return role ? ["train", "val", "test", "eval"].indexOf(role) : 99;
  };
  return Array.from(new Set(names)).sort((a, b) =>
    rank(a) - rank(b) || a.localeCompare(b)
  );
}

function sortConflicts(conflicts: LeakConflict[]): LeakConflict[] {
  return conflicts.sort((a, b) => a.video_id.localeCompare(b.video_id));
}

function baseResult(
  source: string | null,
  mode: AuditMode,
): TrainAuditResult {
  return {
    tool: "train_audit_gate",
    schema_version: 1,
    generated_at: new Date().toISOString(),
    source,
    mode,
    verdict: "incomplete",
    exit_code: 2,
    checked_entries: 0,
    checked_videos: 0,
    splits: {},
    folds: [],
    conflicts: [],
    fold_conflicts: [],
    errors: [],
  };
}

function finalize(result: TrainAuditResult): TrainAuditResult {
  const hasLeak = result.conflicts.length > 0 ||
    result.fold_conflicts.some((issue) => issue.severity === "leak");
  if (hasLeak) {
    result.verdict = "fail";
    result.exit_code = 1;
    return result;
  }
  if (result.errors.length > 0 || result.fold_conflicts.length > 0) {
    result.verdict = "incomplete";
    result.exit_code = 2;
    return result;
  }
  result.verdict = "pass";
  result.exit_code = 0;
  return result;
}

function auditSplits(
  manifest: ParsedManifest,
  result: TrainAuditResult,
): void {
  const owners = new Map<string, Set<string>>();
  const rolesSeen = new Set<SplitRole>();

  for (const split of manifest.splits) {
    rolesSeen.add(split.role);
    const unique = new Set(split.frames.map((frame) => frame.video_id));
    result.splits[split.role] = {
      role: split.role,
      entries: split.frames.length,
      videos: Array.from(unique).sort(),
    };
    result.checked_entries += split.frames.length;
    if (split.frames.length === 0) {
      result.errors.push(`split "${split.role}" has no frames`);
    }
    for (const frame of split.frames) {
      const set = owners.get(frame.video_id) ?? new Set<string>();
      set.add(split.role);
      owners.set(frame.video_id, set);
    }
  }

  result.checked_videos = owners.size;
  if (!rolesSeen.has("train")) {
    result.errors.push("manifest has no train split");
  }
  if (!EVAL_ROLES.some((role) => rolesSeen.has(role))) {
    result.errors.push("manifest has no val/test/eval split");
  }

  const conflicts: LeakConflict[] = [];
  for (const [videoId, set] of owners) {
    if (set.size < 2) continue;
    const splits = splitNames(set);
    conflicts.push({
      kind: splits.includes("train") ? "train_eval" : "eval_eval",
      video_id: videoId,
      splits,
    });
  }
  result.conflicts = sortConflicts(conflicts);
}

function auditFolds(
  manifest: ParsedManifest,
  result: TrainAuditResult,
): void {
  const allVideos = new Set(manifest.videos.map((video) => video.video_id));
  const owners = new Map<string, string[]>();
  const valIds = new Set<string>();

  for (const fold of manifest.folds) {
    const valUnique = new Set(fold.val.map((frame) => frame.video_id));
    const trainIds = fold.train
      ? new Set(fold.train.map((frame) => frame.video_id))
      : null;
    result.folds.push({
      name: fold.name,
      val_entries: fold.val.length,
      train_entries: fold.train ? fold.train.length : null,
      videos: Array.from(valUnique).sort(),
    });
    result.checked_entries += fold.val.length +
      (fold.train ? fold.train.length : 0);
    if (fold.val.length === 0) {
      result.errors.push(`fold "${fold.name}" has an empty val list`);
    }

    for (const videoId of valUnique) {
      valIds.add(videoId);
      const list = owners.get(videoId) ?? [];
      list.push(fold.name);
      owners.set(videoId, list);
    }

    if (trainIds) {
      const overlap = Array.from(trainIds).filter((id) => valUnique.has(id));
      for (const videoId of overlap.sort()) {
        result.conflicts.push({
          kind: "train_eval",
          video_id: videoId,
          splits: [`fold:${fold.name}:train`, `fold:${fold.name}:val`],
        });
      }
      if (allVideos.size > 0) {
        const wrong = Array.from(trainIds).filter((id) => !allVideos.has(id));
        for (const videoId of wrong.sort()) {
          result.fold_conflicts.push({
            code: "fold_train_unknown_video",
            severity: "incomplete",
            message:
              `fold "${fold.name}" train lists ${videoId}, which is not in videos`,
            video_id: videoId,
            folds: [fold.name],
          });
        }
        const missing = Array.from(allVideos).filter((id) =>
          !trainIds.has(id) && !valUnique.has(id)
        );
        for (const videoId of missing.sort()) {
          result.fold_conflicts.push({
            code: "fold_train_not_complement",
            severity: "incomplete",
            message: `fold "${fold.name}" train+val does not cover ${videoId}`,
            video_id: videoId,
            folds: [fold.name],
          });
        }
      }
    }
  }

  result.checked_videos = new Set([...allVideos, ...owners.keys()]).size;
  result.conflicts = sortConflicts(result.conflicts);

  for (const [videoId, folds] of owners) {
    if (folds.length > 1) {
      result.fold_conflicts.push({
        code: "video_in_multiple_folds",
        severity: "leak",
        message:
          `${videoId} appears in ${folds.length} validation folds; a recording must be held out exactly once`,
        video_id: videoId,
        folds: folds.sort(),
      });
    }
  }

  if (allVideos.size === 0) {
    const anyExplicitTrain = manifest.folds.some((fold) => fold.train !== null);
    if (!anyExplicitTrain) {
      result.errors.push(
        "K-fold manifest needs a top-level videos list or explicit train lists",
      );
    }
  } else {
    for (const videoId of Array.from(allVideos).sort()) {
      if (!valIds.has(videoId)) {
        result.fold_conflicts.push({
          code: "video_unassigned_to_fold",
          severity: "incomplete",
          message:
            `${videoId} is not in any fold validation list, so its hold-out status is undefined`,
          video_id: videoId,
        });
      }
    }
  }
}

/**
 * Audit a manifest object. Never throws for dataset problems: the result
 * carries the verdict and the exact conflicting ids.
 */
export function auditManifest(
  raw: unknown,
  opts: { source?: string } = {},
): TrainAuditResult {
  const manifest = parseDatasetManifest(raw);
  const result = baseResult(opts.source ?? null, manifest.mode);
  result.errors.push(...manifest.errors);

  if (manifest.mode === "split") {
    auditSplits(manifest, result);
  } else if (manifest.mode === "kfold") {
    auditFolds(manifest, result);
  }
  return finalize(result);
}

export class ManifestAuditInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManifestAuditInputError";
  }
}

export async function loadManifest(path: string): Promise<unknown> {
  const text = await Deno.readTextFile(path);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ManifestAuditInputError(
      `${path}: invalid JSON (${
        error instanceof Error ? error.message : String(error)
      })`,
    );
  }
}

/**
 * Refuse to persist a "pass" row that still carries leakage.
 *
 * The audit already guarantees this, but writing reports is the boundary where
 * a downstream bug could otherwise turn a red gate into a green artifact.
 */
export async function writeAuditReport(
  path: string,
  result: TrainAuditResult,
): Promise<void> {
  if (result.conflicts.length > 0 && result.verdict === "pass") {
    throw new ManifestAuditInputError(
      "refusing to write a passing audit report with recording conflicts",
    );
  }
  await Deno.mkdir(dirname(resolve(path)), { recursive: true });
  await Deno.writeTextFile(
    path,
    JSON.stringify(result, null, 2) + "\n",
  );
}

export function formatAudit(result: TrainAuditResult): string {
  const lines = [
    `Train audit — ${result.verdict.toUpperCase()} (${result.mode})`,
    `source: ${result.source ?? "(in-memory)"}`,
    `entries: ${result.checked_entries} across ${result.checked_videos} recording(s)`,
  ];
  for (const split of Object.values(result.splits)) {
    lines.push(
      `  ${split.role}: ${split.entries} entries / ${split.videos.length} videos`,
    );
  }
  for (const fold of result.folds) {
    lines.push(
      `  ${fold.name}: val ${fold.val_entries} / train ${
        fold.train_entries ?? "implicit"
      }`,
    );
  }
  if (result.conflicts.length > 0) {
    lines.push("Leakage conflicts:");
    for (const conflict of result.conflicts) {
      lines.push(
        `  - ${conflict.video_id}: ${conflict.splits.join(", ")} (${
          conflict.kind === "train_eval"
            ? "train-on-eval"
            : "eval-split overlap"
        })`,
      );
    }
  }
  if (result.fold_conflicts.length > 0) {
    lines.push("Fold issues:");
    for (const issue of result.fold_conflicts) {
      lines.push(`  - [${issue.severity}] ${issue.message}`);
    }
  }
  if (result.errors.length > 0) {
    lines.push("Errors:");
    for (const error of result.errors) lines.push(`  - ${error}`);
  }
  if (result.verdict === "pass") {
    lines.push(
      "No recording appears in more than one split; hold-out grouping is intact.",
    );
  }
  return lines.join("\n");
}

function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

// ---------------------------------------------------------------------------
// Model Artifact Manifest signing / verification
//
// A manifest is only issued when every admission gate is green:
//   1. the leakage audit passed and records zero train/hold-out overlap,
//   2. the evaluation report is complete and admissible,
//   3. hold-out precision clears the minimum threshold,
//   4. the exported ONNX passed a non-NaN / non-Inf finite-value smoke test.
// The ONNX bytes are hashed at signing time so a later stale copy cannot be
// loaded under the same manifest.
// ---------------------------------------------------------------------------

export interface ManifestInputOptions {
  width: number;
  height: number;
  channels?: number;
  layout?: "nchw" | "nhwc";
  color_space?: "rgb" | "bgr";
  normalize?: {
    scale?: number;
    mean?: number[];
    std?: number[];
  };
}

export interface ManifestOutputOptions {
  format?: "yolo-v8-attributes" | "yolo-v8-anchors" | "raw";
  classes?: number;
  min_confidence?: number;
}

export interface EmitManifestOptions {
  /** Parsed `train_audit_gate` report. */
  audit: unknown;
  /** Parsed evaluation report (`metrics`, jitter, galleries). */
  report: unknown;
  /** Parsed finite smoke artifact. */
  smoke: unknown;
  onnxPath: string;
  modelId: string;
  task?: string;
  input: ManifestInputOptions;
  output?: ManifestOutputOptions;
  minPrecision?: number;
  gateVersion?: number;
  splitStrategy?: string;
}

export interface ManifestIssue {
  code: string;
  message: string;
}

export type BuildManifestResult =
  | { ok: true; manifest: ModelManifest; onnxSha256: string }
  | { ok: false; issues: ManifestIssue[] };

export interface FiniteSmokeResult {
  passed: boolean;
  checked: number;
  issues: string[];
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function numericArray(raw: unknown): number[] | null {
  if (!Array.isArray(raw)) return null;
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item !== "number") return null;
    out.push(item);
  }
  return out;
}

/**
 * Accept either a raw output dump (`values` / `data` / flattened `outputs`) or
 * an explicit upstream verdict (`finite_smoke_passed: true`).  Anything else is
 * not evidence and therefore does not pass.
 */
export function evaluateFiniteSmoke(raw: unknown): FiniteSmokeResult {
  const record = recordOf(raw);
  if (!record) {
    return {
      passed: false,
      checked: 0,
      issues: ["finite smoke artifact must be a JSON object"],
    };
  }
  let values: number[] | null = null;
  if (Array.isArray(record.values)) values = numericArray(record.values);
  else if (Array.isArray(record.data)) values = numericArray(record.data);
  else if (Array.isArray(record.outputs)) {
    const flat: number[] = [];
    for (const entry of record.outputs) {
      const nested = numericArray(entry);
      if (nested) flat.push(...nested);
      else if (typeof entry === "number") flat.push(entry);
      else {
        flat.length = 0;
        break;
      }
    }
    values = flat.length > 0 ? flat : null;
  }

  if (values) {
    if (values.length === 0) {
      return {
        passed: false,
        checked: 0,
        issues: ["finite smoke values array is empty"],
      };
    }
    const check = checkFiniteTensor(values);
    return {
      passed: check.finite,
      checked: check.total,
      issues: check.finite ? [] : [
        `finite smoke found ${check.nonFinite}/${check.total} non-finite output values`,
      ],
    };
  }

  if (typeof record.finite_smoke_passed === "boolean") {
    return record.finite_smoke_passed
      ? { passed: true, checked: 0, issues: [] }
      : {
        passed: false,
        checked: 0,
        issues: ["finite_smoke_passed is false"],
      };
  }
  if (typeof record.passed === "boolean") {
    return record.passed
      ? { passed: true, checked: 0, issues: [] }
      : { passed: false, checked: 0, issues: ["smoke passed is false"] };
  }
  return {
    passed: false,
    checked: 0,
    issues: [
      "finite smoke needs finite values (values/data/outputs) or an explicit finite_smoke_passed boolean",
    ],
  };
}

function splitVideos(
  splits: Record<string, unknown>,
  roles: readonly string[],
): string[] {
  const out: string[] = [];
  for (const role of roles) {
    const split = recordOf(splits[role]);
    if (!split) continue;
    const videos = split.videos;
    if (!Array.isArray(videos)) continue;
    for (const id of videos) {
      if (typeof id === "string" && id.trim()) out.push(id.trim());
    }
  }
  return out;
}

interface AuditEvidence {
  trainIds: string[];
  evalIds: string[];
  zeroLeakage: boolean;
  splitStrategy: string;
}

function readAuditEvidence(
  raw: unknown,
  issues: ManifestIssue[],
): AuditEvidence | null {
  const report = recordOf(raw);
  if (!report) {
    issues.push({
      code: "audit.invalid",
      message: "leakage audit report must be a JSON object",
    });
    return null;
  }
  if (report.verdict !== "pass" || report.exit_code !== 0) {
    issues.push({
      code: "audit.not_passed",
      message: `leakage audit verdict is ${String(report.verdict)} (exit ${
        String(report.exit_code)
      }); a manifest needs a passing audit`,
    });
  }
  const conflicts = Array.isArray(report.conflicts) ? report.conflicts : [];
  if (conflicts.length > 0) {
    issues.push({
      code: "audit.conflicts",
      message:
        `leakage audit records ${conflicts.length} recording conflict(s)`,
    });
  }
  const foldConflicts = Array.isArray(report.fold_conflicts)
    ? report.fold_conflicts
    : [];
  if (
    foldConflicts.some((entry) => recordOf(entry)?.severity === "leak")
  ) {
    issues.push({
      code: "audit.fold_conflicts",
      message: "leakage audit records a K-fold hold-out leak",
    });
  }

  const splits = recordOf(report.splits) ?? {};
  const trainIds = splitVideos(splits, ["train"]);
  const evalIds = splitVideos(splits, ["val", "test", "eval"]);
  if (trainIds.length === 0) {
    issues.push({
      code: "audit.train_missing",
      message: "leakage audit has no train recording ids",
    });
  }
  if (evalIds.length === 0) {
    issues.push({
      code: "audit.eval_missing",
      message: "leakage audit has no held-out recording ids",
    });
  }
  const evalSet = new Set(evalIds);
  const overlap = trainIds.filter((id) => evalSet.has(id));
  const zeroLeakage = conflicts.length === 0 &&
    overlap.length === 0 &&
    report.verdict === "pass";
  if (!zeroLeakage) {
    issues.push({
      code: "audit.zero_leakage",
      message: overlap.length > 0
        ? `train recordings also appear in hold-out: ${overlap.join(", ")}`
        : "leakage audit did not prove zero leakage",
    });
  }

  const folds = Array.isArray(report.folds) ? report.folds : [];
  return {
    trainIds,
    evalIds,
    zeroLeakage,
    splitStrategy: folds.length > 0 ? "recording-kfold" : "recording-holdout",
  };
}

/**
 * Build (but do not write) an admissible manifest.  Never throws for a red
 * gate: the caller gets every blocking issue at once.
 */
export async function buildModelManifest(
  options: EmitManifestOptions,
): Promise<BuildManifestResult> {
  const issues: ManifestIssue[] = [];
  const minPrecision = options.minPrecision ??
    MODEL_MANIFEST_DEFAULT_MIN_PRECISION;
  if (!(minPrecision >= 0 && minPrecision <= 1)) {
    issues.push({
      code: "threshold.invalid",
      message: `min precision must be in [0, 1], got ${minPrecision}`,
    });
  }

  const audit = readAuditEvidence(options.audit, issues);
  const evalAudit = await auditEvalReport(options.report);
  if (!evalAudit.admissible || evalAudit.verdict !== "pass") {
    issues.push({
      code: "report.inadmissible",
      message:
        `evaluation report is not admissible (verdict ${evalAudit.verdict}); ` +
        evalAudit.issues.map((entry) => entry.code).join(", "),
    });
  }
  if (evalAudit.precision === null) {
    issues.push({
      code: "report.precision_missing",
      message: "evaluation report has no hold-out precision",
    });
  } else if (evalAudit.precision < minPrecision) {
    issues.push({
      code: "report.precision_below_threshold",
      message:
        `hold-out precision ${evalAudit.precision} is below the ${minPrecision} threshold`,
    });
  }
  if (evalAudit.recall === null) {
    issues.push({
      code: "report.recall_missing",
      message: "evaluation report has no hold-out recall",
    });
  }

  const smoke = evaluateFiniteSmoke(options.smoke);
  if (!smoke.passed) {
    issues.push({
      code: "smoke.not_passed",
      message: smoke.issues.join("; "),
    });
  }

  if (issues.length > 0 || !audit) return { ok: false, issues };

  let onnxSha256: string;
  try {
    onnxSha256 = await fileSha256(options.onnxPath);
  } catch (error) {
    issues.push({
      code: "onnx.unreadable",
      message: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, issues };
  }

  const input = options.input;
  const output = options.output ?? {};
  const channels = input.channels ?? 3;
  const raw: ModelManifest = {
    schema_version: 1,
    model_id: options.modelId,
    task: options.task ?? "assist-marker",
    onnx_sha256: onnxSha256,
    input: {
      width: input.width,
      height: input.height,
      channels,
      layout: input.layout ?? "nchw",
      color_space: input.color_space ?? "rgb",
      normalize: {
        scale: input.normalize?.scale ?? 1 / 255,
        mean: input.normalize?.mean ??
          Array.from({ length: channels }, () => 0),
        std: input.normalize?.std ?? Array.from({ length: channels }, () => 1),
      },
    },
    output: {
      format: output.format ?? "yolo-v8-attributes",
      classes: output.classes ?? 2,
      min_confidence: output.min_confidence ?? 0.35,
      finite_smoke_passed: true,
    },
    audit: {
      gate_version: options.gateVersion ?? 1,
      train_video_ids_hash: await videoIdsHash(audit.trainIds),
      eval_video_ids_hash: await videoIdsHash(audit.evalIds),
      zero_leakage: true,
      split_strategy: options.splitStrategy ?? audit.splitStrategy,
      holdout_precision: evalAudit.precision ?? 0,
      holdout_recall: evalAudit.recall ?? 0,
      audit_passed: true,
    },
  };
  try {
    return {
      ok: true,
      manifest: parseModelManifest(raw),
      onnxSha256,
    };
  } catch (error) {
    return {
      ok: false,
      issues: [{
        code: "manifest.invalid",
        message: error instanceof Error ? error.message : String(error),
      }],
    };
  }
}

async function readJson(path: string, label: string): Promise<unknown> {
  const text = await Deno.readTextFile(path);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ManifestAuditInputError(
      `${label} ${path}: invalid JSON (${
        error instanceof Error ? error.message : String(error)
      })`,
    );
  }
}

function usage(): string {
  return [
    "Train audit gate — reject recording-level train/eval leakage.",
    "",
    "Usage:",
    "  deno run -A video-analyzer/eval/train_audit_gate.ts --manifest <path> [--out <path>] [--json]",
    "  deno run -A video-analyzer/eval/train_audit_gate.ts emit-manifest --audit <report.json> --report <eval.json> --smoke <smoke.json> --onnx <model.onnx> --model-id <id> --input-width <w> --input-height <h> [--out <model.manifest.json>] [--min-precision 0.8]",
    "  deno run -A video-analyzer/eval/train_audit_gate.ts verify-manifest --manifest <model.manifest.json> [--onnx <model.onnx>]",
    "",
    "The manifest may declare `splits` or recording-level `folds`.",
    "Exit codes: 0 pass, 1 leakage / admission failure, 2 incomplete/invalid input.",
  ].join("\n");
}

function flagNumber(
  argv: string[],
  name: string,
): number | undefined {
  const raw = flagValue(argv, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : Number.NaN;
}

function inputOptionsFromFlags(
  argv: string[],
  issues: ManifestIssue[],
): ManifestInputOptions {
  const width = flagNumber(argv, "--input-width");
  const height = flagNumber(argv, "--input-height");
  if (width === undefined) {
    issues.push({
      code: "input.width_missing",
      message: "--input-width is required (no hard-coded resolution)",
    });
  } else if (!Number.isInteger(width) || width < 8) {
    issues.push({
      code: "input.width_invalid",
      message: "--input-width must be an integer >= 8",
    });
  }
  if (height === undefined) {
    issues.push({
      code: "input.height_missing",
      message: "--input-height is required (no hard-coded resolution)",
    });
  } else if (!Number.isInteger(height) || height < 8) {
    issues.push({
      code: "input.height_invalid",
      message: "--input-height must be an integer >= 8",
    });
  }
  const channels = flagNumber(argv, "--channels");
  return {
    width: width ?? 0,
    height: height ?? 0,
    channels: channels === undefined ? 3 : channels,
    layout: flagValue(argv, "--layout") === "nhwc" ? "nhwc" : "nchw",
    color_space: flagValue(argv, "--color-space") === "bgr" ? "bgr" : "rgb",
  };
}

/** `emit-manifest`: sign a manifest from green audit/report/smoke artifacts. */
export async function runEmitManifestCli(argv: string[]): Promise<number> {
  const issues: ManifestIssue[] = [];
  const auditPath = flagValue(argv, "--audit");
  const reportPath = flagValue(argv, "--report");
  const smokePath = flagValue(argv, "--smoke");
  const onnxPath = flagValue(argv, "--onnx");
  const modelId = flagValue(argv, "--model-id");
  if (!auditPath || !reportPath || !smokePath || !onnxPath) {
    console.error(usage());
    return 2;
  }
  if (!modelId) {
    issues.push({
      code: "model_id.missing",
      message: "--model-id is required",
    });
  }
  const input = inputOptionsFromFlags(argv, issues);
  const outPath = flagValue(argv, "--out") ?? manifestPathForModel(onnxPath);
  if (!isManifestPathBesideModel(onnxPath, outPath)) {
    issues.push({
      code: "manifest.location",
      message:
        `manifest must live beside the model as <model>.manifest.json: ${outPath}`,
    });
  }
  if (issues.length > 0) {
    for (const issue of issues) {
      console.error(`[${issue.code}] ${issue.message}`);
    }
    return 2;
  }

  let audit: unknown;
  let report: unknown;
  let smoke: unknown;
  try {
    audit = await readJson(auditPath, "audit report");
    report = await readJson(reportPath, "eval report");
    smoke = await readJson(smokePath, "finite smoke");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }

  const minPrecision = flagNumber(argv, "--min-precision");
  if (Number.isNaN(minPrecision)) {
    console.error("--min-precision must be a number");
    return 2;
  }
  const result = await buildModelManifest({
    audit,
    report,
    smoke,
    onnxPath,
    modelId: modelId ?? "",
    task: flagValue(argv, "--task") ?? "assist-marker",
    input,
    output: {
      format: (flagValue(argv, "--output-format") as
        | "yolo-v8-attributes"
        | "yolo-v8-anchors"
        | "raw"
        | undefined) ?? "yolo-v8-attributes",
      classes: flagNumber(argv, "--classes") ?? 2,
      min_confidence: flagNumber(argv, "--min-confidence") ?? 0.35,
    },
    minPrecision,
    gateVersion: flagNumber(argv, "--gate-version") ?? 1,
    splitStrategy: flagValue(argv, "--split-strategy"),
  });
  if (!result.ok) {
    for (const issue of result.issues) {
      console.error(`[${issue.code}] ${issue.message}`);
    }
    return 1;
  }

  await Deno.writeTextFile(
    outPath,
    JSON.stringify(result.manifest, null, 2) + "\n",
  );
  // Re-read through the runtime loader: signing and admission must agree.
  try {
    await loadVerifiedModelManifest({
      modelPath: onnxPath,
      manifestPath: outPath,
    });
  } catch (error) {
    console.error(
      `[verify.failed] ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return 1;
  }
  console.log(
    `manifest written: ${outPath} (sha256 ${result.onnxSha256})`,
  );
  return 0;
}

/** `verify-manifest`: check a manifest and the ONNX bytes it pins. */
export async function runVerifyManifestCli(argv: string[]): Promise<number> {
  const manifestPath = flagValue(argv, "--manifest");
  if (!manifestPath) {
    console.error(usage());
    return 2;
  }
  let onnxPath = flagValue(argv, "--onnx");
  if (!onnxPath && manifestPath.endsWith(".manifest.json")) {
    onnxPath = `${manifestPath.slice(0, -".manifest.json".length)}.onnx`;
  }
  if (!onnxPath) {
    console.error("--onnx is required when the manifest name is ambiguous");
    return 2;
  }
  try {
    const loaded = await loadVerifiedModelManifest({
      modelPath: onnxPath,
      manifestPath,
    });
    const manifest = loaded.manifest;
    if (argv.includes("--json")) {
      console.log(JSON.stringify(
        {
          ok: true,
          manifest_path: loaded.manifestPath,
          onnx_path: loaded.modelPath,
          onnx_sha256: loaded.onnxSha256,
          model_id: manifest?.model_id,
          input: manifest?.input,
        },
        null,
        2,
      ));
    } else {
      console.log(
        `manifest OK: ${loaded.manifestPath} (${manifest?.model_id}, ` +
          `${manifest?.input.width}x${manifest?.input.height})`,
      );
    }
    return 0;
  } catch (error) {
    if (error instanceof ModelManifestError) {
      console.error(`[${error.code}] ${error.message}`);
      return 1;
    }
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

/** Testable CLI entry point. Returns the exit code instead of exiting. */
export async function runTrainAuditCli(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    return 0;
  }
  if (argv[0] === "emit-manifest") {
    return await runEmitManifestCli(argv.slice(1));
  }
  if (argv[0] === "verify-manifest") {
    return await runVerifyManifestCli(argv.slice(1));
  }
  const manifestPath = flagValue(argv, "--manifest") ??
    flagValue(argv, "--folds");
  if (!manifestPath) {
    console.error(usage());
    return 2;
  }

  let result: TrainAuditResult;
  try {
    const raw = await loadManifest(manifestPath);
    result = auditManifest(raw, { source: resolve(manifestPath) });
  } catch (error) {
    result = baseResult(resolve(manifestPath), "invalid");
    result.errors.push(
      error instanceof Error ? error.message : String(error),
    );
    result = finalize(result);
  }

  const out = flagValue(argv, "--out");
  if (out) await writeAuditReport(out, result);
  if (argv.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatAudit(result));
  }
  return result.exit_code;
}

if (import.meta.main) {
  Deno.exit(await runTrainAuditCli(Deno.args));
}
