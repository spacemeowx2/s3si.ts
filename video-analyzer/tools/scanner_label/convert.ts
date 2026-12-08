/**
 * Convert public sendou.ink/scanner VoD exports into s3si.ts pseudo-labels.
 *
 * Input (per match, produced by the capture driver or by hand):
 *   <raw>/<match_id>/match.json     match summary + objective/player samples
 *   <raw>/<match_id>/events.json    per-frame typed events (weapons, minimap)
 *   <raw>/<match_id>/scan-log.json  optional detector scheduling log
 *   <raw>/<match_id>/meta.json      optional { scanner_build, ui_lang, recording }
 *
 * Output:
 *   <out>/<match_id>.jsonl         one PseudoLabel per line
 *   <out>/<match_id>.summary.json  per-match capability summary
 *   <out>/manifest.json            aggregate inventory + hashes
 *
 * This tool only reads data the scanner exported.  It contains no scanner
 * source, model, or template; it is an independent clean-room converter.
 *
 * Usage:
 *   deno run --allow-read --allow-write video-analyzer/tools/scanner_label/convert.ts \
 *     --raw video-analyzer/pseudo-labels/sendou-scanner/raw \
 *     --out video-analyzer/pseudo-labels/sendou-scanner \
 *     --ui-lang zh-Hans
 */

import type {
  LabelCounts,
  MatchSummary,
  PseudoLabel,
  PseudoLabelManifest,
  PseudoLabelType,
  RawEvent,
  RawExport,
  RawMatch,
} from "./schema.ts";

const HERE = new URL(".", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1",
);
const REPO = `${HERE}../../..`;

type Flags = Map<string, string | true>;
const BOOLEAN = new Set(["--force"]);

function parseFlags(args: string[]): Flags {
  const flags: Flags = new Map();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (!key.startsWith("--")) throw new Error(`unexpected argument: ${key}`);
    if (BOOLEAN.has(key)) {
      flags.set(key, true);
      continue;
    }
    const value = args[i + 1];
    if (value === undefined) throw new Error(`missing value for ${key}`);
    flags.set(key, value);
    i++;
  }
  return flags;
}

const flag = (f: Flags, key: string): string | undefined => {
  const v = f.get(key);
  return typeof v === "string" ? v : undefined;
};

const round = (n: number, digits = 3): number => {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
};

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await Deno.readTextFile(path)) as T;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function topWeapon(event: RawEvent, team: number, slot: number): number | null {
  const data = event.data as
    | { slots?: { weaponId: number; score?: number }[][][] }
    | undefined;
  const candidates = data?.slots?.[team]?.[slot];
  return candidates?.[0]?.weaponId ?? null;
}

function topWeaponScore(
  event: RawEvent,
  team: number,
  slot: number,
): number | null {
  const data = event.data as
    | { slots?: { weaponId: number; score?: number }[][][] }
    | undefined;
  return data?.slots?.[team]?.[slot]?.[0]?.score ?? null;
}

export type Identity = {
  /** Team index whose `players` array is the POV player's team. */
  self_team: number | null;
  /** Slot inside that team; indexes `playerStatus.samples[].dead[team]`. */
  self_slot: number | null;
  self_name: string | null;
  self_weapon_id: number | null;
  /** Where the mapping came from; `none` means it is not usable. */
  source: "pov" | "scoreboard-name" | "none";
  /**
   * Whether `self_team`/`self_slot` may be trusted as a `playerStatus` index.
   *
   * Only a results-screen read pins the roster order down: across the matches
   * checked here the per-slot `player_dead` counts then equal the scoreboard's
   * `d` column exactly.  Without a results screen the scanner's roster comes
   * from the X-map, whose order does not match the status matrix, so the slot
   * is a hint, not an index.
   */
  reliable: boolean;
};

/** True when the export carries a real results table (K/A/D columns filled). */
export function hasScoreboard(match: RawMatch): boolean {
  return (match.teams ?? []).some((team) =>
    (team.players ?? []).some((p) => p.ka != null || p.d != null)
  );
}

