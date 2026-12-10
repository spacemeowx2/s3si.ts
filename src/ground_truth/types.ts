/**
 * Normalized interchange types for the SplatNet / stat.ink ground-truth loop.
 *
 * The point of this module is to compare what the local video pipeline says
 * about a battle with what Nintendo itself recorded for that battle. To keep
 * the comparison honest every source is reduced to the same shape, and every
 * field that a source cannot prove is `null` rather than guessed: a missing
 * value must never look like a disagreement.
 */

export type TruthSource = "splatnet3" | "stat.ink" | "eval-truth";

export type Outcome = "WIN" | "LOSE" | "DRAW" | "UNKNOWN";

export type TruthTeam = "self" | "enemy";

/** One player row as Nintendo recorded it. */
export type TruthPlayer = {
  /** Nintendo name. Null for a stat.ink row that anonymised it. */
  name: string | null;
  team: TruthTeam;
  is_self: boolean;
  /** Localized weapon name as the account's SplatNet language returned it. */
  weapon: string | null;
  weapon_id: string | null;
  /** Gear ability names, in slot order. Empty when the source has none. */
  abilities: string[];
  head_gear: string | null;
  clothing_gear: string | null;
  shoes_gear: string | null;
  kill: number | null;
  death: number | null;
  assist: number | null;
  special: number | null;
  paint: number | null;
};

export type SelfTotals = {
  kills: number | null;
  deaths: number | null;
  assists: number | null;
  /** Results-screen "splats + assists" counter, when the source has one. */
  ka: number | null;
  specials: number | null;
  paint: number | null;
};

/** A battle exactly as the authoritative source recorded it. */
export type TruthBattle = {
  battle_id: string;
  source: TruthSource;
  /** ISO-8601 UTC timestamp of the battle start. */
  played_at: string;
  /** ISO-8601 UTC timestamp when this record was fetched. */
  fetched_at: string;
  duration_s: number | null;
  /** Nintendo mode id: REGULAR, BANKARA, X_MATCH, LEAGUE, FEST, PRIVATE. */
  mode: string | null;
  /** Rule id: TURF_WAR, AREA, LOFT, GOAL, CLAM, TRI_COLOR. */
  rule: string | null;
  stage: string | null;
  /** Nintendo stage id (numeric string) when the source has one. */
  stage_id: string | null;
  /** Self player's weapon. */
  weapon: string | null;
  /** Nintendo weapon id (numeric string), the language-independent key. */
  weapon_id: string | null;
  outcome: Outcome;
  knockout: boolean | null;
  self: SelfTotals | null;
  teams: TruthPlayer[];
  scores: {
    self: number | null;
    enemy: number | null;
    turf_self: number | null;
  };
  replay_code: string | null;
  /** Optional per-death timestamps in battle seconds, when the source has them. */
  death_times: number[] | null;
};

/** A single local observation, from either the live pipeline or scanner labels. */
export type LocalObservation = {
  match_id: string;
  source: "live_next" | "scanner-labels";
  /** ISO-8601 UTC start time when the recording name pins it. */
  started_at: string | null;
  duration_s: number | null;
  mode: string | null;
  rule: string | null;
  stage: string | null;
  stage_id: string | null;
  weapon: string | null;
  weapon_id: string | null;
  outcome: Outcome;
  self: SelfTotals | null;
  /** Battle-second timestamps of observable events. */
  events: {
    kills: number[];
    deaths: number[];
    specials: number[];
    /** Deaths while the special gauge was fully charged. Local signal only. */
    special_deaths: number[];
  };
  teams: LocalPlayer[];
};

export type LocalPlayer = {
  name: string | null;
  team: TruthTeam;
  is_self: boolean;
  weapon: string | null;
  weapon_id: string | null;
  abilities: string[];
  kill: number | null;
  death: number | null;
  assist: number | null;
  ka: number | null;
  special: number | null;
  paint: number | null;
};

export type AlignStatus = "matched" | "ambiguous" | "unmatched";

export type AlignCandidateScore = {
  battle_id: string;
  score: number;
  reasons: string[];
  seconds: number | null;
};

export type AlignResult = {
  status: AlignStatus;
  battle_id: string | null;
  score: number;
  seconds: number | null;
  reasons: string[];
  candidates: AlignCandidateScore[];
};

export type FieldStatus =
  | "match"
  | "mismatch"
  | "local_missing"
  | "truth_missing";

export type FieldDiff = {
  field: string;
  local: number | string | boolean | null;
  truth: number | string | boolean | null;
  /** local - truth for numeric fields. */
  delta: number | null;
  status: FieldStatus;
  /** Absolute tolerance that still counts as agreement. */
  tolerance: number | null;
};

export type EventDiff = {
  kind: "kill" | "death";
  tolerance_s: number;
  local_count: number;
  truth_count: number;
  matched: number;
  missed: number;
  extra: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  mean_abs_delta_s: number | null;
  mean_signed_delta_s: number | null;
  max_abs_delta_s: number | null;
};

export type MatchVerdict =
  | "confirmed"
  | "needs_review"
  | "ambiguous"
  | "unaligned";

/** One local match compared with one truth record. */
export type MatchDiff = {
  match_id: string;
  truth_battle_id: string | null;
  truth_source: TruthSource | null;
  verdict: MatchVerdict;
  alignment: AlignResult;
  fields: FieldDiff[];
  events: EventDiff[];
  notes: string[];
  generated_at: string;
};

export type CorrectionConfidence = "auto" | "needs_review";

export type CorrectionAction = "confirm" | "fill" | "replace";

/** A single trainable / reviewable correction derived from a match diff. */
export type CorrectionSample = {
  sample_id: string;
  match_id: string;
  truth_battle_id: string | null;
  truth_source: TruthSource | null;
  field: string;
  local: number | string | boolean | null;
  truth: number | string | boolean | null;
  action: CorrectionAction;
  confidence: CorrectionConfidence;
  reason: string;
  verdict: MatchVerdict;
  created_at: string;
};

export type DiffSummary = {
  matches: number;
  confirmed: number;
  needs_review: number;
  ambiguous: number;
  unaligned: number;
  fields: Array<{
    field: string;
    compared: number;
    matched: number;
    accuracy: number | null;
    mean_abs_delta: number | null;
  }>;
  events: Array<{
    kind: EventDiff["kind"];
    compared: number;
    precision: number | null;
    recall: number | null;
    mean_abs_delta_s: number | null;
  }>;
  corrections: {
    total: number;
    auto: number;
    needs_review: number;
    fill: number;
    replace: number;
    confirm: number;
  };
};
