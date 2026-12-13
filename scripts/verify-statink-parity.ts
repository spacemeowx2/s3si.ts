// Live field-by-field parity check: SplatNet 3 (what the Nintendo app shows)
// versus the stat.ink payload produced by `src/exporters/stat.ink.ts`.
//
// This is a developer tool. It never uploads anything to stat.ink: it only
// reads public stat.ink dictionaries (stage list) and your own SplatNet 3 data.
//
// Usage (point it at a *copy* of your profile so your real tokens are not
// rewritten by a token refresh):
//
//   mkdir -p /tmp/s3si-parity
//   cp "$HOME/Library/Application Support/s3si/profiles/<id>/profile.json" \
//      /tmp/s3si-parity/profile.json
//   S3SI_PROFILE=/tmp/s3si-parity/profile.json \
//     deno run -A scripts/verify-statink-parity.ts
//
// Exits non-zero when any mapped field differs.

import { FileStateBackend, Profile } from "../src/state.ts";
import { Splatnet3 } from "../src/splatnet3.ts";
import { GameFetcher } from "../src/GameFetcher.ts";
import { DEFAULT_ENV } from "../src/env.ts";
import { StatInkExporter } from "../src/exporters/stat.ink.ts";
import { MemoryCache } from "../src/cache.ts";
import {
  BattleListType,
  CoopHistoryDetail,
  CoopInfo,
  VsHistoryDetail,
  VsInfo,
} from "../src/types.ts";
import { b64Number } from "../src/utils.ts";

const profilePath = Deno.env.get("S3SI_PROFILE") ??
  "/tmp/s3si-parity/profile.json";
const outPath = Deno.env.get("S3SI_PARITY_OUT") ??
  "/tmp/s3si-parity/report.json";

const profile = new Profile({
  stateBackend: new FileStateBackend(profilePath),
  env: DEFAULT_ENV,
});
await profile.readState();
const splatnet = new Splatnet3({ profile, env: DEFAULT_ENV });
const fetcher = new GameFetcher({
  splatnet,
  state: profile.state,
  cache: new MemoryCache(),
});
const exporter = new StatInkExporter({
  // Only public GET endpoints are used (stage list); no credentials needed.
  statInkApiKey: Deno.env.get("STATINK_API_KEY") ?? "x".repeat(43),
  uploadMode: "Manual",
  env: DEFAULT_ENV,
});

type Row = {
  battle: string;
  mode: string;
  field: string;
  splatnet: string;
  payload: string;
  ok: boolean;
};

const rows: Row[] = [];

function fmt(value: unknown): string {
  if (value === undefined) return "<missing>";
  if (value === null) return "null";
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : value.toFixed(3);
  }
  return String(value);
}

function check(
  battle: string,
  mode: string,
  field: string,
  expected: unknown,
  actual: unknown,
) {
  const equal = Object.is(expected, actual) ||
    (typeof expected === "number" && typeof actual === "number" &&
      Math.abs(expected - actual) < 1e-6);
  rows.push({
    battle,
    mode,
    field,
    splatnet: fmt(expected),
    payload: fmt(actual),
    ok: equal,
  });
  return equal;
}

// stat.ink key dictionaries, duplicated on purpose: if the exporter mapping
// drifts, this independent table catches it.
const RULE: Record<string, string> = {
  TURF_WAR: "nawabari",
  AREA: "area",
  LOFT: "yagura",
  GOAL: "hoko",
  CLAM: "asari",
  TRI_COLOR: "tricolor",
};
const RESULT: Record<string, string> = {
  WIN: "win",
  LOSE: "lose",
  DEEMED_LOSE: "lose",
  EXEMPTED_LOSE: "exempted_lose",
  DRAW: "draw",
};
const DRAGON: Record<string, string | undefined> = {
  NORMAL: undefined,
  DECUPLE: "10x",
  DRAGON: "100x",
  DOUBLE_DRAGON: "333x",
};
const CONCH: Record<string, string | undefined> = {
  CONCH_SHELL_SCRAMBLE: "1x",
  CONCH_SHELL_SCRAMBLE_10: "10x",
  CONCH_SHELL_SCRAMBLE_33: "33x",
};
const COOP_EVENT: Record<number, string> = {
  1: "rush",
  2: "goldie_seeking",
  3: "griller",
  4: "mothership",
  5: "fog",
  6: "cohock_charge",
  7: "giant_tornado",
  8: "mudmouth_eruption",
};

