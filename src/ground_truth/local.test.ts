import { assertEquals } from "../../dev_deps.ts";
import { labelsSample, liveEvents } from "./fixtures.ts";
import {
  observationFromLiveEvents,
  observationFromScannerLabels,
  startedAtFromMatchId,
} from "./local.ts";

Deno.test("a recording name is local wall clock; the offset makes it UTC", () => {
  assertEquals(
    startedAtFromMatchId("2026-11-29_07-04-37", -480),
    "2026-11-28T23:04:37.000Z",
  );
  assertEquals(
    startedAtFromMatchId("2026-11-29_07-04-37", 0),
    "2026-11-29T07:04:37.000Z",
  );
  assertEquals(startedAtFromMatchId("no timestamp here", 0), null);
});

Deno.test("live events keep only the last session", () => {
  const local = observationFromLiveEvents("match", liveEvents);
  assertEquals(local.source, "live_next");
  assertEquals(local.events.kills.length, 1);
  assertEquals(local.events.deaths, [470, 500]);
  assertEquals(local.self?.kills, 1);
  assertEquals(local.self?.assists, 1);
  assertEquals(local.duration_s, 140);
  // Attributes the pipeline never emits stay null, not 0.
  assertEquals(local.self?.specials, null);
  assertEquals(local.self?.paint, null);
  assertEquals(local.outcome, "UNKNOWN");
});

Deno.test("scanner labels resolve self by name and keep the results table", () => {
  const local = observationFromScannerLabels(
    "2026-12-04_14-25-56",
    labelsSample,
    "2026-12-04T06:25:56.000Z",
  );
  assertEquals(local.source, "scanner-labels");
  assertEquals(local.self?.ka, 4);
  assertEquals(local.self?.deaths, 5);
  assertEquals(local.self?.specials, 3);
  assertEquals(local.self?.paint, 861);
  // The results screen combines kills and assists, so neither is invented.
  assertEquals(local.self?.kills, null);
  assertEquals(local.self?.assists, null);
  assertEquals(local.outcome, "LOSE");
  assertEquals(local.stage, "Undertow Spillway");
  assertEquals(local.stage_id, "3");
  assertEquals(local.weapon_id, "47");
  assertEquals(local.started_at, "2026-12-04T06:25:56.000Z");
  assertEquals(local.teams.length, 4);
  assertEquals(local.teams.filter((team) => team.is_self).length, 1);
});

Deno.test("a death while the gauge is charged is a special death", () => {
  const local = observationFromScannerLabels(
    "2026-12-04_14-25-56",
    labelsSample,
  );
  assertEquals(local.events.deaths, [115, 235]);
  assertEquals(local.events.specials, [181]);
  assertEquals(local.events.special_deaths, [115]);
});

Deno.test("no self anchor means no attacker identity and no claimed totals", () => {
  const rows = [
    {
      event_type: "match_start",
      payload: { starts_at: 10, ends_at: 300, stage_name: "X" },
    },
    {
      event_type: "result",
      payload: { winner: 0, teams: [{ players: [] }, { players: [] }] },
    },
  ];
  const local = observationFromScannerLabels(
    "m",
    rows.map((row) => JSON.stringify(row)).join("\n"),
  );
  assertEquals(local.self, null);
  assertEquals(local.outcome, "UNKNOWN");
});