/**
 * Locate the POV player in the exported roster.
 *
 * Exports that read a results screen also carry `pov: {team, index}`, which is
 * authoritative.  Exports without one fall back to matching the X-map `self`
 * name against the roster, but then `playerStatus` keeps its own internal slot
 * order, so the position is only a hint.
 */
export function resolveIdentity(
  match: RawMatch,
  events: RawEvent[],
): Identity {
  const minimap = events.find((e) => e.type === "Minimap");
  const self = (minimap?.data as
    | {
      teammates?: {
        self?: boolean;
        name?: string | null;
        weaponId?: number | null;
      }[];
    }
    | undefined)?.teammates?.find((p) => p.self);
  const selfName = self?.name ?? null;
  const pov = match.pov as { team?: number; index?: number } | null;
  if (
    pov && typeof pov.team === "number" && typeof pov.index === "number" &&
    match.teams?.[pov.team]?.players?.[pov.index]
  ) {
    return {
      self_team: pov.team,
      self_slot: pov.index,
      self_name: match.teams[pov.team].players[pov.index].name ?? selfName,
      self_weapon_id: match.teams[pov.team].players[pov.index].weaponId ??
        self?.weaponId ?? null,
      source: "pov",
      reliable: true,
    };
  }
  if (selfName && hasScoreboard(match)) {
    for (let team = 0; team < (match.teams ?? []).length; team++) {
      const slot = (match.teams[team].players ?? []).findIndex((p) =>
        p.name === selfName
      );
      if (slot >= 0) {
        return {
          self_team: team,
          self_slot: slot,
          self_name: selfName,
          self_weapon_id: self?.weaponId ?? null,
          source: "scoreboard-name",
          reliable: true,
        };
      }
    }
  }
  return {
    self_team: null,
    self_slot: null,
    self_name: selfName,
    self_weapon_id: self?.weaponId ?? null,
    source: "none",
    reliable: false,
  };
}

/** Deaths and special uses per team slot, counted from the status matrix. */
export function statusCounts(match: RawMatch): {
  deaths: number[][];
  specials: number[][];
} {
  const samples = [...(match.playerStatus?.samples ?? [])].sort((a, b) =>
    a.t - b.t
  );
  const deaths: number[][] = [];
  const specials: number[][] = [];
  let prev: (typeof samples)[number] | null = null;
  for (const sample of samples) {
    for (let team = 0; team < sample.dead.length; team++) {
      deaths[team] ??= [];
      specials[team] ??= [];
      for (let slot = 0; slot < sample.dead[team].length; slot++) {
        deaths[team][slot] ??= 0;
        specials[team][slot] ??= 0;
        if (!prev) continue;
        if (!prev.dead?.[team]?.[slot] && sample.dead[team][slot]) {
          deaths[team][slot]++;
        }
        if (prev.special?.[team]?.[slot] && !sample.special[team][slot]) {
          specials[team][slot]++;
        }
      }
    }
    prev = sample;
  }
  return { deaths, specials };
}

