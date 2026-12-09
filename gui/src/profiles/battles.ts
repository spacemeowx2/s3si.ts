import type { BattleRecord } from "../mygo";
import { t, type TKey } from "../i18n";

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
  return record.rule;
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
