/**
 * Strict allow-list validation for the two ingest endpoints.
 *
 * The receiver is deliberately paranoid: a field it does not recognise is a
 * client bug or a privacy leak, so it rejects the request instead of storing
 * it. Player names, account ids, images and raw frames are never allowed.
 */

import {
  type AppInfo,
  type Counts,
  FEEDBACK_REASONS,
  type FeedbackPayload,
  type FeedbackReason,
  type LogLine,
  type LogsPayload,
  type MatchEvent,
  type MatchReport,
  MAX_EVENTS,
  MAX_LOG_LINES,
  MAX_LOG_TEXT_CHARS,
  MAX_NOTE_CHARS,
  MAX_SUPPORT_NOTE_CHARS,
  type SettingsReport,
  type SupportSettingsReport,
  type TelemetryPayload,
} from "./types.ts";

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; code: string; message: string };

const SAMPLE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const LANG = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/;
const RESOLUTION = /^\d{2,5}x\d{2,5}$/;
const VOD_TIMESTAMP = /^\d{1,3}(?::\d{1,2}){0,2}$/;

/** `12:99` matches the shape but is not a time; every part after the first
 * must stay below 60. */
function validVodTimestamp(value: string): boolean {
  if (!VOD_TIMESTAMP.test(value)) return false;
  const parts = value.split(":").map(Number);
  return parts.length === 1 || parts.slice(1).every((part) => part < 60);
}
const EVENT_KINDS = new Set<MatchEvent["kind"]>([
  "kill",
  "death",
  "assist",
  "special",
]);
const VOD_HOSTS = [
  "bilibili.com",
  "b23.tv",
  "youtube.com",
  "youtu.be",
  "twitch.tv",
];

/**
 * Keys that must never reach storage, even nested inside a future field.
 * `sample_id` is the only identifier the protocol carries.
 */
const FORBIDDEN_KEY =
  /^(?:name|nickname|username|account|account_id|friend|friend_code|npln|player|players|session|session_token|token|gtoken|bullettoken|image|images|screenshot|frame|raw|avatar|email|ip|address)$/i;

const TOP_TELEMETRY = new Set([
  "sample_id",
  "kind",
  "created_at",
  "app",
  "match",
  "settings",
]);

const TOP_FEEDBACK = new Set([
  "sample_id",
  "created_at",
  "reasons",
  "note",
  "vod_url",
  "vod_timestamp",
  "app",
  "match",
  "settings",
]);

const MATCH_KEYS = new Set([
  "started_at",
  "ended_at",
  "mode",
  "rule",
  "stage",
  "weapon",
  "result",
  "duration_s",
  "recognized",
  "truth",
  "diff",
  "events",
]);

const SETTINGS_KEYS = new Set(["lang", "resolution"]);
const APP_KEYS = new Set(["version", "platform"]);
const COUNT_KEYS = new Set(["kills", "deaths", "assists", "specials"]);
const EVENT_KEYS = new Set(["t", "kind", "kills", "deaths", "assists"]);

const TOP_LOGS = new Set([
  "report_id",
  "kind",
  "created_at",
  "note",
  "app",
  "runtime",
  "settings",
  "logs",
]);

const RUNTIME_KEYS = new Set(["shell", "deno", "ffmpeg", "os", "arch"]);
const SUPPORT_SETTINGS_KEYS = new Set([
  "source_kind",
  "source",
  "fps",
  "port",
  "auto_layout",
  "team",
  "llm",
  "offset_x",
  "offset_y",
  "models_ready",
]);
const LOG_KEYS = new Set(["at", "stream", "text"]);

function fail(
  status: number,
  code: string,
  message: string,
): ValidationResult<never> {
  return { ok: false, status, code, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function inspectKeys(
  value: Record<string, unknown>,
  allowed: Set<string>,
  where: string,
): ValidationResult<true> {
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEY.test(key)) {
      return fail(400, "forbidden_field", `${where}.${key} is not accepted`);
    }
    if (!allowed.has(key)) {
      return fail(400, "unknown_field", `${where}.${key} is not a known field`);
    }
  }
  return { ok: true, value: true };
}

