import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "../../../dev_deps.ts";
import {
  comparePair,
  type LabelPlayer,
  type LabelSummary,
  pairPlayers,
  renderMarkdown,
  type Truth,
  type TruthPlayer,
} from "./compare.ts";

const me: LabelPlayer = {
  team: "self",
  side: "bottom",
  rank: 3,
  me: true,
  kills: 3,
  deaths: 4,
  specials: 3,
  paint: 861,
  weapon: "order_shooter_replica",
};
const mate: LabelPlayer = {
  team: "self",
  side: "bottom",
  rank: 1,
  me: false,
  kills: 9,
  deaths: 7,
  specials: 1,
  paint: 620,
  weapon: "splatroller",
};
const rival: LabelPlayer = {
  team: "enemy",
  side: "top",
  rank: 1,
  me: false,
  kills: 12,
  deaths: 3,
  specials: 3,
  paint: 944,
  weapon: "sshooter",
};

const labels: LabelSummary = {
  match_id: "2026-12-04_14-25-56",
  video: "E:\\recording\\2026-12-04 14-25-56.mkv",
  outcome: "Lose",
  rule: null,
  stage_key: "amabi",
  scoreboard_s: 297.8,
  hud: { kills: 2, deaths: 0, specials: 2 },
  self: me,
  players: [rival, mate, me],
};

const truthTeam = (
  p: Partial<TruthPlayer> & Pick<TruthPlayer, "name" | "paint" | "weapon">,
): TruthPlayer => ({
  team: "self",
  is_self: false,
  kill: 0,
  death: 0,
  assist: 0,
  special: 0,
  ...p,
});

const truth: Truth = {
  played_at: "2026-12-04T06:26:44Z",
  rule: "CLAM",
  stage: "Undertow Spillway",
  outcome: "LOSE",
  self: { kills: 3, deaths: 5, assists: 1, specials: 3, paint: 861 },
  teams: [
    truthTeam({
      name: "A",
      paint: 944,
      weapon: "sshooter",
      kill: 12,
      death: 3,
      assist: 4,
      special: 3,
    }),
    truthTeam({
      name: "B",
      paint: 620,
      weapon: "splatroller",
      kill: 9,
      death: 7,
      assist: 0,
      special: 1,
    }),
    truthTeam({
      name: "Space",
      paint: 861,
      weapon: "order_shooter_replica",
      kill: 3,
      death: 5,
      assist: 1,
      special: 3,
      is_self: true,
    }),
  ],
};

Deno.test("pairPlayers matches on turf inked", () => {
  const pairs = pairPlayers(labels.players, truth.teams);
  assertEquals(pairs.length, 3);
  assertEquals(pairs[0][1].name, "A");
  assertEquals(pairs[2][1].name, "Space");
});

Deno.test("pairPlayers falls back to weapon and splats", () => {
  const a = truthTeam({ name: "A", paint: 100, weapon: "sshooter", kill: 12 });
  const b = truthTeam({ name: "B", paint: 100, weapon: "blaster", kill: 3 });
  const local: LabelPlayer = {
    team: "enemy",
    side: "top",
    rank: 1,
    me: false,
    kills: 3,
    deaths: 1,
    specials: 1,
    paint: 999,
    weapon: "blaster",
  };
  const pairs = pairPlayers([local], [a, b]);
  assertEquals(pairs.length, 1);
  assertEquals(pairs[0][1].name, "B");
});

Deno.test("comparePair scores each numeric cell exactly", () => {
  const pair = comparePair(
    labels.match_id,
    truth.played_at,
    labels,
    truth,
  );
  assertEquals(pair.matched, 3);
  const cells = pair.rows.flatMap((r) => Object.entries(r.values));
  assertEquals(cells.length, 12);
  const bad = cells.filter(([, v]) => !v.ok);
  // only the injected death (4 vs 5) is wrong
  assertEquals(bad.length, 1);
  assertEquals(bad[0][0], "deaths");
  assertEquals(bad[0][1].local, 4);
  assertEquals(bad[0][1].truth, 5);
});

Deno.test("renderMarkdown shows the wrong cell and the mismatch", () => {
  const pair = comparePair(labels.match_id, truth.played_at, labels, truth);
  const md = renderMarkdown([pair], "2026-12-09T00:00:00.000Z");
  assertStringIncludes(md, "**4 / 5**");
  assertStringIncludes(md, "amabi / Undertow Spillway");
  assertStringIncludes(md, "— / CLAM");
  assert(md.includes("| kills | 3 | 3 | 100.0% |"));
});
