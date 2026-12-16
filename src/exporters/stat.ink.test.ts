import { assert, assertEquals } from "../../dev_deps.ts";
import { VsInfo } from "../types.ts";
import { resolveStatInkIdentity, StatInkExporter } from "./stat.ink.ts";
import { S3SI_VERSION, USERAGENT } from "../constant.ts";
import { DEFAULT_ENV } from "../env.ts";
import bankaraChallenge from "./fixtures/bankara-challenge.json" with {
  type: "json",
};
import bankaraOpen from "./fixtures/bankara-open.json" with { type: "json" };
import splatfestConchClash from "./fixtures/splatfest-conch-clash.json" with {
  type: "json",
};
import splatfestDragon from "./fixtures/splatfest-dragon.json" with {
  type: "json",
};
import xMatch from "./fixtures/x-match.json" with { type: "json" };

/**
 * The exporter resolves stages through the stat.ink stage list (network). The
 * fixtures already use real stage IDs, so the tests only need a stable key.
 */
class FixtureExporter extends StatInkExporter {
  override mapStage(): Promise<string> {
    return Promise.resolve("test-stage");
  }
}

const exporter = new FixtureExporter({
  statInkApiKey: "x".repeat(43),
  uploadMode: "Manual",
  env: DEFAULT_ENV,
});

function clone<T>(value: T): T {
  return structuredClone(value);
}

function fixture(value: unknown): VsInfo {
  return clone(value) as VsInfo;
}

Deno.test("mapBattle maps a real Anarchy (Series) battle", async () => {
  const game = fixture(bankaraChallenge);
  const power = game.detail.bankaraMatch!.weaponPower!;

  assert(typeof power === "number" && power > 0, "fixture has weaponPower");

  const body = await exporter.mapBattle(game);

  assertEquals(body.lobby, "bankara_challenge");
  assertEquals(body.rule, "yagura");
  assertEquals(body.result, "win");
  assertEquals(body.series_weapon_power_after, power);
  assertEquals(body.series_weapon_power_before, undefined);
  assertEquals(body.bankara_power_before, undefined);
  assertEquals(body.bankara_power_after, undefined);
  assertEquals(body.conch_clash, undefined);
  assertEquals(body.fest_dragon, undefined);

  assertEquals(body.our_team_players.length, 4);
  assertEquals(body.their_team_players.length, 4);

  const me = body.our_team_players.find((p) => p.me === "yes");
  assert(me, "self player is exported");
  assertEquals(me.kill_or_assist, 22);
  assertEquals(me.assist, 3);
  assertEquals(me.kill, 19);
  assertEquals(me.death, 5);
  assertEquals(me.special, 6);
  assertEquals(me.inked, 1526);
  assertEquals(me.weapon, "47");
  assertEquals(body.knockout, "no");
});

Deno.test("mapBattle chains series_weapon_power_before", async () => {
  const game = fixture(bankaraChallenge);
  const before = 1681.356673867099;
  game.powerBefore = { seriesWeaponPower: before };

  const body = await exporter.mapBattle(game);

  assertEquals(body.series_weapon_power_before, before);
  assertEquals(
    body.series_weapon_power_after,
    game.detail.bankaraMatch!.weaponPower,
  );
});

Deno.test("mapBattle keeps a zero Series Weapon Power", async () => {
  const game = fixture(bankaraChallenge);
  // SplatNet 3 returns 0 for a battle that does not count (e.g. a draw).
  game.detail.bankaraMatch!.weaponPower = 0;
  game.powerBefore = null;

  const body = await exporter.mapBattle(game);

  assertEquals(body.series_weapon_power_after, 0);
  assertEquals(body.series_weapon_power_before, undefined);
});

Deno.test("mapBattle omits Series Weapon Power when SplatNet 3 has none", async () => {
  const game = fixture(bankaraChallenge);
  game.detail.bankaraMatch!.weaponPower = null;
  // A stale "before" value must not leak into a battle without an "after".
  game.powerBefore = { seriesWeaponPower: 1681.356673867099 };

  const body = await exporter.mapBattle(game);

  assertEquals(body.series_weapon_power_after, undefined);
  assertEquals(body.series_weapon_power_before, undefined);
});

