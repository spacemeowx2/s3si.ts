import { assert, assertEquals } from "../../../dev_deps.ts";
import type { RawEvent, RawMatch, RawPlayer } from "./schema.ts";
import {
  convert,
  hasScoreboard,
  resolveIdentity,
  statusCounts,
} from "./convert.ts";
import { matchTimes } from "./compare.ts";

function player(
  name: string | null,
  weaponId: number,
  stats: Partial<RawPlayer> = {},
): RawPlayer {
  return { name, weaponId, paint: null, ka: null, d: null, s: null, ...stats };
}

/**
 * Synthetic export shaped like a scanner VoD export.
 *
 * `selfTeam` selects which roster row is the POV team, mirroring real exports
 * where the results table orders the winning team first and the POV team may
 * therefore sit at index 1.
 */
function fixture(
  options: { scoreboard?: boolean; selfTeam?: number } = {},
): { match: RawMatch; events: RawEvent[] } {
  const scoreboard = options.scoreboard ?? true;
  const selfTeam = options.selfTeam ?? 0;
  const stats = scoreboard ? { ka: 6, d: 3, s: 2, paint: 900 } : {};
  const teammates: RawPlayer[] = [
    player("A", 47, stats),
    player("B", 205),
    player("C", 5001),
    player("Space", 1020, stats),
  ];
  const enemies: RawPlayer[] = [
    player(null, 1010, scoreboard ? { ka: 5, d: 4, s: 1, paint: 800 } : {}),
    player(null, 70),
    player(null, 60),
    player(null, 2010),
  ];
  const teams = selfTeam === 0
    ? [{ players: teammates }, { players: enemies }]
    : [{ players: enemies }, { players: teammates }];
  const match: RawMatch = {
    startsAt: 10,
    endsAt: 310,
    playedAt: null,
    lobby: null,
    mode: "SZ",
    stage: 21,
    matchScores: null,
    replayCode: null,
    cast: false,
    objective: {
      mode: "SZ",
      samples: [
        {
          t: 10,
          time: 300,
          score: [100, 100],
          penalty: [null, null],
          control: null,
        },
        {
          t: 120,
          time: 190,
          score: [80, 100],
          penalty: [10, null],
          control: 0,
        },
      ],
    },
    playerStatus: {
      samples: [
        {
          t: 10,
          time: 300,
          special: [[false, false, false, false], [false, false, false, false]],
          dead: [[false, false, false, false], [false, false, false, false]],
        },
        {
          t: 11,
          time: 299,
          special: [[false, true, false, false], [false, false, false, false]],
          dead: [[false, false, false, false], [false, false, false, false]],
        },
        {
          t: 20,
          time: 290,
          special: [[false, false, false, false], [false, false, false, false]],
          dead: [[false, false, false, true], [false, false, false, false]],
        },
        {
          t: 25,
          time: 285,
          special: [[false, false, false, false], [false, false, false, false]],
          dead: [[false, false, false, false], [false, false, false, false]],
        },
      ],
    },
    kills: null,
    teams,
    winner: null,
    pov: null,
    clips: [],
  };
  const weapons = (ids: number[][]): RawEvent => ({
    type: "StripWeapons",
    t: 10,
    data: {
      time: 300,
      slots: ids.map((team) =>
        team.map((weaponId) => [{ weaponId, score: 0.9 }])
      ),
    },
  });
  const minimap: RawEvent = {
    type: "Minimap",
    t: 12,
    data: {
      stage: 21,
      teammates: [
        {
          name: "A",
          weaponId: 47,
          abilities: ["CB", null, null],
          dead: false,
          specialReady: false,
        },
        {
          name: "B",
          weaponId: 205,
          abilities: ["CB", "SSU", "SJ"],
          dead: false,
          specialReady: false,
        },
        {
          name: "C",
          weaponId: 5001,
          abilities: ["ISS", "NS", "SJ"],
          dead: false,
          specialReady: false,
        },
        {
          name: "Space",
          weaponId: 1020,
          self: true,
          abilities: ["ISS", "NS", "SJ"],
          dead: false,
          specialReady: false,
        },
      ],
    },
  };
  const events: RawEvent[] = [
    weapons([[47, 205, 5001, 1020], [1010, 70, 60, 2010]]),
    weapons([[47, 205, 5001, 1020], [1010, 70, 60, 2010]]),
    minimap,
  ];
  return { match, events };
}

Deno.test("hasScoreboard keys off the results table columns", () => {
  const withTable = fixture({ scoreboard: true }).match;
  const withoutTable = fixture({ scoreboard: false }).match;
  assertEquals(hasScoreboard(withTable), true);
  assertEquals(hasScoreboard(withoutTable), false);
});

Deno.test("resolveIdentity maps the POV name to its roster row", () => {
  const first = fixture({ selfTeam: 0 });
  assertEquals(resolveIdentity(first.match, first.events), {
    self_team: 0,
    self_slot: 3,
    self_name: "Space",
    self_weapon_id: 1020,
    source: "scoreboard-name",
    reliable: true,
  });

  // Results tables order the winner first, so the POV team is often row 1.
  const second = fixture({ selfTeam: 1 });
  const identity = resolveIdentity(second.match, second.events);
  assertEquals(identity.self_team, 1);
  assertEquals(identity.self_slot, 3);
  assertEquals(identity.reliable, true);
});