function text(
  value: unknown,
  where: string,
  max: number,
  opts: { required?: boolean } = {},
): ValidationResult<string> {
  if (value == null) {
    return opts.required
      ? fail(400, "missing_field", `${where} is required`)
      : { ok: true, value: "" };
  }
  if (typeof value !== "string") {
    return fail(400, "invalid_type", `${where} must be a string`);
  }
  const trimmed = value.trim();
  if (opts.required && trimmed === "") {
    return fail(400, "missing_field", `${where} is required`);
  }
  if (trimmed.length > max) {
    return fail(400, "too_long", `${where} exceeds ${max} characters`);
  }
  return { ok: true, value: trimmed };
}

function isoDate(value: unknown, where: string): ValidationResult<string> {
  const parsed = text(value, where, 40, { required: true });
  if (!parsed.ok) return parsed;
  const time = Date.parse(parsed.value);
  if (Number.isNaN(time)) {
    return fail(400, "invalid_time", `${where} must be an ISO-8601 timestamp`);
  }
  return { ok: true, value: new Date(time).toISOString() };
}

function integer(
  value: unknown,
  where: string,
  min: number,
  max: number,
): ValidationResult<number> {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fail(400, "invalid_type", `${where} must be a number`);
  }
  const rounded = Math.round(value);
  if (rounded < min || rounded > max) {
    return fail(
      400,
      "out_of_range",
      `${where} must be between ${min} and ${max}`,
    );
  }
  return { ok: true, value: rounded };
}

function counts(
  value: unknown,
  where: string,
  min = 0,
): ValidationResult<Partial<Counts>> {
  if (!isRecord(value)) {
    return fail(400, "invalid_type", `${where} must be an object`);
  }
  const keys = inspectKeys(value, COUNT_KEYS, where);
  if (!keys.ok) return keys;
  const out: Partial<Counts> = {};
  for (const [key, raw] of Object.entries(value)) {
    const checked = integer(raw, `${where}.${key}`, min, 999);
    if (!checked.ok) return checked;
    out[key as keyof Counts] = checked.value;
  }
  return { ok: true, value: out };
}

function events(value: unknown, where: string): ValidationResult<MatchEvent[]> {
  if (value == null) return { ok: true, value: [] };
  if (!Array.isArray(value)) {
    return fail(400, "invalid_type", `${where} must be an array`);
  }
  if (value.length > MAX_EVENTS) {
    return fail(
      400,
      "too_many_events",
      `${where} exceeds ${MAX_EVENTS} events`,
    );
  }
  const out: MatchEvent[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (!isRecord(entry)) {
      return fail(400, "invalid_type", `${where}[${i}] must be an object`);
    }
    const keys = inspectKeys(entry, EVENT_KEYS, `${where}[${i}]`);
    if (!keys.ok) return keys;
    const kind = entry.kind;
    if (
      typeof kind !== "string" || !EVENT_KINDS.has(kind as MatchEvent["kind"])
    ) {
      return fail(
        400,
        "invalid_event",
        `${where}[${i}].kind is not recognised`,
      );
    }
    const t = typeof entry.t === "number" && Number.isFinite(entry.t)
      ? entry.t
      : null;
    if (t == null || t < 0 || t > 3600) {
      return fail(
        400,
        "invalid_event",
        `${where}[${i}].t must be 0..3600 seconds`,
      );
    }
    const numbers: number[] = [];
    for (const key of ["kills", "deaths", "assists"] as const) {
      const checked = integer(entry[key], `${where}[${i}].${key}`, 0, 999);
      if (!checked.ok) return checked;
      numbers.push(checked.value);
    }
    out.push({
      t,
      kind: kind as MatchEvent["kind"],
      kills: numbers[0],
      deaths: numbers[1],
      assists: numbers[2],
    });
  }
  return { ok: true, value: out };
}

