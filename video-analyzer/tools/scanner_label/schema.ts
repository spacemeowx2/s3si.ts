/**
 * Clean-room interchange types for third-party scanner output.
 *
 * The shapes here are a *tolerant* description of the JSON that the public
 * sendou.ink/scanner web product stores for a scanned VoD (site build
 * 6e0beebacd at the time of writing).  They are written from observed exports,
 * not copied from the scanner's source.  Unknown/new fields are preserved in
 * `raw` payloads so a schema drift never crashes the converter.
 */

/** One frame-time observation emitted by the scanner for a whole VoD. */
export type RawEvent = {
  v?: number;
  type: string;
  t: number;
  scores?: Record<string, number>;
  data?: Record<string, unknown>;
  vod?: string;
  hasFrame?: boolean;
  id?: number;
};

export type RawObjectiveSample = {
  t: number;
  time: number | null;
  score: [number, number] | null;
  penalty: [number | null, number | null] | null;
  control: number | null;
};

export type RawPlayerStatusSample = {
  t: number;
  time: number | null;
  /** `special[team][slot]` — the top-HUD special-ready glow. */
  special: boolean[][];
  /** `dead[team][slot]` — splatted / waiting to respawn. */
  dead: boolean[][];
};

export type RawPlayer = {
  name: string | null;
  weaponId: number | null;
  paint: number | null;
  /** Splats + assists, as shown by the results screen. */
  ka: number | null;
  d: number | null;
  s: number | null;
  abilities?: (string | null)[][];
  [key: string]: unknown;
};

export type RawTeam = { players: RawPlayer[]; [key: string]: unknown };

export type RawMatch = {
  startsAt: number;
  endsAt: number;
  playedAt: number | null;
  lobby: string | null;
  mode: string | null;
  stage: number | null;
  matchScores: unknown;
  replayCode: string | null;
  cast: boolean;
  objective: {
    mode: string | null;
    samples: RawObjectiveSample[];
  } | null;
  playerStatus: { samples: RawPlayerStatusSample[] } | null;
  kills: unknown;
  teams: RawTeam[];
  winner: unknown;
  pov: unknown;
  clips: unknown[];
  [key: string]: unknown;
};

/** Detector scheduling mask recorded per decoded frame. */
export type RawScanLane = {
  tStart: number;
  tEnd: number;
  frames: unknown[][];
};

export type RawScanLog = {
  v: number;
  detectors: string[];
  types: string[];
  lanes: RawScanLane[];
};

/** A browser-local export: `match.json`, `events.json`, `scan-log.json`. */
export type RawExport = {
  match: RawMatch;
  events: RawEvent[];
  scanLog?: RawScanLog;
};

/** One normalised pseudo-label row, the unit every downstream tool reads. */
export type PseudoLabel = {
  match_id: string;
  /** Video time in seconds, same clock as the source recording. */
  video_t: number;
  event_type: PseudoLabelType;
  payload: Record<string, unknown>;
  source: "sendou-scanner";
  ui_lang: string;
};

export type PseudoLabelType =
  | "match_start"
  | "match_end"
  | "roster"
  | "minimap_roster"
  | "objective"
  | "player_status"
  | "player_dead"
  | "player_alive"
  | "special_ready"
  | "special_used"
  | "weapon_seen"
  | "kill"
  | "death"
  | "assist"
  | "result"
  | "replay_code"
  | "coach_moment";

/** Per-match counts used by the manifest and the report. */
export type LabelCounts = Partial<Record<PseudoLabelType, number>>;

export type MatchSummary = {
  match_id: string;
  video: string;
  ui_lang: string;
  starts_at: number;
  ends_at: number;
  duration_s: number;
  stage_id: number | null;
  stage_name: string | null;
  mode: string | null;
  lobby: string | null;
  /** Top-HUD slot whose weapon matches the minimap `self` player. */
  self_slot: number | null;
  self_name: string | null;
  self_weapon_id: number | null;
  /** Roster index of the POV team inside `result.teams`. */
  self_team: number | null;
  /** How the POV player was located (`pov`, `scoreboard-name`, or nothing). */
  self_source: "pov" | "scoreboard-name" | "none";
  /**
   * `self_team`/`self_slot` are only trustworthy when the results table was
   * read; otherwise the roster comes from the X-map and keeps a different
   * order than `playerStatus`.
   */
  self_reliable: boolean;
  /** Deaths per `[team][slot]` counted from the status matrix edges. */
  status_deaths: number[][];
  /** Special uses per `[team][slot]` counted from the status matrix edges. */
  status_specials: number[][];
  /** The results table's own death column, for cross-checking the matrix. */
  scoreboard_deaths: (number | null)[][];
  scoreboard: boolean;
  has_scoreboard: boolean;
  has_objective: boolean;
  has_player_status: boolean;
  objective_mode: string | null;
  result: {
    winner: unknown;
    match_scores: unknown;
    replay_code: string | null;
    teams: RawTeam[];
  };
  counts: LabelCounts;
};

export type PseudoLabelManifest = {
  version: 1;
  source: "sendou-scanner";
  scanner_build: string | null;
  generated_at: string;
  ui_lang: string;
  matches: MatchSummary[];
  files: Record<string, { bytes: number; sha256: string }>;
};