function edgeEvents(
  match: RawMatch,
  identity: Identity,
): PseudoLabel[] {
  const out: PseudoLabel[] = [];
  const samples = [...(match.playerStatus?.samples ?? [])].sort((a, b) =>
    a.t - b.t
  );
  const lastSpecial: boolean[][] = [];
  const lastDead: boolean[][] = [];
  const readySince: (number | null)[][] = [];
  for (const sample of samples) {
    for (let team = 0; team < sample.special.length; team++) {
      lastSpecial[team] ??= [];
      lastDead[team] ??= [];
      readySince[team] ??= [];
      for (let slot = 0; slot < sample.special[team].length; slot++) {
        const special = sample.special[team][slot];
        const dead = sample.dead[team][slot];
        const prevSpecial = lastSpecial[team][slot];
        const prevDead = lastDead[team][slot];
        if (prevSpecial === false && special === true) {
          readySince[team][slot] = sample.t;
          out.push({
            match_id: "",
            video_t: round(sample.t),
            event_type: "special_ready",
            payload: {
              team,
              slot,
              self: identity.reliable && identity.self_team === team &&
                identity.self_slot === slot,
              time_left: sample.time,
            },
            source: "sendou-scanner",
            ui_lang: "",
          });
        } else if (prevSpecial === true && special === false) {
          const since = readySince[team][slot];
          out.push({
            match_id: "",
            video_t: round(sample.t),
            event_type: "special_used",
            payload: {
              team,
              slot,
              self: identity.reliable && identity.self_team === team &&
                identity.self_slot === slot,
              time_left: sample.time,
              ready_since: since == null ? null : round(since),
              held_s: since == null ? null : round(sample.t - since),
            },
            source: "sendou-scanner",
            ui_lang: "",
          });
          readySince[team][slot] = null;
        }
        if (prevDead === false && dead === true) {
          out.push({
            match_id: "",
            video_t: round(sample.t),
            event_type: "player_dead",
            payload: {
              team,
              slot,
              self: identity.reliable && identity.self_team === team &&
                identity.self_slot === slot,
              time_left: sample.time,
            },
            source: "sendou-scanner",
            ui_lang: "",
          });
        } else if (prevDead === true && dead === false) {
          out.push({
            match_id: "",
            video_t: round(sample.t),
            event_type: "player_alive",
            payload: {
              team,
              slot,
              self: identity.reliable && identity.self_team === team &&
                identity.self_slot === slot,
              time_left: sample.time,
            },
            source: "sendou-scanner",
            ui_lang: "",
          });
        }
        lastSpecial[team][slot] = special;
        lastDead[team][slot] = dead;
      }
    }
  }
  return out;
}

function weaponEvents(
  events: RawEvent[],
  identity: Identity,
): PseudoLabel[] {
  const out: PseudoLabel[] = [];
  const last: (number | null)[][] = [];
  for (const event of events.filter((e) => e.type === "StripWeapons")) {
    for (let team = 0; team < 2; team++) {
      last[team] ??= [];
      for (let slot = 0; slot < 4; slot++) {
        const id = topWeapon(event, team, slot);
        if (id == null || last[team][slot] === id) continue;
        last[team][slot] = id;
        out.push({
          match_id: "",
          video_t: round(event.t),
          event_type: "weapon_seen",
          payload: {
            team,
            slot,
            self: identity.self_weapon_id != null &&
              id === identity.self_weapon_id && team === 0,
            weapon_id: id,
            confidence: topWeaponScore(event, team, slot),
          },
          source: "sendou-scanner",
          ui_lang: "",
        });
      }
    }
  }
  return out;
}

function resultPayload(match: RawMatch): Record<string, unknown> | null {
  const players = match.teams.flatMap((team) => team.players ?? []);
  const hasStats = players.some((p) =>
    p.ka != null || p.d != null || p.s != null || p.paint != null
  );
  if (
    !hasStats && match.matchScores == null && match.winner == null &&
    (match.replayCode == null || match.replayCode === "")
  ) return null;
  return {
    winner: match.winner,
    match_scores: match.matchScores,
    replay_code: match.replayCode,
    teams: match.teams,
    has_stats: hasStats,
  };
}

function killEvents(match: RawMatch, key: string): PseudoLabel[] {
  const raw = match[key];
  if (!Array.isArray(raw)) return [];
  const out: PseudoLabel[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as { t?: number; time?: number; [k: string]: unknown };
    const t = row.t ?? row.time;
    if (typeof t !== "number") continue;
    out.push({
      match_id: "",
      video_t: round(t),
      event_type: key === "kills" ? "kill" : key as PseudoLabelType,
      payload: row as Record<string, unknown>,
      source: "sendou-scanner",
      ui_lang: "",
    });
  }
  return out;
}

