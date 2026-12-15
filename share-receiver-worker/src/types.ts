/**
 * Minimum R2 surface this Worker needs. Declaring it locally keeps the code
 * testable under Deno without pulling in `@cloudflare/workers-types`, while
 * Wrangler's `R2Bucket` binding satisfies the same shape at runtime.
 */
export interface R2BucketLike {
  head(key: string): Promise<unknown | null>;
  put(
    key: string,
    value: string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
}

export type Env = {
  BUCKET: R2BucketLike;
  /** Optional shared secret checked against `X-Share-Token`. */
  SHARE_TOKEN?: string;
};

export type AppInfo = {
  version: string;
  platform: string;
};

export type Counts = {
  kills: number;
  deaths: number;
  assists: number;
  specials: number;
};

export type MatchEvent = {
  t: number;
  kind: "kill" | "death" | "assist" | "special";
  kills: number;
  deaths: number;
  assists: number;
};

export type MatchReport = {
  started_at?: string;
  ended_at?: string;
  mode?: string;
  rule?: string;
  stage?: string;
  weapon?: string;
  result?: string;
  duration_s?: number;
  recognized?: Partial<Counts>;
  truth?: Partial<Counts> | null;
  diff?: Partial<Counts> | null;
  events?: MatchEvent[];
};

export type SettingsReport = {
  lang?: string;
  resolution?: string;
};

export type TelemetryPayload = {
  sample_id: string;
  kind: "accuracy";
  created_at: string;
  app: AppInfo;
  match: MatchReport;
  settings: SettingsReport;
};

export type FeedbackPayload = {
  sample_id: string;
  created_at: string;
  reasons: string[];
  note: string;
  vod_url: string;
  vod_timestamp: string;
  app: AppInfo;
  match: MatchReport;
  settings: SettingsReport;
};

/**
 * LogLine is one captured line of app output. `text` is free-form but the
 * client redacts tokens and the home directory before it leaves the machine.
 */
export type LogLine = {
  at: string;
  stream: string;
  text: string;
};

/** RuntimeReport describes the machines and binaries the log came from. */
export type RuntimeReport = {
  shell?: string;
  deno?: string;
  ffmpeg?: string;
  os?: string;
  arch?: string;
};

/** SupportSettingsReport is the live-capture config slice, never secrets. */
export type SupportSettingsReport = {
  source_kind?: string;
  source?: string;
  fps?: number;
  port?: number;
  auto_layout?: boolean;
  team?: boolean;
  llm?: boolean;
  offset_x?: number;
  offset_y?: number;
  models_ready?: boolean;
};

/**
 * LogsPayload is the "upload logs" support report. It is the only payload
 * that carries raw app output, so it is bounded and key-allow-listed like the
 * rest of the protocol.
 */
export type LogsPayload = {
  report_id: string;
  kind: "logs";
  created_at: string;
  note: string;
  app: AppInfo;
  runtime: RuntimeReport;
  settings: SupportSettingsReport;
  logs: LogLine[];
};

export const FEEDBACK_REASONS = [
  "missed_kill",
  "extra_kill",
  "assist_wrong",
  "death_wrong",
  "map_context_wrong",
  "other",
] as const;

export type FeedbackReason = typeof FEEDBACK_REASONS[number];

export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_NOTE_CHARS = 1000;
export const MAX_EVENTS = 2000;
export const MAX_LOG_LINES = 4000;
export const MAX_LOG_TEXT_CHARS = 2000;
export const MAX_SUPPORT_NOTE_CHARS = 2000;
