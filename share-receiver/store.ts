/**
 * Receiver-side validation and storage for s3si share samples.
 *
 * The client already sends a fixed allowlist shape. This module re-applies the
 * same allowlist so an endpoint that is reachable by anyone can never be used
 * to store arbitrary data: unknown keys are dropped, ids must look like the
 * client's truncated hash, and every numeric field is bounded.
 */

export const SHARE_SCHEMA = "s3si-share/1";
export const MAX_SAMPLE_BYTES = 512 * 1024;
const MAX_EVENTS = 4000;
const MAX_DIFFS = 512;
const SAMPLE_ID = /^[0-9a-f]{16}$/;

const KIND_EVENT = new Set([
  "kill",
  "death",
  "assist",
  "special",
  "special_death",
]);
const DIFF_STATUS = new Set([
  "match",
  "mismatch",
  "local_missing",
  "truth_missing",
]);
const FIELD = /^[a-z0-9_.]{1,64}$/;

const BATTLE_TEXT = [
  "mode",
  "rule",
  "stage_id",
  "weapon_id",
  "outcome",
] as const;
const BATTLE_NUMBER = ["duration_s"] as const;
const SELF_NUMBER = [
  "kills",
  "deaths",
  "assists",
  "ka",
  "specials",
  "paint",
] as const;
const META_TEXT = ["ui_lang", "local_source", "truth_source"] as const;

type Json = Record<string, unknown>;

function object(value: unknown): Json | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Json;
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 96) return null;
  return trimmed;
}

function number(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (Math.abs(value) > 1e9) return null;
  return value;
}

export type Validation =
  | { ok: true; sample: Json }
  | { ok: false; error: string };

/**
 * `match_id` is never accepted here: the client only sends `sample_id`, so a
 * future client bug cannot start posting a full battle id to the receiver.
 */
export function validateSample(input: unknown): Validation {
  const raw = object(input);
  if (!raw) return { ok: false, error: "body must be a JSON object" };
  if (raw.schema !== SHARE_SCHEMA) {
    return { ok: false, error: `schema must be ${SHARE_SCHEMA}` };
  }
  const kind = text(raw.kind);
  if (kind !== "battle_events" && kind !== "diff_sample") {
    return { ok: false, error: "kind must be battle_events or diff_sample" };
  }
  const id = text(raw.sample_id);
  if (!id || !SAMPLE_ID.test(id)) {
    return { ok: false, error: "sample_id must be 16 lowercase hex chars" };
  }
  const capturedAt = text(raw.captured_at);
  if (!capturedAt || Number.isNaN(Date.parse(capturedAt))) {
    return { ok: false, error: "captured_at must be an RFC3339 timestamp" };
  }

  const sample: Json = {
    schema: SHARE_SCHEMA,
    kind,
    sample_id: id,
    captured_at: capturedAt,
  };
  for (const key of META_TEXT) {
    const value = text(raw[key]);
    if (value) sample[key] = value;
  }

  const battle = object(raw.battle);
  if (battle) {
    const safe: Json = {};
    for (const key of BATTLE_TEXT) {
      const value = text(battle[key]);
      if (value) safe[key] = value;
    }
    for (const key of BATTLE_NUMBER) {
      const value = number(battle[key]);
      if (value !== null) safe[key] = value;
    }
    if (typeof battle.knockout === "boolean") safe.knockout = battle.knockout;
    if (Object.keys(safe).length) sample.battle = safe;
  }

  const self = object(raw.self);
  if (self) {
    const safe: Json = {};
    for (const key of SELF_NUMBER) {
      const value = number(self[key]);
      if (value !== null) safe[key] = value;
    }
    if (Object.keys(safe).length) sample.self = safe;
  }

  const events = Array.isArray(raw.events) ? raw.events : [];
  const safeEvents: Json[] = [];
  for (const row of events.slice(0, MAX_EVENTS)) {
    const event = object(row);
    if (!event) continue;
    const eventKind = text(event.kind);
    const t = number(event.t);
    if (!eventKind || !KIND_EVENT.has(eventKind) || t === null) continue;
    safeEvents.push({ kind: eventKind, t });
  }
  if (safeEvents.length) sample.events = safeEvents;

  const diffs = Array.isArray(raw.diffs) ? raw.diffs : [];
  const safeDiffs: Json[] = [];
  for (const row of diffs.slice(0, MAX_DIFFS)) {
    const diff = object(row);
    if (!diff) continue;
    const field = text(diff.field);
    const status = text(diff.status);
    if (!field || !FIELD.test(field) || !status || !DIFF_STATUS.has(status)) {
      continue;
    }
    const safe: Json = { field, status };
    for (const key of ["local", "truth"] as const) {
      const value = diff[key];
      if (
        typeof value === "number" || typeof value === "boolean" ||
        typeof value === "string"
      ) {
        const normalized = typeof value === "string" ? text(value) : value;
        if (normalized !== null) safe[key] = normalized;
      }
    }
    const delta = number(diff.delta);
    if (delta !== null) safe.delta = delta;
    safeDiffs.push(safe);
  }
  if (safeDiffs.length) sample.diffs = safeDiffs;

  if (kind === "battle_events" && !sample.self && !sample.events) {
    return { ok: false, error: "battle_events needs self or events" };
  }
  if (kind === "diff_sample" && !sample.diffs) {
    return { ok: false, error: "diff_sample needs diffs" };
  }
  return { ok: true, sample };
}

