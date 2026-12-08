import { assert, assertEquals } from "../../dev_deps.ts";
import type { VsHistoryDetail } from "../types.ts";
import { evalTruth, splatnetDetail, statinkBattle } from "./fixtures.ts";
import {
  nintendoId,
  truthFromEvalTruth,
  truthFromSplatnet,
  truthFromStatInk,
} from "./normalize.ts";

Deno.test("SplatNet detail reduces to a normalized truth battle", () => {
  const detail = splatnetDetail as unknown as VsHistoryDetail;
  const truth = truthFromSplatnet(detail, new Date("2026-12-01T00:00:00Z"));

  assertEquals(truth.source, "splatnet3");
  assertEquals(truth.played_at, "2026-11-28T23:04:37Z");
  assertEquals(truth.mode, "REGULAR");
  assertEquals(truth.rule, "AREA");
  assertEquals(truth.stage_id, "21");
  assertEquals(truth.outcome, "LOSE");
  assertEquals(truth.knockout, false);
  assertEquals(truth.duration_s, 296);
  assertEquals(truth.weapon_id, "47");
  assertEquals(truth.self?.kills, 6);
  assertEquals(truth.self?.deaths, 8);
  assertEquals(truth.self?.assists, 1);
  assertEquals(truth.self?.ka, 7);
  assertEquals(truth.self?.specials, 5);
  assertEquals(truth.self?.paint, 1400);
  assertEquals(truth.scores.self, 40);
  assertEquals(truth.scores.enemy, 41);
  assertEquals(truth.scores.turf_self, 42.5);

  assertEquals(truth.teams.length, 8);
  const enemyRows = truth.teams.filter((player) => player.team === "enemy");
  assertEquals(enemyRows.length, 4);
  assertEquals(enemyRows[0].name, "くん");
  assertEquals(enemyRows[0].weapon_id, "40");
  assert(
    truth.teams[0].abilities.includes("Ink Resistance Up"),
    truth.teams[0].abilities.join(","),
  );
});

Deno.test("Nintendo's base64 ids are decoded, plain ids are kept", () => {
  assertEquals(nintendoId("VnNTdGFnZS0yMQ=="), "21");
  assertEquals(nintendoId("V2VhcG9uLTQ3"), "47");
  assertEquals(nintendoId("21"), "21");
  assertEquals(nintendoId("self"), "self");
  assertEquals(nintendoId(null), null);
});

Deno.test("a null knockout is reported as unknown, not as false", () => {
  const detail = splatnetDetail as unknown as VsHistoryDetail;
  const truth = truthFromSplatnet({ ...detail, knockout: null });
  assertEquals(truth.knockout, null);
});

Deno.test("stat.ink rows map to the same shape with ids, not names", () => {
  const truth = truthFromStatInk(
    statinkBattle,
    new Date("2026-12-01T00:00:00Z"),
  );
  assertEquals(truth.battle_id, "statink:424242");
  assertEquals(truth.source, "stat.ink");
  assertEquals(truth.mode, "REGULAR");
  assertEquals(truth.rule, "AREA");
  assertEquals(truth.stage, "Robo ROM-en");
  assertEquals(truth.weapon_id, "47");
  assertEquals(truth.outcome, "LOSE");
  assertEquals(truth.knockout, false);
  assertEquals(truth.duration_s, 296);
  assertEquals(truth.self?.ka, 7);
  assertEquals(truth.self?.deaths, 8);
  assertEquals(truth.self?.paint, 1400);
  assertEquals(truth.scores.turf_self, 42.5);
  assertEquals(truth.teams.length, 3);
});

Deno.test("a stat.ink row without a start time is rejected", () => {
  let threw = false;
  try {
    truthFromStatInk({ id: 1, kill: 1 });
  } catch {
    threw = true;
  }
  assert(threw);
});

Deno.test("a stat.ink row without players falls back to its own totals", () => {
  const truth = truthFromStatInk({
    id: 7,
    start_at: { time: 1796003077 },
    kill: 6,
    death: 8,
    kill_or_assist: 9,
    special: 5,
    my_point: 1400,
  });
  assertEquals(truth.self?.kills, 6);
  assertEquals(truth.self?.deaths, 8);
  assertEquals(truth.self?.assists, 3);
  assertEquals(truth.self?.ka, 9);
  assertEquals(truth.self?.specials, 5);
  assertEquals(truth.self?.paint, 1400);
});

Deno.test("eval truth derives assists from the combined counter", () => {
  const truth = truthFromEvalTruth(
    evalTruth,
    new Date("2026-12-01T00:00:00Z"),
  );
  assertEquals(truth.battle_id, "2026-11-29_07-04-37");
  assertEquals(truth.source, "eval-truth");
  assertEquals(truth.outcome, "LOSE");
  assertEquals(truth.self?.kills, 12);
  assertEquals(truth.self?.deaths, 7);
  assertEquals(truth.self?.assists, 4);
  assertEquals(truth.self?.ka, 16);
  assertEquals(truth.self?.specials, 4);
  assertEquals(truth.self?.paint, 1360);
  assertEquals(truth.death_times?.length, 7);
  assertEquals(truth.death_times?.[0], 130);
});

Deno.test("eval truth without kill rows leaves assists unknown", () => {
  const truth = truthFromEvalTruth({
    match_id: "m",
    result: { outcome: "WIN", splats_and_assists: 9, deaths: 2 },
    events: [],
  });
  assertEquals(truth.self?.kills, null);
  assertEquals(truth.self?.assists, null);
  assertEquals(truth.self?.ka, 9);
});