function decodeId(id: string): string {
  return new TextDecoder().decode(
    Uint8Array.from(atob(id), (c) => c.charCodeAt(0)),
  );
}

function expectedLobby(detail: VsHistoryDetail): string {
  switch (detail.vsMode.mode) {
    case "REGULAR":
      return "regular";
    case "PRIVATE":
      return "private";
    case "X_MATCH":
      return "xmatch";
    case "LEAGUE":
      return "event";
    case "BANKARA":
      return detail.bankaraMatch?.mode === "CHALLENGE"
        ? "bankara_challenge"
        : "bankara_open";
    case "FEST": {
      const id = decodeId(detail.vsMode.id);
      if (id === "VsMode-6" || id === "VsMode-8") return "splatfest_open";
      return "splatfest_challenge";
    }
  }
}

function statInkStageKey(
  id: string,
  stages: { key: string; aliases: string[] }[],
) {
  const n = b64Number(id).toString();
  return stages.find((s) => s.aliases.includes(n))?.key;
}

async function compareVs(
  info: VsInfo,
  stages: { key: string; aliases: string[] }[],
) {
  const detail = info.detail;
  const body = await exporter.mapBattle(info);
  const self = detail.myTeam.players.find((p) => p.isMyself)!;
  const label = `${detail.vsMode.mode} ${detail.playedTime}`;
  const mode = detail.vsMode.mode;

  // --- battle identity / result ---------------------------------------------
  check(label, mode, "lobby", expectedLobby(detail), body.lobby);
  check(label, mode, "rule", RULE[detail.vsRule.rule], body.rule);
  check(label, mode, "result", RESULT[detail.judgement], body.result);
  check(
    label,
    mode,
    "stage",
    statInkStageKey(detail.vsStage.id, stages),
    body.stage,
  );
  check(label, mode, "weapon", String(b64Number(self.weapon.id)), body.weapon);
  check(label, mode, "inked", self.paint, body.inked);
  check(label, mode, "kill_or_assist", self.result?.kill, body.kill_or_assist);
  check(label, mode, "assist", self.result?.assist, body.assist);
  check(
    label,
    mode,
    "kill",
    self.result ? self.result.kill - self.result.assist : undefined,
    body.kill,
  );
  check(label, mode, "death", self.result?.death, body.death);
  check(label, mode, "special", self.result?.special, body.special);
  check(
    label,
    mode,
    "signal",
    self.result?.noroshiTry ?? undefined,
    body.signal,
  );
  check(
    label,
    mode,
    "medals",
    detail.awards.map((a) => a.name).join(","),
    (body.medals ?? []).join(","),
  );
  check(
    label,
    mode,
    "rank_in_team",
    detail.myTeam.players.indexOf(self) + 1,
    body.rank_in_team,
  );

  const startAt = Math.floor(new Date(detail.playedTime).getTime() / 1000);
  check(label, mode, "start_at", startAt, body.start_at);
  check(label, mode, "end_at", startAt + detail.duration, body.end_at);

  // --- turf war / anarchy counters -----------------------------------------
  if (detail.vsRule.rule === "TURF_WAR" || detail.vsRule.rule === "TRI_COLOR") {
    check(
      label,
      mode,
      "our_team_percent",
      (detail.myTeam.result?.paintRatio ?? 0) * 100,
      body.our_team_percent,
    );
    check(
      label,
      mode,
      "their_team_percent",
      (detail.otherTeams[0].result?.paintRatio ?? 0) * 100,
      body.their_team_percent,
    );
    check(
      label,
      mode,
      "our_team_inked",
      detail.myTeam.players.reduce((a, p) => a + p.paint, 0),
      body.our_team_inked,
    );
    check(
      label,
      mode,
      "their_team_inked",
      detail.otherTeams[0].players.reduce((a, p) => a + p.paint, 0),
      body.their_team_inked,
    );
  } else {
    check(
      label,
      mode,
      "our_team_count",
      detail.myTeam.result?.score ?? undefined,
      body.our_team_count,
    );
    check(
      label,
      mode,
      "their_team_count",
      detail.otherTeams[0].result?.score ?? undefined,
      body.their_team_count,
    );
  }
  if (detail.knockout) {
    check(
      label,
      mode,
      "knockout",
      detail.knockout === "NEITHER" ? "no" : "yes",
      body.knockout,
    );
  }

  // --- power values ---------------------------------------------------------
  // SplatNet 3 only exposes the value *after* the battle. The "before" value is
  // the previous battle's "after" value of the same Anarchy session; the
  // exporter chains it, so we can only compare when it is known.
  const bankara = detail.bankaraMatch;
  check(
    label,
    mode,
    "series_weapon_power_after",
    typeof bankara?.weaponPower === "number" ? bankara.weaponPower : undefined,
    body.series_weapon_power_after,
  );
  check(
    label,
    mode,
    "series_weapon_power_before",
    info.powerBefore?.seriesWeaponPower,
    body.series_weapon_power_before,
  );
  check(
    label,
    mode,
    "bankara_power_after",
    bankara?.bankaraPower?.power ?? undefined,
    body.bankara_power_after,
  );
  check(
    label,
    mode,
    "bankara_power_before",
    info.powerBefore?.bankaraPower,
    body.bankara_power_before,
  );

  const hasXMatch = detail.xMatch !== null;
  const lastXPower = hasXMatch ? detail.xMatch!.lastXPower : undefined;
  check(label, mode, "x_power_before", lastXPower, body.x_power_before);
  const measurement = info.groupInfo?.xMatchMeasurement;
  const xAfter = !hasXMatch ? undefined : info.challengeProgress?.index === 0 &&
      measurement?.state === "COMPLETED"
    ? measurement.xPowerAfter ?? undefined
    : lastXPower;
  check(label, mode, "x_power_after", xAfter, body.x_power_after);

  // --- Splatfest ------------------------------------------------------------
  const dragon = detail.festMatch?.dragonMatchType;
  check(
    label,
    mode,
    "fest_dragon",
    dragon ? DRAGON[dragon] : undefined,
    body.fest_dragon,
  );
  check(
    label,
    mode,
    "conch_clash",
    dragon ? CONCH[dragon] : undefined,
    body.conch_clash,
  );
  check(
    label,
    mode,
    "clout_change",
    detail.festMatch?.contribution,
    body.clout_change,
  );
  check(
    label,
    mode,
    "fest_power",
    detail.festMatch?.myFestPower ?? undefined,
    body.fest_power,
  );

  // --- Challenges / rank points --------------------------------------------
  check(
    label,
    mode,
    "event",
    detail.leagueMatch?.leagueMatchEvent?.id,
    body.event,
  );
  check(
    label,
    mode,
    "event_power",
    detail.leagueMatch?.myLeaguePower ?? undefined,
    body.event_power,
  );
  if (info.challengeProgress) {
    check(
      label,
      mode,
      "challenge_win",
      info.challengeProgress.winCount,
      body.challenge_win,
    );
    check(
      label,
      mode,
      "challenge_lose",
      info.challengeProgress.loseCount,
      body.challenge_lose,
    );
  }

  // --- full scoreboard, every player, every mapped field --------------------
  const rawTeams = [detail.myTeam, detail.otherTeams[0]];
  const payloadTeams = [body.our_team_players, body.their_team_players];
  for (let t = 0; t < rawTeams.length; t++) {
    for (let i = 0; i < rawTeams[t].players.length; i++) {
      const raw = rawTeams[t].players[i];
      const mapped = payloadTeams[t][i];
      const prefix = `scoreboard[${t}][${i}]`;
      check(
        label,
        mode,
        `${prefix}.me`,
        raw.isMyself ? "yes" : "no",
        mapped.me,
      );
      check(
        label,
        mode,
        `${prefix}.weapon`,
        String(b64Number(raw.weapon.id)),
        mapped.weapon,
      );
      check(label, mode, `${prefix}.inked`, raw.paint, mapped.inked);
      check(
        label,
        mode,
        `${prefix}.kill_or_assist`,
        raw.result?.kill,
        mapped.kill_or_assist,
      );
      check(label, mode, `${prefix}.assist`, raw.result?.assist, mapped.assist);
      check(label, mode, `${prefix}.death`, raw.result?.death, mapped.death);
      check(
        label,
        mode,
        `${prefix}.special`,
        raw.result?.special,
        mapped.special,
      );
      check(
        label,
        mode,
        `${prefix}.species`,
        raw.species === "INKLING" ? "inkling" : "octoling",
        mapped.species,
      );
      check(
        label,
        mode,
        `${prefix}.disconnected`,
        raw.result ? "no" : "yes",
        mapped.disconnected,
      );
    }
  }
}

