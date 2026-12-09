import type { BattleRecord } from "../mygo";
import { getLanguage, t, type TKey } from "../i18n";
import { BOSS_NAMES, RULE_NAMES, STAGE_NAMES, WEAPON_NAMES, type GameNames } from "./gameData";

const VS_MODES: Record<string, TKey> = {
  REGULAR: "battles.mode.regular",
  BANKARA: "battles.mode.bankara",
  X_MATCH: "battles.mode.xMatch",
  LEAGUE: "battles.mode.league",
  PRIVATE: "battles.mode.private",
  FEST: "battles.mode.fest",
};

const COOP_MODES: Record<string, TKey> = {
  REGULAR: "battles.mode.coop",
  BIG_RUN: "battles.mode.bigRun",
  TEAM_CONTEST: "battles.mode.teamContest",
};

const RULE_KEYS: Record<string, TKey> = {
  TURF_WAR: "battles.rule.turfWar",
  AREA: "battles.rule.areas",
  LOFT: "battles.rule.tower",
  GOAL: "battles.rule.rainmaker",
  CLAM: "battles.rule.clam",
  TRI_COLOR: "battles.rule.tricolor",
};

function indexByName(table: Record<string, GameNames>): Record<string, string> {
  const index: Record<string, string> = {};
  for (const [id, names] of Object.entries(table)) {
    for (const value of [names.zh, names.en, names.ja]) {
      if (value && !index[value]) index[value] = id;
    }
  }
  return index;
}

const STAGE_BY_NAME = indexByName(STAGE_NAMES);
const RULE_BY_NAME = indexByName(RULE_NAMES);
const BOSS_BY_NAME = indexByName(BOSS_NAMES);
const WEAPON_BY_NAME = indexByName(WEAPON_NAMES);

function gameLabel(
  table: Record<string, GameNames>,
  byName: Record<string, string>,
  id: string,
  fallback: string,
): string {
  const key = id && table[id] ? id : byName[fallback];
  return key ? gameName(table[key], fallback) : fallback;
}

function gameName(names: GameNames | undefined, fallback: string): string {
  if (!names) return fallback;
  const language = getLanguage();
  const value = language === "zh-CN" ? names.zh : language === "ja" ? names.ja : names.en;
  return value || fallback;
}

export function battleStageLabel(record: BattleRecord): string {
  return gameLabel(STAGE_NAMES, STAGE_BY_NAME, record.stageId, record.stage);
}

export function battleWeaponLabel(id: string, fallback: string): string {
  // Salmon Run exports only carry localized weapon names, so resolve them back
  // to an id through the name table before picking the UI language.
  return gameLabel(WEAPON_NAMES, WEAPON_BY_NAME, id, fallback);
}

export function battleBossLabel(record: BattleRecord): string {
  return gameLabel(BOSS_NAMES, BOSS_BY_NAME, record.bossId, record.boss);
}

export type BattleTone = "win" | "lose" | "draw" | "coop";

export function battleTone(record: BattleRecord): BattleTone {
  if (record.kind === "COOP") return "coop";
  if (record.result === "WIN") return "win";
  if (record.result === "DRAW") return "draw";
  return "lose";
}

export function battleResultLabel(record: BattleRecord): string {
  if (record.kind === "COOP") {
    return record.cleared ? t("battles.result.cleared") : t("battles.result.failed");
  }
  switch (record.result) {
    case "WIN":
      return t("battles.result.win");
    case "DRAW":
      return t("battles.result.draw");
    default:
      return t("battles.result.lose");
  }
}

export function battleModeLabel(record: BattleRecord): string {
  const key = record.kind === "COOP"
    ? COOP_MODES[record.mode]
    : VS_MODES[record.mode];
  return key ? t(key) : record.mode;
}

export function battleRuleLabel(record: BattleRecord): string {
  if (record.kind === "COOP") return battleModeLabel(record);
  if (record.ruleId && RULE_NAMES[record.ruleId]) {
    return gameName(RULE_NAMES[record.ruleId], record.rule);
  }
  const byName = RULE_BY_NAME[record.rule];
  if (byName) return gameName(RULE_NAMES[byName], record.rule);
  const key = RULE_KEYS[record.rule];
  return key ? t(key) : record.rule;
}

/** m:ss for VS battles; coop battles do not expose a duration. */
export function fmtBattleDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function battleWinRate(records: BattleRecord[]): {
  wins: number;
  losses: number;
  rate: number | null;
  kills: number;
  deaths: number;
  kd: string;
} {
  let wins = 0;
  let losses = 0;
  let kills = 0;
  let deaths = 0;
  for (const record of records) {
    if (record.kind !== "VS") continue;
    kills += record.kills;
    deaths += record.deaths;
    if (record.result === "WIN") wins++;
    else if (record.result !== "DRAW") losses++;
  }
  const total = wins + losses;
  return {
    wins,
    losses,
    rate: total > 0 ? Math.round((wins / total) * 100) : null,
    kills,
    deaths,
    kd: deaths > 0 ? (kills / deaths).toFixed(2) : kills > 0 ? "∞" : "—",
  };
}
