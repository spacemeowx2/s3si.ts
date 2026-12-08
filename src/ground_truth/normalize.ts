/**
 * Reduce each authoritative source to `TruthBattle`.
 *
 * Nintendo's GraphQL payload is typed, so the SplatNet adapter reads it
 * directly. stat.ink is a public JSON API with a broad, loosely typed
 * schema, so its adapter narrows defensively and leaves anything it does not
 * understand as `null`: a field the truth source cannot prove must never turn
 * into a silent mismatch downstream.
 */

import type { VsHistoryDetail } from "../types.ts";
import type {
  LocalPlayer,
  Outcome,
  TruthBattle,
  TruthPlayer,
  TruthSource,
} from "./types.ts";

function record(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * Nintendo wraps ids as base64 of `VsStage-21` / `Weapon-47`.
 *
 * The GraphQL types say `string`, so the wrapper survives until here; a plain
 * value (`"21"`, a stat.ink number) is returned untouched. Without this the
 * diff compares a decoded local id against base64 and reports a false
 * mismatch on every real SplatNet battle.
 */
export function nintendoId(value: unknown): string | null {
  const text = stringOrNull(value);
  if (!text) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return text;
  try {
    const match = /^[A-Za-z]+-(.+)$/.exec(atob(text));
    if (match) return match[1];
  } catch {
    // Not base64 after all; the raw value is still the best id we have.
  }
  return text;
}

/** Narrow localized stat.ink labels (`{zh_CN, en_US, ...}`) to a string. */
function localized(value: unknown, prefer: string[]): string | null {
  const direct = stringOrNull(value);
  if (direct) return direct;
  const map = record(value);
  if (!map) return null;
  for (const key of [...prefer, "en_US", "ja_JP"]) {
    const text = stringOrNull(map[key]);
    if (text) return text;
  }
  return null;
}

export function outcomeOf(raw: unknown): Outcome {
  const text = String(raw ?? "").trim().toUpperCase();
  if (text === "WIN") return "WIN";
  if (text === "LOSE" || text === "DEEMED_LOSE" || text === "EXEMPTED_LOSE") {
    return "LOSE";
  }
  if (text === "DRAW") return "DRAW";
  return "UNKNOWN";
}

const RULES: Record<string, string> = {
  turf_war: "TURF_WAR",
  nawabari: "TURF_WAR",
  area: "AREA",
  loft: "LOFT",
  yagura: "LOFT",
  goal: "GOAL",
  hoko: "GOAL",
  clam: "CLAM",
  asari: "CLAM",
  tri_color: "TRI_COLOR",
};

/** Canonical rule id; localized labels fall back to null. */
export function ruleId(raw: unknown): string | null {
  const text = String(raw ?? "").trim().toLowerCase().replace(/\s+/g, "_");
  return RULES[text] ?? null;
}

const MODES: Record<string, string> = {
  regular: "REGULAR",
  bankara: "BANKARA",
  bankara_open: "BANKARA",
  bankara_challenge: "BANKARA",
  x: "X_MATCH",
  x_match: "X_MATCH",
  league: "LEAGUE",
  fest: "FEST",
  private: "PRIVATE",
};

export function modeId(raw: unknown): string | null {
  const text = String(raw ?? "").trim().toLowerCase();
  if (MODES[text]) return MODES[text];
  if (text.startsWith("bankara")) return "BANKARA";
  return null;
}

function selfFromTeams(teams: TruthPlayer[]): TruthPlayer | null {
  return teams.find((player) => player.is_self) ?? null;
}

function splatnetPlayer(
  player: VsHistoryDetail["myTeam"]["players"][number],
  team: TruthPlayer["team"],
): TruthPlayer {
  return {
    name: stringOrNull(player.name),
    team,
    is_self: player.isMyself === true,
    weapon: stringOrNull(player.weapon?.name),
    weapon_id: nintendoId(player.weapon?.id),
    abilities: [
      stringOrNull(player.headGear?.primaryGearPower?.name),
      ...(player.headGear?.additionalGearPowers ?? []).map((power) =>
        stringOrNull(power?.name)
      ),
      stringOrNull(player.clothingGear?.primaryGearPower?.name),
      ...(player.clothingGear?.additionalGearPowers ?? []).map((power) =>
        stringOrNull(power?.name)
      ),
      stringOrNull(player.shoesGear?.primaryGearPower?.name),
      ...(player.shoesGear?.additionalGearPowers ?? []).map((power) =>
        stringOrNull(power?.name)
      ),
    ].filter((name): name is string => name != null),
    head_gear: stringOrNull(player.headGear?.name),
    clothing_gear: stringOrNull(player.clothingGear?.name),
    shoes_gear: stringOrNull(player.shoesGear?.name),
    kill: numberOrNull(player.result?.kill),
    death: numberOrNull(player.result?.death),
    assist: numberOrNull(player.result?.assist),
    special: numberOrNull(player.result?.special),
    paint: numberOrNull(player.paint),
  };
}

/** Nintendo's own record of a battle, from `VsHistoryDetailQuery`. */
export function truthFromSplatnet(
  detail: VsHistoryDetail,
  now: Date = new Date(),
): TruthBattle {
  const teams: TruthPlayer[] = [
    ...detail.myTeam.players.map((player) => splatnetPlayer(player, "self")),
    ...detail.otherTeams.flatMap((team) =>
      team.players.map((player) => splatnetPlayer(player, "enemy"))
    ),
  ];
  const self = selfFromTeams(teams);
  const enemyTeam = detail.otherTeams[0];
  const knockout = detail.knockout == null
    ? null
    : detail.knockout === "NEITHER"
    ? false
    : detail.knockout === "WIN" || detail.knockout === "LOSE";

  return {
    battle_id: detail.id,
    source: "splatnet3",
    played_at: detail.playedTime,
    fetched_at: now.toISOString(),
    duration_s: numberOrNull(detail.duration),
    mode: modeId(detail.vsMode?.mode),
    rule: ruleId(detail.vsRule?.rule),
    stage: stringOrNull(detail.vsStage?.name),
    stage_id: nintendoId(detail.vsStage?.id),
    weapon: self?.weapon ?? null,
    weapon_id: self?.weapon_id ?? null,
    outcome: outcomeOf(detail.judgement),
    knockout,
    self: self
      ? {
        kills: self.kill,
        deaths: self.death,
        assists: self.assist,
        ka: self.kill != null && self.assist != null
          ? self.kill + self.assist
          : null,
        specials: self.special,
        paint: self.paint,
      }
      : null,
    teams,
    scores: {
      self: numberOrNull(detail.myTeam?.result?.score),
      enemy: numberOrNull(enemyTeam?.result?.score),
      turf_self: numberOrNull(detail.myTeam?.result?.paintRatio),
    },
    replay_code: null,
    death_times: null,
  };
}

function statinkPlayer(raw: unknown): TruthPlayer | null {
  const player = record(raw);
  if (!player) return null;
  const weapon = record(player.weapon);
  const gear = record(player.gear);
  const abilities = [
    ...(Array.isArray(player.abilities) ? player.abilities : []),
    ...(gear ? Object.values(gear) : []),
  ]
    .map((entry) => {
      const value = record(entry);
      return value ? localized(value.name, []) : localized(entry, []);
    })
    .filter((name): name is string => name != null);

  const team = String(player.team ?? "");
  return {
    name: stringOrNull(player.name),
    team: team === "my" ? "self" : "enemy",
    is_self: player.is_me === true,
    weapon: localized(weapon?.name, []),
    weapon_id: numberOrNull(weapon?.splatnet)?.toString() ?? null,
    abilities,
    head_gear: null,
    clothing_gear: null,
    shoes_gear: null,
    kill: numberOrNull(player.kill),
    death: numberOrNull(player.death),
    assist: numberOrNull(player.assist),
    special: numberOrNull(player.special),
    paint: numberOrNull(player.point),
  };
}

/** A public stat.ink battle row (`GET /api/v2/battle?screen_name=...`). */
export function truthFromStatInk(
  raw: unknown,
  now: Date = new Date(),
): TruthBattle {
  const battle = record(raw);
  if (!battle) throw new Error("stat.ink battle is not an object");

  const id = battle.id != null ? String(battle.id) : null;
  if (!id) throw new Error("stat.ink battle has no id");

  const start = record(battle.start_at);
  const end = record(battle.end_at);
  const startSeconds = numberOrNull(start?.time);
  const endSeconds = numberOrNull(end?.time);
  const iso = stringOrNull(start?.iso8601);
  const playedAt = iso
    ? new Date(iso).toISOString()
    : startSeconds != null
    ? new Date(startSeconds * 1000).toISOString()
    : null;
  if (!playedAt) throw new Error("stat.ink battle has no start time");

  const mode = record(battle.mode);
  const lobby = record(battle.lobby);
  const rule = record(battle.rule);
  const map = record(battle.map);
  const weapon = record(battle.weapon);
  const players = (Array.isArray(battle.players) ? battle.players : [])
    .map(statinkPlayer)
    .filter((player): player is TruthPlayer => player != null);
  const self = selfFromTeams(players);

  const kills = numberOrNull(battle.kill);
  const killOrAssist = numberOrNull(battle.kill_or_assist);
  const deaths = numberOrNull(battle.death);
  const specials = numberOrNull(battle.special);
  const paint = numberOrNull(battle.my_point);
  const fallbackSelf = kills != null || deaths != null
    ? {
      kills,
      deaths,
      assists: kills != null && killOrAssist != null && killOrAssist >= kills
        ? killOrAssist - kills
        : null,
      ka: killOrAssist ?? (kills != null ? kills : null),
      specials,
      paint,
    }
    : null;

  return {
    battle_id: `statink:${id}`,
    source: "stat.ink",
    played_at: playedAt,
    fetched_at: now.toISOString(),
    duration_s: startSeconds != null && endSeconds != null
      ? Math.max(0, endSeconds - startSeconds)
      : null,
    mode: modeId(mode?.key) ?? modeId(lobby?.key),
    rule: ruleId(rule?.key),
    stage: localized(map?.name, []) ?? stringOrNull(map?.key),
    stage_id: null,
    weapon: localized(weapon?.name, []),
    weapon_id: numberOrNull(weapon?.splatnet)?.toString() ?? null,
    outcome: outcomeOf(battle.result),
    knockout: battle.knock_out == null
      ? null
      : String(battle.knock_out).toLowerCase() === "yes",
    self: self
      ? {
        kills: self.kill,
        deaths: self.death,
        assists: self.assist,
        ka: self.kill != null && self.assist != null
          ? self.kill + self.assist
          : null,
        specials: self.special,
        paint: self.paint,
      }
      : fallbackSelf,
    teams: players,
    scores: {
      self: numberOrNull(battle.my_team_point),
      enemy: numberOrNull(battle.his_team_point),
      turf_self: numberOrNull(battle.my_team_percent),
    },
    replay_code: null,
    death_times: null,
  };
}

/**
 * `video-analyzer/eval/truth/*.json`: hand-annotated frame review.
 *
 * `splats_and_assists` is one combined counter on the results screen, so the
 * assist count is derived only when the direct kill rows exist; otherwise it
 * stays null instead of being guessed.
 */
export function truthFromEvalTruth(
  raw: unknown,
  now: Date = new Date(),
): TruthBattle {
  const file = record(raw);
  if (!file) throw new Error("eval truth is not an object");
  const matchId = stringOrNull(file.match_id);
  if (!matchId) throw new Error("eval truth has no match_id");

  const result = record(file.result) ?? {};
  const events = Array.isArray(file.events) ? file.events : [];
  const kills: number[] = [];
  const deaths: number[] = [];
  for (const entry of events) {
    const event = record(entry);
    if (!event) continue;
    const t = numberOrNull(event.t);
    if (t == null) continue;
    if (event.event === "kill") kills.push(t);
    if (event.event === "death") deaths.push(t);
  }

  const total = numberOrNull(result.splats_and_assists);
  const assists = total != null && kills.length > 0
    ? Math.max(0, total - kills.length)
    : null;

  return {
    battle_id: matchId,
    source: "eval-truth",
    played_at: "",
    fetched_at: now.toISOString(),
    duration_s: null,
    mode: null,
    rule: null,
    stage: null,
    stage_id: null,
    weapon: null,
    weapon_id: null,
    outcome: outcomeOf(result.outcome),
    knockout: null,
    self: {
      kills: kills.length > 0 ? kills.length : null,
      deaths: numberOrNull(result.deaths),
      assists,
      ka: total,
      specials: numberOrNull(result.specials),
      paint: numberOrNull(result.turf_p),
    },
    teams: [],
    scores: { self: null, enemy: null, turf_self: null },
    replay_code: null,
    death_times: deaths.length > 0 ? deaths : null,
  };
}

/** Read a stat.ink payload that may be one row or an array of rows. */
export function truthListFromStatInk(
  raw: unknown,
  now: Date = new Date(),
): TruthBattle[] {
  const rows = Array.isArray(raw) ? raw : [raw];
  const out: TruthBattle[] = [];
  for (const row of rows) {
    try {
      out.push(truthFromStatInk(row, now));
    } catch {
      // A malformed row is skipped rather than failing the whole sync.
    }
  }
  return out;
}

export function sourceOf(value: string): TruthSource {
  if (value === "splatnet3" || value === "stat.ink" || value === "eval-truth") {
    return value;
  }
  throw new Error(`unknown truth source: ${value}`);
}

export type { LocalPlayer };