async function compareCoop(info: CoopInfo) {
  const detail: CoopHistoryDetail = info.detail;
  const body = await exporter.mapCoop(info);
  const label = `COOP ${detail.playedTime}`;
  const mode = "COOP";
  const maxWaves = detail.rule === "TEAM_CONTEST" ? 5 : 3;

  check(
    label,
    mode,
    "stage",
    String(b64Number(detail.coopStage.id)),
    body.stage,
  );
  check(
    label,
    mode,
    "private",
    info.groupInfo?.mode === "PRIVATE_CUSTOM" ? "yes" : "no",
    body.private,
  );
  check(
    label,
    mode,
    "big_run",
    detail.rule === "BIG_RUN" ? "yes" : "no",
    body.big_run,
  );
  check(
    label,
    mode,
    "eggstra_work",
    detail.rule === "TEAM_CONTEST" ? "yes" : "no",
    body.eggstra_work,
  );
  if (detail.rule !== "TEAM_CONTEST") {
    check(
      label,
      mode,
      "danger_rate",
      detail.dangerRate * 100,
      body.danger_rate,
    );
  }
  check(label, mode, "king_smell", detail.smellMeter, body.king_smell);
  check(
    label,
    mode,
    "king_salmonid",
    detail.bossResult?.boss.id
      ? String(b64Number(detail.bossResult.boss.id))
      : undefined,
    body.king_salmonid,
  );
  check(
    label,
    mode,
    "clear_extra",
    detail.bossResult?.hasDefeatBoss ? "yes" : "no",
    body.clear_extra,
  );
  const clearWaves = detail.waveResults.length > 0
    ? detail.waveResults.filter((w) => w.waveNumber < maxWaves + 1).length - 1 +
      (detail.resultWave === 0 ? 1 : 0)
    : 0;
  check(label, mode, "clear_waves", clearWaves, body.clear_waves);
  check(label, mode, "job_point", detail.jobPoint, body.job_point);
  check(label, mode, "job_score", detail.jobScore, body.job_score);
  check(label, mode, "job_rate", detail.jobRate, body.job_rate);
  check(label, mode, "job_bonus", detail.jobBonus, body.job_bonus);
  check(
    label,
    mode,
    "golden_eggs",
    detail.waveResults.reduce((a, w) => a + w.teamDeliverCount, 0),
    body.golden_eggs,
  );
  check(
    label,
    mode,
    "power_eggs",
    detail.myResult.deliverCount +
      detail.memberResults.reduce((a, p) => a + p.deliverCount, 0),
    body.power_eggs,
  );
  check(label, mode, "gold_scale", detail.scale?.gold, body.gold_scale);
  check(label, mode, "silver_scale", detail.scale?.silver, body.silver_scale);
  check(label, mode, "bronze_scale", detail.scale?.bronze, body.bronze_scale);
  check(
    label,
    mode,
    "title_after",
    detail.afterGrade ? String(b64Number(detail.afterGrade.id)) : undefined,
    body.title_after,
  );
  check(
    label,
    mode,
    "title_exp_after",
    detail.afterGradePoint,
    body.title_exp_after,
  );
  check(
    label,
    mode,
    "player_count",
    1 + detail.memberResults.length,
    body.players.length,
  );
  check(
    label,
    mode,
    "wave_count",
    detail.waveResults.length,
    body.waves.length,
  );
  check(
    label,
    mode,
    "start_at",
    Math.floor(new Date(detail.playedTime).getTime() / 1000),
    body.start_at,
  );

  for (let i = 0; i < detail.waveResults.length; i++) {
    const raw = detail.waveResults[i];
    const wave = body.waves[i];
    check(
      label,
      mode,
      `wave[${i}].tide`,
      ["low", "normal", "high"][raw.waterLevel],
      wave.tide,
    );
    check(
      label,
      mode,
      `wave[${i}].event`,
      raw.eventWave ? COOP_EVENT[b64Number(raw.eventWave.id)] : undefined,
      wave.event,
    );
    check(
      label,
      mode,
      `wave[${i}].golden_quota`,
      raw.deliverNorm,
      wave.golden_quota,
    );
    check(
      label,
      mode,
      `wave[${i}].golden_appearances`,
      raw.goldenPopCount,
      wave.golden_appearances,
    );
    check(
      label,
      mode,
      `wave[${i}].golden_delivered`,
      raw.teamDeliverCount,
      wave.golden_delivered,
    );
  }

  for (let i = 0; i < detail.enemyResults.length; i++) {
    const raw = detail.enemyResults[i];
    const boss = body.bosses[String(b64Number(raw.enemy.id))];
    check(
      label,
      mode,
      `boss[${i}].appearances`,
      raw.popCount,
      boss?.appearances,
    );
    check(
      label,
      mode,
      `boss[${i}].defeated`,
      raw.teamDefeatCount,
      boss?.defeated,
    );
    check(
      label,
      mode,
      `boss[${i}].defeated_by_me`,
      raw.defeatCount,
      boss?.defeated_by_me,
    );
  }
}