Deno.test("mapBattle maps Anarchy (Open) bankara power before/after", async () => {
  const game = fixture(bankaraOpen);
  assertEquals(game.detail.bankaraMatch!.mode, "OPEN");
  game.detail.bankaraMatch!.bankaraPower = { power: 2345.6 };
  game.powerBefore = { bankaraPower: 2300.5 };

  const body = await exporter.mapBattle(game);

  assertEquals(body.lobby, "bankara_open");
  assertEquals(body.bankara_power_after, 2345.6);
  assertEquals(body.bankara_power_before, 2300.5);
  assertEquals(body.series_weapon_power_after, undefined);
  // Anarchy (Open) is a Rainmaker-like rule: a real knockout can happen.
  assertEquals(body.knockout, "yes");
});

Deno.test("mapBattle omits bankara power for real Open battles without one", async () => {
  const game = fixture(bankaraOpen);
  const body = await exporter.mapBattle(game);

  assertEquals(body.bankara_power_before, undefined);
  assertEquals(body.bankara_power_after, undefined);
});

Deno.test("mapBattle maps every Conch Clash and Dragon multiplier", async () => {
  const cases = [
    ["NORMAL", undefined, undefined],
    ["DECUPLE", "10x", undefined],
    ["DRAGON", "100x", undefined],
    ["DOUBLE_DRAGON", "333x", undefined],
    ["CONCH_SHELL_SCRAMBLE", undefined, "1x"],
    ["CONCH_SHELL_SCRAMBLE_10", undefined, "10x"],
    ["CONCH_SHELL_SCRAMBLE_33", undefined, "33x"],
  ] as const;

  for (const [dragonMatchType, festDragon, conchClash] of cases) {
    const game = fixture(splatfestConchClash);
    game.detail.festMatch!.dragonMatchType = dragonMatchType;

    const body = await exporter.mapBattle(game);

    assertEquals(body.fest_dragon, festDragon, dragonMatchType);
    assertEquals(body.conch_clash, conchClash, dragonMatchType);
  }
});

Deno.test("mapBattle maps a real Conch Clash battle", async () => {
  const game = fixture(splatfestConchClash);

  assertEquals(game.detail.festMatch!.dragonMatchType, "CONCH_SHELL_SCRAMBLE");
  assertEquals(game.detail.festMatch!.conchShell, 1);

  const body = await exporter.mapBattle(game);

  assertEquals(body.lobby, "splatfest_open");
  assertEquals(body.conch_clash, "1x");
  assertEquals(body.fest_dragon, undefined);
  assertEquals(body.clout_change, 0);
  // Turf War has no knockout condition: the field must stay unset.
  assertEquals(body.knockout, undefined);
});

Deno.test("mapBattle maps a real 10x Splatfest battle", async () => {
  const game = fixture(splatfestDragon);
  const body = await exporter.mapBattle(game);

  assertEquals(body.lobby, "splatfest_challenge");
  assertEquals(body.fest_dragon, "10x");
  assertEquals(body.conch_clash, undefined);
  assertEquals(body.clout_change, 16430);
  assertEquals(body.knockout, undefined);
});

Deno.test("mapBattle maps a real X Battle x power", async () => {
  const game = fixture(xMatch);
  const lastXPower = game.detail.xMatch!.lastXPower!;

  const body = await exporter.mapBattle(game);

  assertEquals(body.lobby, "xmatch");
  assertEquals(body.x_power_before, lastXPower);
  // challengeProgress.index is 1, so the measurement only belongs to battle 0.
  assertEquals(body.x_power_after, lastXPower);
  assertEquals(body.knockout, "no");

  const first = fixture(xMatch);
  first.challengeProgress = { index: 0, winCount: 1, loseCount: 0 };
  first.groupInfo = {
    bankaraMatchChallenge: null,
    xMatchMeasurement: {
      state: "COMPLETED",
      xPowerAfter: 1801.701531232724,
      isInitial: false,
      winCount: 3,
      loseCount: 0,
      maxInitialBattleCount: 5,
      maxWinCount: 3,
      maxLoseCount: 3,
      vsRule: { name: "真格蛤蜊", rule: "CLAM", id: "VnNSdWxlLTQ=" },
    },
  };
  const firstBody = await exporter.mapBattle(first);
  assertEquals(firstBody.x_power_before, lastXPower);
  assertEquals(firstBody.x_power_after, 1801.701531232724);
});