export function convert(
  matchId: string,
  raw: RawExport,
  uiLang: string,
  stageName: string | null,
  scannerBuild: string | null,
  recording: string | null,
): { labels: PseudoLabel[]; summary: MatchSummary } {
  const { match, events } = raw;
  const identity = resolveIdentity(match, events);
  const selfSlot = identity.self_slot;
  const labels: PseudoLabel[] = [];
  const push = (
    t: number,
    type: PseudoLabelType,
    payload: Record<string, unknown>,
  ) => {
    labels.push({
      match_id: matchId,
      video_t: round(t),
      event_type: type,
      payload,
      source: "sendou-scanner",
      ui_lang: uiLang,
    });
  };

  push(match.startsAt, "match_start", {
    starts_at: round(match.startsAt),
    ends_at: round(match.endsAt),
    stage_id: match.stage,
    stage_name: stageName,
    scanner_build: scannerBuild,
    mode: match.mode,
    lobby: match.lobby,
    cast: match.cast,
  });
  push(match.startsAt, "roster", {
    teams: match.teams,
    self_team: identity.self_team,
    self_slot: selfSlot,
    self_reliable: identity.reliable,
  });

  const minimap = events.find((e) => e.type === "Minimap");
  if (minimap?.data) {
    push(minimap.t, "minimap_roster", minimap.data as Record<string, unknown>);
  }

  for (const sample of match.objective?.samples ?? []) {
    push(sample.t, "objective", {
      mode: match.objective?.mode ?? null,
      time_left: sample.time,
      score: sample.score,
      penalty: sample.penalty,
      control: sample.control,
    });
  }

  for (const sample of match.playerStatus?.samples ?? []) {
    push(sample.t, "player_status", {
      time_left: sample.time,
      special: sample.special,
      dead: sample.dead,
    });
  }

  for (const event of edgeEvents(match, identity)) {
    event.match_id = matchId;
    event.ui_lang = uiLang;
    labels.push(event);
  }
  for (const event of weaponEvents(events, identity)) {
    event.match_id = matchId;
    event.ui_lang = uiLang;
    labels.push(event);
  }
  labels.push(
    ...killEvents(match, "kills").map((event) => ({
      ...event,
      match_id: matchId,
      ui_lang: uiLang,
    })),
  );

  const result = resultPayload(match);
  if (result) push(match.endsAt, "result", result);
  if (match.replayCode) {
    push(match.endsAt, "replay_code", { replay_code: match.replayCode });
  }

  push(match.endsAt, "match_end", {
    starts_at: round(match.startsAt),
    ends_at: round(match.endsAt),
    duration_s: round(match.endsAt - match.startsAt),
  });

  labels.sort((a, b) =>
    a.video_t - b.video_t ||
    a.event_type.localeCompare(b.event_type)
  );

  const counts: LabelCounts = {};
  for (const label of labels) {
    counts[label.event_type] = (counts[label.event_type] ?? 0) + 1;
  }
  const status = statusCounts(match);
  const scoreboardDeaths = match.teams.map((team) =>
    (team.players ?? []).map((p) => p.d ?? null)
  );
  const summary: MatchSummary = {
    match_id: matchId,
    video: recording ?? (events[0]?.vod as string | undefined) ?? "",
    ui_lang: uiLang,
    starts_at: round(match.startsAt),
    ends_at: round(match.endsAt),
    duration_s: round(match.endsAt - match.startsAt),
    stage_id: match.stage,
    stage_name: stageName,
    mode: match.mode,
    lobby: match.lobby,
    self_team: identity.self_team,
    self_slot: selfSlot,
    self_name: identity.self_name,
    self_weapon_id: identity.self_weapon_id,
    self_source: identity.source,
    self_reliable: identity.reliable,
    scoreboard: result?.has_stats === true,
    has_scoreboard: result?.has_stats === true,
    has_objective: (match.objective?.samples.length ?? 0) > 0,
    has_player_status: (match.playerStatus?.samples.length ?? 0) > 0,
    objective_mode: match.objective?.mode ?? null,
    status_deaths: status.deaths,
    status_specials: status.specials,
    scoreboard_deaths: scoreboardDeaths,
    result: {
      winner: match.winner,
      match_scores: match.matchScores,
      replay_code: match.replayCode,
      teams: match.teams,
    },
    counts,
  };
  return { labels, summary };
}