function match(value: unknown): ValidationResult<MatchReport> {
  if (!isRecord(value)) {
    return fail(400, "invalid_type", "match must be an object");
  }
  const keys = inspectKeys(value, MATCH_KEYS, "match");
  if (!keys.ok) return keys;
  const out: MatchReport = {};
  for (const key of ["mode", "rule", "stage", "weapon", "result"] as const) {
    if (value[key] === undefined) continue;
    const checked = text(value[key], `match.${key}`, 128);
    if (!checked.ok) return checked;
    out[key] = checked.value;
  }
  for (const key of ["started_at", "ended_at"] as const) {
    if (value[key] === undefined) continue;
    const checked = isoDate(value[key], `match.${key}`);
    if (!checked.ok) return checked;
    out[key] = checked.value;
  }
  if (value.duration_s !== undefined) {
    const checked = integer(value.duration_s, "match.duration_s", 0, 3600);
    if (!checked.ok) return checked;
    out.duration_s = checked.value;
  }
  for (const key of ["recognized", "truth", "diff"] as const) {
    if (value[key] === undefined) continue;
    if (key !== "recognized" && value[key] === null) {
      out[key] = null;
      continue;
    }
    // A diff is local - truth, so it is the one signed count object.
    const checked = counts(
      value[key],
      `match.${key}`,
      key === "diff" ? -999 : 0,
    );
    if (!checked.ok) return checked;
    out[key] = checked.value;
  }
  const checkedEvents = events(value.events, "match.events");
  if (!checkedEvents.ok) return checkedEvents;
  out.events = checkedEvents.value;
  return { ok: true, value: out };
}

function settings(value: unknown): ValidationResult<SettingsReport> {
  if (!isRecord(value)) {
    return fail(400, "invalid_type", "settings must be an object");
  }
  const keys = inspectKeys(value, SETTINGS_KEYS, "settings");
  if (!keys.ok) return keys;
  const out: SettingsReport = {};
  if (value.lang !== undefined) {
    const checked = text(value.lang, "settings.lang", 20, { required: true });
    if (!checked.ok) return checked;
    if (!LANG.test(checked.value)) {
      return fail(
        400,
        "invalid_language",
        "settings.lang is not a language tag",
      );
    }
    out.lang = checked.value;
  }
  if (value.resolution !== undefined) {
    const checked = text(value.resolution, "settings.resolution", 20, {
      required: true,
    });
    if (!checked.ok) return checked;
    if (!RESOLUTION.test(checked.value)) {
      return fail(
        400,
        "invalid_resolution",
        "settings.resolution must be WIDTHxHEIGHT",
      );
    }
    out.resolution = checked.value;
  }
  return { ok: true, value: out };
}

function app(value: unknown): ValidationResult<AppInfo> {
  if (!isRecord(value)) {
    return fail(400, "invalid_type", "app must be an object");
  }
  const keys = inspectKeys(value, APP_KEYS, "app");
  if (!keys.ok) return keys;
  const version = text(value.version, "app.version", 64, { required: true });
  if (!version.ok) return version;
  const platform = text(value.platform, "app.platform", 32, { required: true });
  if (!platform.ok) return platform;
  return {
    ok: true,
    value: { version: version.value, platform: platform.value },
  };
}

function sampleId(value: unknown): ValidationResult<string> {
  const checked = text(value, "sample_id", 64, { required: true });
  if (!checked.ok) return checked;
  if (!SAMPLE_ID.test(checked.value)) {
    return fail(
      400,
      "invalid_sample_id",
      "sample_id must be 8-64 characters of [A-Za-z0-9_-]",
    );
  }
  return checked;
}

function vodUrl(value: unknown): ValidationResult<string> {
  const checked = text(value, "vod_url", 2048);
  if (!checked.ok) return checked;
  if (checked.value === "") return checked;
  let url: URL;
  try {
    url = new URL(checked.value);
  } catch {
    return fail(400, "invalid_vod_url", "vod_url must be an absolute URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return fail(400, "invalid_vod_url", "vod_url must use http or https");
  }
  const host = url.hostname.toLowerCase();
  const allowed = VOD_HOSTS.some((item) =>
    host === item || host.endsWith(`.${item}`)
  );
  if (!allowed) {
    return fail(
      400,
      "unsupported_vod_host",
      "vod_url must be a Bilibili, YouTube or Twitch link",
    );
  }
  return { ok: true, value: checked.value };
}

function reasons(value: unknown): ValidationResult<FeedbackReason[]> {
  if (value == null) return { ok: true, value: [] };
  if (!Array.isArray(value)) {
    return fail(400, "invalid_type", "reasons must be an array");
  }
  if (value.length > FEEDBACK_REASONS.length) {
    return fail(400, "too_many_reasons", "reasons has too many entries");
  }
  const seen = new Set<string>();
  const out: FeedbackReason[] = [];
  for (const item of value) {
    if (
      typeof item !== "string" ||
      !(FEEDBACK_REASONS as readonly string[]).includes(item)
    ) {
      return fail(400, "invalid_reason", "a reason is not recognised");
    }
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item as FeedbackReason);
  }
  return { ok: true, value: out };
}