// --- pick real battles from the account -------------------------------------

const bankaraGroups =
  (await splatnet.getBankaraBattleHistories()).bankaraBattleHistories
    .historyGroups.nodes;
const xGroups = (await splatnet.getXBattleHistories()).xBattleHistories
  .historyGroups.nodes;
const coopGroups = (await splatnet.getCoopHistories()).coopResult.historyGroups
  .nodes;
const flatten = (nodes: { historyDetails: { nodes: { id: string }[] } }[]) =>
  nodes.flatMap((g) => g.historyDetails.nodes.map((n) => n.id));

const picked = new Map<string, string>();
const push = (mode: string, id: string | undefined) => {
  if (id) picked.set(id, mode);
};

// Series battle with an older sibling in the same series (before-value case).
const wholeSeries = Deno.env.get("S3SI_PARITY_SERIES") === "1";
for (const group of bankaraGroups) {
  const nodes = group.historyDetails.nodes;
  if (nodes.length < 2) continue;
  for (let i = 0; i < nodes.length - 1; i++) {
    const detail =
      (await splatnet.getBattleDetail(nodes[i].id)).vsHistoryDetail;
    if (typeof detail.bankaraMatch?.weaponPower === "number") {
      if (wholeSeries) {
        for (const node of nodes) push("bankara_challenge", node.id);
      } else {
        push("bankara_challenge", nodes[i].id);
      }
      break;
    }
  }
  if ([...picked.values()].includes("bankara_challenge")) break;
}