Deno.test("mapBattle omits knockout for Turf War and Tricolor", async () => {
  for (const source of [splatfestConchClash, splatfestDragon]) {
    for (const knockout of ["NEITHER", "WIN"] as const) {
      const game = fixture(source);
      game.detail.knockout = knockout;

      const body = await exporter.mapBattle(game);

      assertEquals(body.rule, "nawabari");
      assertEquals(
        body.knockout,
        undefined,
        `${game.detail.vsRule.rule}/${knockout}`,
      );
    }
  }

  for (const knockout of ["NEITHER", "WIN"] as const) {
    const game = fixture(splatfestConchClash);
    game.detail.vsRule.rule = "TRI_COLOR";
    game.detail.knockout = knockout;

    const body = await exporter.mapBattle(game);

    assertEquals(body.rule, "tricolor");
    assertEquals(body.knockout, undefined, `TRI_COLOR/${knockout}`);
  }
});

Deno.test("mapBattle maps knockout for every ranked rule", async () => {
  const cases = [
    ["WIN", "yes"],
    ["LOSE", "yes"],
    ["NEITHER", "no"],
  ] as const;

  for (const rule of ["AREA", "LOFT", "GOAL", "CLAM"] as const) {
    for (const [knockout, expected] of cases) {
      const game = fixture(bankaraOpen);
      game.detail.vsRule.rule = rule;
      game.detail.knockout = knockout;

      const body = await exporter.mapBattle(game);

      assertEquals(body.knockout, expected, `${rule}/${knockout}`);
    }
  }
});

Deno.test("stat.ink identity keeps CLI defaults unchanged", async () => {
  const id = resolveStatInkIdentity(() => undefined);
  assertEquals(id.agent, "s3si.ts");
  assertEquals(id.agentVersion, S3SI_VERSION);
  assertEquals(id.userAgent, USERAGENT);
  assert(/^[A-Za-z0-9._-]+$/.test(id.agent) && id.agent.length <= 32);
  assert(
    /^[A-Za-z0-9._-]+$/.test(id.agentVersion) &&
      id.agentVersion.length <= 32,
  );
  const result = await exporter.mapBattle(fixture(bankaraOpen));
  assertEquals(result.agent, "s3si.ts");
  assertEquals(result.agent_version, S3SI_VERSION);
});

Deno.test("stat.ink identity switches to the GUI client", () => {
  const values: Record<string, string> = { S3SI_CLIENT: "gui" };
  const id = resolveStatInkIdentity((key) => values[key]);
  assertEquals(id.agent, "s3si-gui");
  assertEquals(id.agentVersion, S3SI_VERSION);
  assertEquals(
    id.userAgent,
    `s3si-gui/${S3SI_VERSION} (https://github.com/spacemeowx2/s3si.ts)`,
  );
  assert(/^[A-Za-z0-9._-]+$/.test(id.agent) && id.agent.length <= 32);
});

Deno.test("stat.ink identity accepts a valid explicit agent override", () => {
  const values: Record<string, string> = {
    S3SI_CLIENT: "gui",
    S3SI_AGENT_NAME: "s3si.ts-gui",
  };
  const id = resolveStatInkIdentity((key) => values[key]);
  assertEquals(id.agent, "s3si.ts-gui");
  assertEquals(id.agentVersion, S3SI_VERSION);
  assertEquals(
    id.userAgent,
    `s3si.ts-gui/${S3SI_VERSION} (https://github.com/spacemeowx2/s3si.ts)`,
  );
});

Deno.test("stat.ink identity rejects malformed agent overrides", () => {
  for (
    const bad of [
      "",
      "has space",
      "-leading-dash",
      "x".repeat(33),
      "agent/../../evil",
    ]
  ) {
    const id = resolveStatInkIdentity((key) =>
      key === "S3SI_AGENT_NAME"
        ? bad
        : key === "S3SI_CLIENT"
        ? "gui"
        : undefined
    );
    assertEquals(id.agent, "s3si-gui", bad);
  }
});

Deno.test("mapBattle reports the GUI agent in the uploaded payload", async () => {
  const guiExporter = new FixtureExporter({
    statInkApiKey: "x".repeat(43),
    uploadMode: "Manual",
    env: DEFAULT_ENV,
    identity: resolveStatInkIdentity((key) =>
      key === "S3SI_CLIENT" ? "gui" : undefined
    ),
  });
  const body = await guiExporter.mapBattle(fixture(bankaraOpen));
  assertEquals(body.agent, "s3si-gui");
  assertEquals(body.agent_version, S3SI_VERSION);
});
