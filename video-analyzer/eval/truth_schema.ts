/**
 * Strongly typed ground-truth boundary for visual evaluation.
 *
 * Two truth sources are structurally different and must never be mixed:
 *
 * - `splatnet_truth`: the SplatNet JSON export carries independent pure
 *   kills (`K`), assists (`A`) and deaths (`D`).
 * - `scoreboard_truth`: the in-video result screen exposes only a combined
 *   first counter (`K + A`, splats including assists) plus deaths. It has no
 *   pure kill or pure assist column anywhere on the screen.
 *
 * Treating the scoreboard's first counter as pure `A` (or pure `K`) silently
 * inflates/deflates assist recall, so the type system rejects it: the recall
 * helpers only accept `SplatnetTruth`, while scoreboard rows can only feed
 * `computeCombinedKillAssistRecall` / `computeDeathRecall`.
 */

export const SPLATNET_TRUTH = "splatnet_truth" as const;
export const SCOREBOARD_TRUTH = "scoreboard_truth" as const;

export interface SplatnetTruth {
  source: typeof SPLATNET_TRUTH;
  /** Recording file name or content hash; the leakage gate keys on this. */
  video_id: string;
  match_id?: string;
  /** Pure kills. */
  kills: number | null;
  /** Pure assists. */
  assists: number | null;
  deaths: number | null;
}

export interface ScoreboardTruth {
  source: typeof SCOREBOARD_TRUTH;
  video_id: string;
  match_id?: string;
  /**
   * The result screen's first counter: kills + assists (splats and assists).
   * It is not a pure kill count and not a pure assist count.
   */
  k_plus_a: number | null;
  deaths: number | null;
  /** Forbidden by construction: the result screen has no pure kill column. */
  kills?: never;
  /** Forbidden by construction: the result screen has no pure assist column. */
  assists?: never;
}

export type TruthRecord = SplatnetTruth | ScoreboardTruth;

export class TruthSchemaError extends Error {
  readonly code: string;
  readonly field: string;

  constructor(code: string, field: string, message: string) {
    super(message);
    this.name = "TruthSchemaError";
    this.code = code;
    this.field = field;
  }
}

function requireObject(raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TruthSchemaError(
      "INVALID_TRUTH",
      "$",
      "truth must be a JSON object",
    );
  }
  return raw as Record<string, unknown>;
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TruthSchemaError(
      "MISSING_VIDEO_ID",
      field,
      `${field} must be a non-empty string`,
    );
  }
  return value.trim();
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new TruthSchemaError(
      "INVALID_FIELD",
      field,
      `${field} must be a non-empty string when present`,
    );
  }
  return value.trim();
}

function requireCount(
  raw: Record<string, unknown>,
  key: string,
): number | null {
  if (!Object.hasOwn(raw, key)) {
    throw new TruthSchemaError(
      "MISSING_FIELD",
      key,
      `missing required field "${key}"`,
    );
  }
  const value = raw[key];
  if (value === null) return null;
  if (
    typeof value !== "number" || !Number.isInteger(value) || value < 0
  ) {
    throw new TruthSchemaError(
      "INVALID_COUNT",
      key,
      `"${key}" must be a non-negative integer or null`,
    );
  }
  return value;
}

function rejectMixedField(
  raw: Record<string, unknown>,
  key: string,
  source: string,
): void {
  if (!Object.hasOwn(raw, key)) return;
  throw new TruthSchemaError(
    "MIXED_TRUTH_SOURCE",
    key,
    `"${key}" is not part of ${source}; keep the two truth schemas separate`,
  );
}

/**
 * Validate one truth row and narrow it to its source.
 *
 * The `source` field is mandatory. Without it a plain `{ kills, assists }`
 * object is ambiguous, and an ambiguous row must never reach a recall metric.
 */
export function parseTruthRecord(raw: unknown): TruthRecord {
  const obj = requireObject(raw);
  const source = obj.source;
  if (source !== SPLATNET_TRUTH && source !== SCOREBOARD_TRUTH) {
    throw new TruthSchemaError(
      "MISSING_SOURCE",
      "source",
      `source must be "${SPLATNET_TRUTH}" or "${SCOREBOARD_TRUTH}"`,
    );
  }
  const videoId = requireId(obj.video_id, "video_id");
  const matchId = optionalString(obj.match_id, "match_id");

  if (source === SPLATNET_TRUTH) {
    rejectMixedField(obj, "k_plus_a", SPLATNET_TRUTH);
    const truth: SplatnetTruth = {
      source,
      video_id: videoId,
      kills: requireCount(obj, "kills"),
      assists: requireCount(obj, "assists"),
      deaths: requireCount(obj, "deaths"),
    };
    if (matchId !== undefined) truth.match_id = matchId;
    return truth;
  }

  // Scoreboard truth: pure kills/assists must be absent, even when null. A
  // null field still advertises a column that the result screen never shows.
  rejectMixedField(obj, "kills", SCOREBOARD_TRUTH);
  rejectMixedField(obj, "assists", SCOREBOARD_TRUTH);
  const truth: ScoreboardTruth = {
    source,
    video_id: videoId,
    k_plus_a: requireCount(obj, "k_plus_a"),
    deaths: requireCount(obj, "deaths"),
  };
  if (matchId !== undefined) truth.match_id = matchId;
  return truth;
}