Deno.test("resolveIdentity prefers the export's own pov pointer", () => {
  const { match, events } = fixture({ selfTeam: 1 });
  const withPov = structuredClone(match);
  withPov.teams[1].players[1].name = "Space";
  withPov.teams[1].players[3].name = "Someone else";
  withPov.pov = { team: 1, index: 3 };
  const identity = resolveIdentity(withPov, events);
  assertEquals(identity.source, "pov");
  assertEquals(identity.self_team, 1);
  assertEquals(identity.self_slot, 3);
  assertEquals(identity.reliable, true);
  assertEquals(identity.self_name, "Someone else");
});

Deno.test("resolveIdentity refuses to name a slot without a results table", () => {
  const { match, events } = fixture({ scoreboard: false });
  const identity = resolveIdentity(match, events);
  assertEquals(identity.reliable, false);
  assertEquals(identity.self_team, null);
  assertEquals(identity.self_slot, null);
  assert(identity.self_name === "Space");
});

Deno.test("convert emits special/death edges with the self flag", () => {
  const { match, events } = fixture();
  const { labels, summary } = convert(
    "m1",
    { match, events },
    "zh-Hans",
    "Robo ROM-en",
    "build",
    "rec.mp4",
  );
  const kinds = labels.map((l) => l.event_type);
  for (
    const kind of [
      "match_start",
      "roster",
      "objective",
      "player_status",
      "special_ready",
      "special_used",
      "player_dead",
      "player_alive",
      "weapon_seen",
      "match_end",
    ]
  ) {
    assert(kinds.includes(kind as never), `missing ${kind}`);
  }
  assertEquals(summary.self_team, 0);
  assertEquals(summary.self_slot, 3);
  assertEquals(summary.self_name, "Space");
  assertEquals(summary.self_source, "scoreboard-name");
  assertEquals(summary.self_reliable, true);
  assertEquals(summary.counts.special_ready, 1);
  assertEquals(summary.counts.special_used, 1);
  assertEquals(summary.counts.player_dead, 1);
  assertEquals(summary.counts.player_alive, 1);

  const used = labels.find((l) => l.event_type === "special_used");
  assertEquals(used?.video_t, 20);
  assertEquals(used?.payload.held_s, 9);
  assertEquals(used?.payload.self, false);

  const dead = labels.find((l) => l.event_type === "player_dead");
  assertEquals(dead?.payload.self, true);
  assertEquals(dead?.payload.slot, 3);

  const roster = labels.find((l) => l.event_type === "roster");
  assertEquals(roster?.payload.self_reliable, true);
  assertEquals(labels[0].source, "sendou-scanner");
  assertEquals(labels[0].ui_lang, "zh-Hans");
});

Deno.test("self flags stay false when the roster order is unreliable", () => {
  const { match, events } = fixture({ scoreboard: false });
  const { labels, summary } = convert(
    "m1",
    { match, events },
    "zh-Hans",
    null,
    null,
    null,
  );
  assertEquals(summary.self_slot, null);
  const selfEdges = labels.filter((l) =>
    (l.event_type === "player_dead" || l.event_type === "player_alive" ||
      l.event_type === "special_ready" || l.event_type === "special_used") &&
    l.payload.self === true
  );
  assertEquals(selfEdges.length, 0);
});

Deno.test("result and replay code are only emitted when present", () => {
  const { match, events } = fixture({ scoreboard: false });
  const before = convert("m1", { match, events }, "zh-Hans", null, null, null);
  assertEquals(before.summary.has_scoreboard, false);
  assertEquals(before.labels.some((l) => l.event_type === "result"), false);

  const withResult = structuredClone(match);
  withResult.replayCode = "ABCD-1234";
  withResult.teams[0].players[3].ka = 12;
  withResult.teams[0].players[3].d = 8;
  withResult.teams[0].players[3].s = 4;
  withResult.teams[0].players[3].paint = 1238;
  const after = convert(
    "m1",
    { match: withResult, events },
    "zh-Hans",
    null,
    null,
    null,
  );
  assertEquals(after.summary.has_scoreboard, true);
  assertEquals(after.summary.result.replay_code, "ABCD-1234");
  assert(after.labels.some((l) => l.event_type === "replay_code"));
});

Deno.test("statusCounts reproduces the matrix edges used for the labels", () => {
  const { match } = fixture();
  const counts = statusCounts(match);
  assertEquals(counts.deaths, [[0, 0, 0, 1], [0, 0, 0, 0]]);
  assertEquals(counts.specials, [[0, 1, 0, 0], [0, 0, 0, 0]]);
});

Deno.test("matchTimes is one-to-one and tolerance-bounded", () => {
  const m = matchTimes([10, 10.4, 30], [10.2, 40], 1);
  assertEquals(m.tp, 1);
  assertEquals(m.fp, 2);
  assertEquals(m.fn, 1);
  assertEquals(m.precision, 1 / 3);
  assertEquals(m.recall, 1 / 2);
  assertEquals(m.max_abs_delta_s, 0.2);
});