/** One stored sample plus the receiver's own receive time. */
export type StoredSample = Json & { received_at: string };

/** Small IO seam so the store can be tested without filesystem permissions. */
export interface SampleIO {
  ensureDir(dir: string): Promise<void>;
  /** `null` when the file does not exist yet. */
  read(path: string): Promise<string | null>;
  append(path: string, line: string): Promise<void>;
}

export const denoIO: SampleIO = {
  async ensureDir(dir) {
    await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  },
  async read(path) {
    try {
      return await Deno.readTextFile(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    }
  },
  async append(path, line) {
    await Deno.writeTextFile(path, line, {
      append: true,
      create: true,
      mode: 0o600,
    });
  },
};

/**
 * Appends samples to `samples.jsonl`, de-duplicated by `sample_id`. Ids are
 * rebuilt from the file on open, so a crash between the append and any index
 * write cannot create duplicates.
 */
export class SampleStore {
  readonly #dir: string;
  readonly #io: SampleIO;
  readonly #ids = new Set<string>();

  private constructor(dir: string, io: SampleIO) {
    this.#dir = dir;
    this.#io = io;
  }

  static async open(dir: string, io: SampleIO = denoIO): Promise<SampleStore> {
    const store = new SampleStore(dir, io);
    await io.ensureDir(dir);
    const body = (await io.read(store.file())) ?? "";
    for (const line of body.split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = object(JSON.parse(line));
        const id = row && text(row.sample_id);
        if (id) store.#ids.add(id);
      } catch {
        // A torn final line must not stop the receiver from starting.
      }
    }
    return store;
  }

  file(): string {
    return `${this.#dir.replace(/[\\/]+$/, "")}/samples.jsonl`;
  }

  get size(): number {
    return this.#ids.size;
  }

  has(id: string): boolean {
    return this.#ids.has(id);
  }

  /** Returns false when the id was already stored. */
  async add(sample: Json, now: Date): Promise<boolean> {
    const id = text(sample.sample_id);
    if (!id) throw new Error("sample_id is required");
    if (this.#ids.has(id)) return false;
    const row: StoredSample = { ...sample, received_at: now.toISOString() };
    await this.#io.append(this.file(), JSON.stringify(row) + "\n");
    this.#ids.add(id);
    return true;
  }
}