async function main(): Promise<void> {
  const flags = parseFlags(Deno.args);
  const rawRoot = flag(flags, "--raw") ??
    `${REPO}/video-analyzer/pseudo-labels/sendou-scanner/raw`;
  const outRoot = flag(flags, "--out") ??
    `${REPO}/video-analyzer/pseudo-labels/sendou-scanner`;
  const uiLang = flag(flags, "--ui-lang") ?? "unknown";
  const scannerBuild = flag(flags, "--scanner-build") ?? null;
  const stageMapPath = flag(flags, "--stage-map") ??
    `${HERE}stage-names.json`;
  const only = flag(flags, "--match");
  const force = flags.has("--force");

  const stageNames = await readJson<Record<string, string>>(stageMapPath)
    .catch(() => ({} as Record<string, string>));
  await Deno.mkdir(outRoot, { recursive: true });

  const entries: string[] = [];
  for await (const entry of Deno.readDir(rawRoot)) {
    if (!entry.isDirectory) continue;
    if (only && entry.name !== only) continue;
    if (await exists(`${rawRoot}/${entry.name}/match.json`)) {
      entries.push(entry.name);
    }
  }
  entries.sort();

  const matches: MatchSummary[] = [];
  const files: PseudoLabelManifest["files"] = {};
  for (const matchId of entries) {
    const dir = `${rawRoot}/${matchId}`;
    const meta = await readJson<{
      scanner_build?: string;
      ui_lang?: string;
      recording?: string;
    }>(`${dir}/meta.json`).catch(() =>
      ({}) as {
        scanner_build?: string;
        ui_lang?: string;
        recording?: string;
      }
    );
    const outJsonl = `${outRoot}/${matchId}.jsonl`;
    const outSummary = `${outRoot}/${matchId}.summary.json`;
    if (!force && await exists(outJsonl) && await exists(outSummary)) {
      console.error(`skip ${matchId} (exists; --force to redo)`);
      matches.push(await readJson<MatchSummary>(outSummary));
    } else {
      const match = await readJson<RawMatch>(`${dir}/match.json`);
      const events = await readJson<RawEvent[]>(`${dir}/events.json`)
        .catch(() => []);
      const stageName = match.stage == null
        ? null
        : stageNames[String(match.stage)] ?? null;
      const lang = meta.ui_lang ?? uiLang;
      const summaryLang = lang;
      const result = convert(
        matchId,
        { match, events },
        summaryLang,
        stageName,
        meta.scanner_build ?? scannerBuild,
        meta.recording ?? null,
      );
      const text = result.labels.map((line) =>
        JSON.stringify(line)
      ).join("\n") +
        (result.labels.length ? "\n" : "");
      await Deno.writeTextFile(outJsonl, text);
      await Deno.writeTextFile(
        outSummary,
        JSON.stringify(result.summary, null, 2) + "\n",
      );
      console.error(
        `wrote ${matchId}: ${result.labels.length} labels ` +
          `(${
            Object.entries(result.summary.counts).map(([k, v]) => `${k}=${v}`)
              .join(" ")
          })`,
      );
      matches.push(result.summary);
      files[`${matchId}.jsonl`] = {
        bytes: new TextEncoder().encode(text).length,
        sha256: await sha256(text),
      };
    }
  }

  const manifest: PseudoLabelManifest = {
    version: 1,
    source: "sendou-scanner",
    scanner_build: scannerBuild,
    generated_at: new Date().toISOString(),
    ui_lang: uiLang,
    matches,
    files,
  };
  await Deno.writeTextFile(
    `${outRoot}/manifest.json`,
    JSON.stringify(manifest, null, 2) + "\n",
  );
  console.error(
    `manifest: ${matches.length} matches → ${outRoot}/manifest.json`,
  );
}

if (import.meta.main) {
  await main();
}
