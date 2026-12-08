/**
 * Turn what the local pipeline actually produced into a `LocalObservation`.
 *
 * Two producers exist today and they answer different questions:
 *
 * - `live_next` (`*.events.jsonl`) has per-event kill/death timestamps but no
 *   results screen, so assists, specials and paint stay `null`.
 * - the scanner pseudo-labels (`pseudo-labels/**\/*.jsonl`) have the results
 *   table read from the screen (KA / D / SP / paint) but no kill timestamps,
 *   so `events.kills` is empty.
 *
 * Both are reported as-is. A field a producer does not emit must stay `null`,
 * never `0`, or the diff would blame the pipeline for something it never
 * claimed.
 */

import type {
  LocalObservation,
  LocalPlayer,
  Outcome,
  SelfTotals,
  TruthTeam,
} from "./types.ts";

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? value as Json
    : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function scalarId(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  return null;
}

/** Scanner mode/rule codes as the product prints them on the objective bar. */
const SCANNER_RULES: Record<string, string> = {
  SZ: "AREA",
  TC: "LOFT",
  RM: "GOAL",
  CB: "CLAM",
  TW: "TURF_WAR",
};

/**
 * The recording name is a local wall-clock time (`2026-11-29_07-04-37`).
 * `tzOffsetMinutes` is `Date#getTimezoneOffset()` for the machine that wrote
 * the name: positive west of UTC, negative east of it.
 */
export function startedAtFromMatchId(
  matchId: string,
  tzOffsetMinutes: number,
): string | null {
  const match = matchId.match(
    /(\d{4})-(\d{2})-(\d{2})[ _](\d{2})-(\d{2})-(\d{2})/,
  );
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  return new Date(asUtc + tzOffsetMinutes * 60_000).toISOString();
}

function emptyEvents() {
  return {
    kills: [] as number[],
    deaths: [] as number[],
    specials: [] as number[],
    special_deaths: [] as number[],
  };
}

/** `live_next` writes one JSON object per line; see `PipelineEvent`. */
export function observationFromLiveEvents(
  matchId: string,
  raw: string,
  startedAt: string | null = null,
): LocalObservation {
  const events: Json[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = asRecord(JSON.parse(trimmed));
      if (parsed) events.push(parsed);
    } catch {
      // A truncated tail line from a live run is normal.
    }
  }

  // Keep the last session; an events file can span several battles.
  const sessions = events.filter((event) => event.type === "session_start");
  const battleId = num(sessions.at(-1)?.battle_id);
  const inSession = (event: Json) =>
    battleId == null || num(event.battle_id) === battleId;

  const kills: number[] = [];
  const deaths: number[] = [];
  let assists = 0;
  let startT: number | null = null;
  let endT: number | null = null;

  for (const event of events) {
    if (!inSession(event)) continue;
    const t = num(event.t);
    if (t == null) continue;
    switch (event.type) {
      case "session_start":
        startT = t;
        break;
      case "session_end":
        endT = t;
        break;
      case "kill":
        kills.push(t);
        break;
      case "assist":
        assists++;
        break;
      case "death":
        deaths.push(t);
        break;
    }
  }

  const self: SelfTotals = {
    kills: kills.length,
    deaths: deaths.length,
    assists: assists > 0 ? assists : null,
    ka: null,
    specials: null,
    paint: null,
  };

  return {
    match_id: matchId,
    source: "live_next",
    started_at: startedAt,
    duration_s: startT != null && endT != null ? endT - startT : null,
    mode: null,
    rule: null,
    stage: null,
    stage_id: null,
    weapon: null,
    weapon_id: null,
    outcome: "UNKNOWN",
    self,
    events: { ...emptyEvents(), kills, deaths },
    teams: [],
  };
}

function playerFromScanner(raw: unknown, team: TruthTeam): LocalPlayer {
  const player = asRecord(raw) ?? {};
  return {
    name: text(player.name),
    team,
    is_self: false,
    weapon: null,
    weapon_id: scalarId(player.weaponId),
    abilities: (Array.isArray(player.abilities) ? player.abilities : [])
      .map((slot) => {
        const list = Array.isArray(slot) ? slot : [slot];
        return list.map(String).join("");
      })
      .filter((name) => name !== ""),
    kill: null,
    death: num(player.d),
    assist: null,
    ka: num(player.ka),
    special: num(player.s),
    paint: num(player.paint),
  };
}