for (const id of flatten(bankaraGroups)) {
  const detail = (await splatnet.getBattleDetail(id)).vsHistoryDetail;
  if (detail.bankaraMatch?.mode === "OPEN") {
    push("bankara_open", id);
    break;
  }
}

const xIds = flatten(xGroups);
const regularIds = await splatnet.getBattleList(BattleListType.Regular)
  .catch(() => [] as string[]);
push("x", xIds[0]);
push("regular", regularIds[0]);
push("coop", flatten(coopGroups)[0]);

// Historical Splatfest records can be older than the live history window, so
// they are passed in explicitly:
//   S3SI_PARITY_EXTRA_IDS="<base64 vsResultId>,<base64 vsResultId>"
const extraIds = (Deno.env.get("S3SI_PARITY_EXTRA_IDS") ?? "")
  .split(",")
  .map((id) => id.trim())
  .filter((id) => id.length > 0);
for (const id of extraIds) {
  try {
    const detail = (await splatnet.getBattleDetail(id)).vsHistoryDetail;
    push(detail.festMatch ? "fest" : detail.vsMode.mode, id);
  } catch {
    // older result may have rotated out of SplatNet 3
  }
}

const stages = await (await fetch("https://stat.ink/api/v3/stage")).json() as {
  key: string;
  aliases: string[];
}[];