export function validateTelemetry(
  value: unknown,
): ValidationResult<TelemetryPayload> {
  if (!isRecord(value)) {
    return fail(400, "invalid_body", "body must be a JSON object");
  }
  const keys = inspectKeys(value, TOP_TELEMETRY, "body");
  if (!keys.ok) return keys;
  const id = sampleId(value.sample_id);
  if (!id.ok) return id;
  if (value.kind !== "accuracy") {
    return fail(400, "invalid_kind", "kind must be accuracy");
  }
  const created = isoDate(value.created_at, "created_at");
  if (!created.ok) return created;
  const checkedApp = app(value.app);
  if (!checkedApp.ok) return checkedApp;
  const checkedMatch = match(value.match);
  if (!checkedMatch.ok) return checkedMatch;
  const checkedSettings = settings(value.settings);
  if (!checkedSettings.ok) return checkedSettings;
  return {
    ok: true,
    value: {
      sample_id: id.value,
      kind: "accuracy",
      created_at: created.value,
      app: checkedApp.value,
      match: checkedMatch.value,
      settings: checkedSettings.value,
    },
  };
}

export function validateFeedback(
  value: unknown,
): ValidationResult<FeedbackPayload> {
  if (!isRecord(value)) {
    return fail(400, "invalid_body", "body must be a JSON object");
  }
  const keys = inspectKeys(value, TOP_FEEDBACK, "body");
  if (!keys.ok) return keys;
  const id = sampleId(value.sample_id);
  if (!id.ok) return id;
  const created = isoDate(value.created_at, "created_at");
  if (!created.ok) return created;
  const checkedApp = app(value.app);
  if (!checkedApp.ok) return checkedApp;
  const checkedMatch = match(value.match);
  if (!checkedMatch.ok) return checkedMatch;
  const checkedSettings = settings(value.settings);
  if (!checkedSettings.ok) return checkedSettings;
  const checkedReasons = reasons(value.reasons);
  if (!checkedReasons.ok) return checkedReasons;
  const note = text(value.note, "note", MAX_NOTE_CHARS);
  if (!note.ok) return note;
  const url = vodUrl(value.vod_url);
  if (!url.ok) return url;
  const timestamp = text(value.vod_timestamp, "vod_timestamp", 16);
  if (!timestamp.ok) return timestamp;
  if (timestamp.value !== "" && !validVodTimestamp(timestamp.value)) {
    return fail(
      400,
      "invalid_vod_timestamp",
      "vod_timestamp must look like 12:34 or 1:23:45",
    );
  }
  if (!url.value && timestamp.value) {
    return fail(400, "orphan_vod_timestamp", "vod_timestamp requires vod_url");
  }
  return {
    ok: true,
    value: {
      sample_id: id.value,
      created_at: created.value,
      reasons: checkedReasons.value,
      note: note.value,
      vod_url: url.value,
      vod_timestamp: timestamp.value,
      app: checkedApp.value,
      match: checkedMatch.value,
      settings: checkedSettings.value,
    },
  };
}

function boolean(value: unknown, where: string): ValidationResult<boolean> {
  if (value == null) return { ok: true, value: false };
  if (typeof value !== "boolean") {
    return fail(400, "invalid_type", `${where} must be a boolean`);
  }
  return { ok: true, value };
}

function runtime(value: unknown): ValidationResult<{
  shell?: string;
  deno?: string;
  ffmpeg?: string;
  os?: string;
  arch?: string;
}> {
  if (value == null) return { ok: true, value: {} };
  if (!isRecord(value)) {
    return fail(400, "invalid_type", "runtime must be an object");
  }
  const keys = inspectKeys(value, RUNTIME_KEYS, "runtime");
  if (!keys.ok) return keys;
  const out: {
    shell?: string;
    deno?: string;
    ffmpeg?: string;
    os?: string;
    arch?: string;
  } = {};
  for (const key of ["shell", "deno", "ffmpeg", "os", "arch"] as const) {
    if (value[key] === undefined) continue;
    const max = key === "arch" ? 32 : 160;
    const checked = text(value[key], `runtime.${key}`, max);
    if (!checked.ok) return checked;
    out[key] = checked.value;
  }
  return { ok: true, value: out };
}