/** Parse an array, or a document shaped `{ truths: [...] }`. */
export function parseTruthList(raw: unknown): TruthRecord[] {
  if (Array.isArray(raw)) return raw.map(parseTruthRecord);
  const obj = requireObject(raw);
  if (!Array.isArray(obj.truths)) {
    throw new TruthSchemaError(
      "INVALID_TRUTH",
      "truths",
      "expected a truth array or an object with a truths array",
    );
  }
  return obj.truths.map(parseTruthRecord);
}

export function isSplatnetTruth(truth: TruthRecord): truth is SplatnetTruth {
  return truth.source === SPLATNET_TRUTH;
}

export function isScoreboardTruth(
  truth: TruthRecord,
): truth is ScoreboardTruth {
  return truth.source === SCOREBOARD_TRUTH;
}

export interface TruthRecallSupport {
  kill: boolean;
  assist: boolean;
  death: boolean;
  combined_kills_assists: boolean;
  reason: string;
}

/**
 * Which recall metrics a truth row can actually support.
 *
 * Scoreboard rows never support pure kill or assist recall; at best they can
 * support the combined `K + A` count and deaths.
 */
export function truthRecallSupport(truth: TruthRecord): TruthRecallSupport {
  if (isSplatnetTruth(truth)) {
    return {
      kill: truth.kills !== null,
      assist: truth.assists !== null,
      death: truth.deaths !== null,
      combined_kills_assists: truth.kills !== null && truth.assists !== null,
      reason: "SplatNet exposes independent pure K, A and D columns.",
    };
  }
  return {
    kill: false,
    assist: false,
    death: truth.deaths !== null,
    combined_kills_assists: truth.k_plus_a !== null,
    reason:
      "The scoreboard exposes only K+A and D; it cannot measure pure kill or assist recall.",
  };
}

function recallOf(
  truePositives: number,
  truthCount: number | null,
): number | null {
  if (truthCount === null || truthCount <= 0) return null;
  if (!Number.isFinite(truePositives) || truePositives < 0) {
    throw new TruthSchemaError(
      "INVALID_COUNT",
      "true_positives",
      "truePositives must be a finite non-negative number",
    );
  }
  return Math.min(1, truePositives / truthCount);
}

/**
 * Pure kill recall. The parameter type is the contract: passing a
 * `ScoreboardTruth` is a compile-time error, not a runtime surprise.
 */
export function computeKillRecall(
  truth: SplatnetTruth,
  truePositives: number,
): number | null {
  return recallOf(truePositives, truth.kills);
}

/** Pure assist recall; scoreboard rows are rejected at the type level. */
export function computeAssistRecall(
  truth: SplatnetTruth,
  truePositives: number,
): number | null {
  return recallOf(truePositives, truth.assists);
}

/** Death recall is well defined for both sources. */
export function computeDeathRecall(
  truth: TruthRecord,
  truePositives: number,
): number | null {
  return recallOf(truePositives, truth.deaths);
}

/**
 * Combined `K + A` recall. This is the only kill-ish metric a scoreboard row
 * can support, and its name makes the aggregation explicit.
 */
export function computeCombinedKillAssistRecall(
  truth: ScoreboardTruth,
  truePositives: number,
): number | null {
  return recallOf(truePositives, truth.k_plus_a);
}

/**
 * Runtime guard for callers that receive JSON. Throws unless the row came
 * from SplatNet and carries all three independent columns.
 */
export function assertSplatnetTruth(truth: TruthRecord): SplatnetTruth {
  if (!isSplatnetTruth(truth)) {
    throw new TruthSchemaError(
      "SCOREBOARD_NOT_PURE_TRUTH",
      "source",
      "scoreboard_truth carries K+A, not pure K/A; it cannot be used as pure truth",
    );
  }
  return truth;
}