console.log(
  `selected ${picked.size} battles: ${[...picked.values()].join(", ")}`,
);

for (const [id, mode] of picked) {
  try {
    if (mode === "coop") {
      const info = await fetcher.fetch("CoopInfo", id) as CoopInfo;
      await compareCoop(info);
    } else {
      const info = await fetcher.fetch("VsInfo", id) as VsInfo;
      await compareVs(info, stages);
    }
  } catch (e) {
    rows.push({
      battle: id,
      mode,
      field: "<error>",
      splatnet: (e as Error).message,
      payload: "",
      ok: false,
    });
  }
}

const failed = rows.filter((r) => !r.ok);
const byBattle = new Map<string, Row[]>();
for (const row of rows) {
  const list = byBattle.get(row.battle) ?? [];
  list.push(row);
  byBattle.set(row.battle, list);
}

for (const [battle, list] of byBattle) {
  const bad = list.filter((r) => !r.ok);
  console.log(
    `\n${battle}\n  ${list.length - bad.length}/${list.length} fields match` +
      (bad.length ? ` — ${bad.length} MISMATCH` : ""),
  );
  for (const r of bad) {
    console.log(`  ✗ ${r.field}: splatnet=${r.splatnet} payload=${r.payload}`);
  }
  for (
    const r of list.filter((r) =>
      /series_weapon_power|bankara_power|conch_clash|fest_dragon|x_power|clout|kill_or_assist|death|special|inked|result|rule|lobby|stage|weapon|our_team_count|their_team_count|challenge_/
        .test(
          r.field,
        ) && !r.field.startsWith("scoreboard")
    )
  ) {
    console.log(`  ✓ ${r.field}: ${r.splatnet} = ${r.payload}`);
  }
}

await Deno.mkdir("/tmp/s3si-parity", { recursive: true });
await Deno.writeTextFile(
  outPath,
  JSON.stringify({ generatedAt: new Date().toISOString(), rows }, null, 2),
);

console.log(
  `\n${
    rows.length - failed.length
  }/${rows.length} fields match across ${byBattle.size} battles/coops`,
);
if (failed.length > 0) {
  console.error(`FAILED: ${failed.length} mismatched fields`);
  Deno.exit(1);
}