function outcomeFromScanner(result: Json, selfName: string | null): Outcome {
  const winner = num(result.winner);
  if (winner == null || selfName == null) return "UNKNOWN";
  const teams = Array.isArray(result.teams) ? result.teams : [];
  const selfIndex = teams.findIndex((team) => {
    const entry = asRecord(team);
    const players = Array.isArray(entry?.players) ? entry.players : [];
    return players.some((player) => {
      const name = text(asRecord(player)?.name);
      return name != null &&
        name.trim().toLowerCase() === selfName.trim().toLowerCase();
    });
  });
  if (selfIndex < 0) return "UNKNOWN";
  return selfIndex === winner ? "WIN" : "LOSE";
}

/**
 * Scanner pseudo-labels: the export has a `result` row with the 8-player
 * results table and per-slot status edges. Identity comes from the X-map
 * `self` flag, then from the results table by name.
 */
export function observationFromScannerLabels(
  matchId: string,
  raw: string,
  startedAt: string | null = null,
): LocalObservation {
  const rows: Json[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = asRecord(JSON.parse(trimmed));
      if (parsed) rows.push(parsed);
    } catch {
      // Skip a malformed row instead of losing the whole file.
    }
  }

  const of = (type: string) =>
    rows.filter((row) => row.event_type === type).map((row) =>
      asRecord(row.payload) ?? {}
    );

  const start = of("match_start")[0] ?? {};
  const objective = of("objective")[0] ?? {};
  const result = of("result")[0] ?? null;

  // Identity: the minimap roster is the only place that names the POV player.
  let selfName: string | null = null;
  let selfWeaponId: string | null = null;
  for (const minimap of of("minimap_roster")) {
    const teammates = Array.isArray(minimap.teammates) ? minimap.teammates : [];
    for (const entry of teammates) {
      const player = asRecord(entry);
      if (player?.self === true) {
        selfName = text(player.name);
        selfWeaponId = scalarId(player.weaponId);
      }
    }
  }
  // `weapon_seen` names the POV slot but in HUD order, which is not the
  // results-table order, so it can only supply the weapon id.
  if (selfWeaponId == null) {
    for (const seen of of("weapon_seen")) {
      if (seen.self === true) {
        selfWeaponId = scalarId(seen.weapon_id);
        break;
      }
    }
  }

  const teams: LocalPlayer[] = [];
  const resultTeams = Array.isArray(result?.teams) ? result.teams : [];
  resultTeams.forEach((team, index) => {
    const entry = asRecord(team) ?? {};
    const players = Array.isArray(entry.players) ? entry.players : [];
    for (const player of players) {
      const mapped = playerFromScanner(player, index === 0 ? "self" : "enemy");
      mapped.is_self = selfName != null && mapped.name != null &&
        mapped.name.trim().toLowerCase() === selfName.trim().toLowerCase();
      teams.push(mapped);
    }
  });

  const selfPlayer = selfName == null
    ? null
    : teams.find((player) => player.is_self) ?? null;

  // Charge state of the POV special gauge: a death while charged is the
  // "died with special" signal, which only the local pipeline can see.
  let charged = false;
  const deaths: number[] = [];
  const specials: number[] = [];
  const specialDeaths: number[] = [];
  for (const row of rows) {
    const payload = asRecord(row.payload) ?? {};
    if (payload.self !== true) continue;
    const t = num(row.video_t);
    if (t == null) continue;
    switch (row.event_type) {
      case "special_ready":
        charged = true;
        break;
      case "special_used":
        charged = false;
        specials.push(t);
        break;
      case "player_dead":
        deaths.push(t);
        if (charged) {
          specialDeaths.push(t);
          charged = false;
        }
        break;
    }
  }

  const mode = text(start.mode) ?? text(objective.mode);
  const outcome: Outcome = result
    ? outcomeFromScanner(result, selfName)
    : "UNKNOWN";
  const self: SelfTotals | null = selfPlayer
    ? {
      kills: null,
      deaths: selfPlayer.death,
      assists: null,
      ka: selfPlayer.ka,
      specials: selfPlayer.special,
      paint: selfPlayer.paint,
    }
    : null;

  const startsAt = num(start.starts_at);
  const endsAt = num(start.ends_at);

  return {
    match_id: matchId,
    source: "scanner-labels",
    started_at: startedAt,
    duration_s: startsAt != null && endsAt != null ? endsAt - startsAt : null,
    mode: null,
    rule: SCANNER_RULES[String(mode ?? "").toUpperCase()] ?? null,
    stage: text(start.stage_name),
    stage_id: scalarId(start.stage_id),
    weapon: null,
    weapon_id: selfWeaponId,
    outcome,
    self,
    events: {
      ...emptyEvents(),
      deaths,
      specials,
      special_deaths: specialDeaths,
    },
    teams,
  };
}