function supportSettings(
  value: unknown,
): ValidationResult<SupportSettingsReport> {
  if (value == null) return { ok: true, value: {} };
  if (!isRecord(value)) {
    return fail(400, "invalid_type", "settings must be an object");
  }
  const keys = inspectKeys(value, SUPPORT_SETTINGS_KEYS, "settings");
  if (!keys.ok) return keys;
  const out: SupportSettingsReport = {};
  for (const key of ["source_kind", "source"] as const) {
    if (value[key] === undefined) continue;
    const checked = text(value[key], `settings.${key}`, 256);
    if (!checked.ok) return checked;
    out[key] = checked.value;
  }
  for (const key of ["fps", "port"] as const) {
    if (value[key] === undefined) continue;
    const checked = integer(value[key], `settings.${key}`, 0, 65535);
    if (!checked.ok) return checked;
    out[key] = checked.value;
  }
  if (value.offset_x !== undefined) {
    const checked = integer(value.offset_x, "settings.offset_x", -500, 500);
    if (!checked.ok) return checked;
    out.offset_x = checked.value;
  }
  if (value.offset_y !== undefined) {
    const checked = integer(value.offset_y, "settings.offset_y", -500, 500);
    if (!checked.ok) return checked;
    out.offset_y = checked.value;
  }
  for (const key of ["auto_layout", "team", "llm", "models_ready"] as const) {
    if (value[key] === undefined) continue;
    const checked = boolean(value[key], `settings.${key}`);
    if (!checked.ok) return checked;
    out[key] = checked.value;
  }
  return { ok: true, value: out };
}

function logs(value: unknown): ValidationResult<LogLine[]> {
  if (value == null) return { ok: true, value: [] };
  if (!Array.isArray(value)) {
    return fail(400, "invalid_type", "logs must be an array");
  }
  if (value.length > MAX_LOG_LINES) {
    return fail(400, "too_many_logs", `logs exceeds ${MAX_LOG_LINES} lines`);
  }
  const out: LogLine[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (!isRecord(entry)) {
      return fail(400, "invalid_type", `logs[${i}] must be an object`);
    }
    const keys = inspectKeys(entry, LOG_KEYS, `logs[${i}]`);
    if (!keys.ok) return keys;
    const at = text(entry.at, `logs[${i}].at`, 40);
    if (!at.ok) return at;
    const stream = text(entry.stream, `logs[${i}].stream`, 16);
    if (!stream.ok) return stream;
    const line = text(entry.text, `logs[${i}].text`, MAX_LOG_TEXT_CHARS);
    if (!line.ok) return line;
    out.push({ at: at.value, stream: stream.value, text: line.value });
  }
  return { ok: true, value: out };
}

export function validateLogs(value: unknown): ValidationResult<LogsPayload> {
  if (!isRecord(value)) {
    return fail(400, "invalid_body", "body must be a JSON object");
  }
  const keys = inspectKeys(value, TOP_LOGS, "body");
  if (!keys.ok) return keys;
  const id = text(value.report_id, "report_id", 64, { required: true });
  if (!id.ok) return id;
  if (!SAMPLE_ID.test(id.value)) {
    return fail(
      400,
      "invalid_report_id",
      "report_id must be 8-64 characters of [A-Za-z0-9_-]",
    );
  }
  if (value.kind !== "logs") {
    return fail(400, "invalid_kind", "kind must be logs");
  }
  const created = isoDate(value.created_at, "created_at");
  if (!created.ok) return created;
  const checkedApp = app(value.app);
  if (!checkedApp.ok) return checkedApp;
  const checkedRuntime = runtime(value.runtime);
  if (!checkedRuntime.ok) return checkedRuntime;
  const checkedSettings = supportSettings(value.settings);
  if (!checkedSettings.ok) return checkedSettings;
  const note = text(value.note, "note", MAX_SUPPORT_NOTE_CHARS);
  if (!note.ok) return note;
  const checkedLogs = logs(value.logs);
  if (!checkedLogs.ok) return checkedLogs;
  return {
    ok: true,
    value: {
      report_id: id.value,
      kind: "logs",
      created_at: created.value,
      note: note.value,
      app: checkedApp.value,
      runtime: checkedRuntime.value,
      settings: checkedSettings.value,
      logs: checkedLogs.value,
    },
  };
}
