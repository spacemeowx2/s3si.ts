/**
 * Shared VOD helpers for the feedback loop.
 *
 * A feedback report is only useful if the recorded battle can be replayed. The
 * report therefore carries an optional `vod_url` (Bilibili / YouTube / Twitch)
 * and a human timestamp. These helpers parse that timestamp, decide whether a
 * report is worth replaying, and build the `yt-dlp` arguments without touching
 * the network, so the CLI and the tests share one implementation.
 */

export type Counts = {
  kills: number;
  deaths: number;
  assists: number;
  specials: number;
};

export type FeedbackEvent = {
  t: number;
  kind: string;
  kills: number;
  deaths: number;
  assists: number;
};

export type FeedbackMatch = {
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
  events?: FeedbackEvent[];
};

export type FeedbackSample = {
  sample_id: string;
  created_at?: string;
  kind?: string;
  reasons?: string[];
  note?: string;
  vod_url?: string;
  vod_timestamp?: string;
  app?: { version?: string; platform?: string };
  match?: FeedbackMatch;
  settings?: { lang?: string; resolution?: string };
};

/** Hosts the receiver accepts. Keep this list in sync with the Worker. */
const VOD_HOSTS = [
  "bilibili.com",
  "b23.tv",
  "youtube.com",
  "youtu.be",
  "twitch.tv",
];

/** True when `raw` is an http(s) URL on an accepted VOD host. */
export function isAllowedVodUrl(raw: string): boolean {
  const text = raw.trim();
  if (!text) return false;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase();
  return VOD_HOSTS.some((allowed) =>
    host === allowed || host.endsWith(`.${allowed}`)
  );
}

/**
 * Parse `12:34` or `1:23:45` into seconds. A plain integer is also accepted so
 * an exported `vod_timestamp` of `"90"` keeps working.
 */
export function parseVodTimestamp(
  raw: string | undefined | null,
): number | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text);
  const parts = text.split(":");
  if (parts.length < 2 || parts.length > 3) return null;
  if (!parts.every((part) => /^\d+$/.test(part))) return null;
  const values = parts.map(Number);
  const seconds = parts.length === 3
    ? values[0] * 3600 + values[1] * 60 + values[2]
    : values[0] * 60 + values[1];
  if (parts.length === 2 && values[1] >= 60) return null;
  if (parts.length === 3 && (values[1] >= 60 || values[2] >= 60)) return null;
  return seconds;
}

/** Render seconds as `H:MM:SS` (or `M:SS` under an hour) for yt-dlp. */
export function formatVodTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return h > 0
    ? `${h}:${mm}:${String(s).padStart(2, "0")}`
    : `${mm}:${String(s).padStart(2, "0")}`;
}

function countErrors(sample: FeedbackSample): string[] {
  const diff = sample.match?.diff;
  if (!diff) return [];
  const errors: string[] = [];
  for (const key of ["kills", "deaths", "assists", "specials"] as const) {
    const delta = diff[key];
    if (typeof delta === "number" && delta !== 0) {
      errors.push(`${key}${delta > 0 ? "+" : ""}${delta}`);
    }
  }
  return errors;
}

/** A sample is replayable when it names a VOD or records a real mismatch. */
export function feedbackNeedsReview(sample: FeedbackSample): boolean {
  return Boolean(sample.vod_url?.trim()) ||
    countErrors(sample).length > 0 ||
    (sample.reasons?.length ?? 0) > 0;
}

export type ReproItem = {
  sample_id: string;
  created_at: string | null;
  vod_url: string;
  vod_timestamp: string;
  start_sec: number;
  end_sec: number;
  reasons: string[];
  note: string;
  errors: string[];
  match: {
    mode: string;
    rule: string;
    stage: string;
    weapon: string;
    result: string;
    duration_s: number;
    recognized: Counts;
    truth: Counts | null;
    diff: Partial<Counts> | null;
    event_count: number;
  };
};

export type ReproManifest = {
  generated_at: string;
  source: string;
  total: number;
  items: ReproItem[];
};

const DEFAULT_DURATION_S = 300;
const TAIL_MARGIN_S = 90;

function fullCounts(partial: Partial<Counts> | null | undefined): Counts {
  return {
    kills: partial?.kills ?? 0,
    deaths: partial?.deaths ?? 0,
    assists: partial?.assists ?? 0,
    specials: partial?.specials ?? 0,
  };
}

/**
 * Build the review queue. Items without a VOD keep a zero-length section; the
 * CLI prints them so a failed download cannot silently disappear from the list.
 */
export function buildReproManifest(
  samples: FeedbackSample[],
  opts: { source: string; limit?: number; generatedAt?: string } = {
    source: "local",
  },
): ReproManifest {
  const items: ReproItem[] = [];
  for (const sample of samples) {
    if (!feedbackNeedsReview(sample)) continue;
    const duration = sample.match?.duration_s && sample.match.duration_s > 0
      ? sample.match.duration_s
      : DEFAULT_DURATION_S;
    const start = parseVodTimestamp(sample.vod_timestamp) ?? 0;
    items.push({
      sample_id: sample.sample_id,
      created_at: sample.created_at ?? null,
      vod_url: sample.vod_url?.trim() ?? "",
      vod_timestamp: sample.vod_timestamp?.trim() ?? "",
      start_sec: start,
      end_sec: start + duration + TAIL_MARGIN_S,
      reasons: sample.reasons ?? [],
      note: sample.note ?? "",
      errors: countErrors(sample),
      match: {
        mode: sample.match?.mode ?? "",
        rule: sample.match?.rule ?? "",
        stage: sample.match?.stage ?? "",
        weapon: sample.match?.weapon ?? "",
        result: sample.match?.result ?? "",
        duration_s: duration,
        recognized: fullCounts(sample.match?.recognized),
        truth: sample.match?.truth ? fullCounts(sample.match.truth) : null,
        diff: sample.match?.diff ?? null,
        event_count: sample.match?.events?.length ?? 0,
      },
    });
    if (opts.limit && items.length >= opts.limit) break;
  }
  items.sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));
  return {
    generated_at: opts.generatedAt ?? new Date().toISOString(),
    source: opts.source,
    total: items.length,
    items,
  };
}

/** yt-dlp arguments for one section. `whole` ignores the timestamp range. */
export function buildYtDlpArgs(
  item: Pick<ReproItem, "sample_id" | "vod_url" | "start_sec" | "end_sec">,
  outDir: string,
  opts: { whole?: boolean; format?: string } = {},
): string[] {
  const args = [
    "--no-playlist",
    "--no-warnings",
    "-o",
    `${outDir.replace(/[\\/]+$/, "")}/${item.sample_id}.%(ext)s`,
  ];
  if (opts.format) args.push("-f", opts.format);
  if (!opts.whole) {
    const start = formatVodTimestamp(item.start_sec);
    const end = formatVodTimestamp(item.end_sec);
    args.push(
      "--download-sections",
      `*${start}-${end}`,
      "--force-keyframes-at-cuts",
    );
  }
  args.push(item.vod_url);
  return args;
}
