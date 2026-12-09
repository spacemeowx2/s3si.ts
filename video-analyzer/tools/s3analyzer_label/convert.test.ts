import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "../../../dev_deps.ts";
import {
  battleFiles,
  type CaptureFile,
  matchIdFor,
  normalizeBattle,
} from "./convert.ts";

const HERE = new URL(".", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1",
);

const battleFile: CaptureFile = {
  source: "E:\\recording\\2026-12-04 14-25-56.mkv",
  battles: [
    {
      index: 1,
      t_start: 71.733,
      t_end: 269.133,
      t_result: 278.733,
      t_scoreboard: 297.833,
      stage: "amabi",
      result: "Lose",
      knockout: null,
      my_kills: 2,
      my_deaths: 0,
      specials_used: 2,
      slot_deaths_l: [5, 5, 8, 6],
      slot_deaths_r: [3, 4, 5, 6],
      scoreboard: {
        t: 297.833,
        top: [
          {
            name: "RivalA",
            rank_in_team: 1,
            weapon: "sshooter",
            kill_or_assist: 12,
            death: 3,
            special: 3,
            inked: 944,
            me: false,
          },
          {
            name: "RivalB",
            rank_in_team: 2,
            weapon: "nautilus79",
            kill_or_assist: 11,
            death: 6,
            special: 1,
            inked: 694,
            me: false,
          },
        ],
        bottom: [
          {
            name: "Mate",
            rank_in_team: 1,
            weapon: "splatroller",
            kill_or_assist: 9,
            death: 7,
            special: 1,
            inked: 620,
            me: false,
          },
          {
            name: "Tester",
            rank_in_team: 3,
            weapon: "order_shooter_replica",
            kill_or_assist: 3,
            death: 5,
            special: 3,
            inked: 861,
            me: true,
          },
        ],
      },
    },
  ],
};

Deno.test("matchIdFor turns the recording name into the repo id", () => {
  assertEquals(
    matchIdFor("2026-12-04 14-25-56.mkv"),
    "2026-12-04_14-25-56",
  );
  assertEquals(
    matchIdFor("E:\\recording\\2026-12-04 14-25-56.mkv"),
    "2026-12-04_14-25-56",
  );
});

Deno.test("normalizeBattle maps the POV side to self and keeps numbers", () => {
  const { labels, summary } = normalizeBattle(
    battleFile.battles![0],
    "2026-12-04_14-25-56",
    battleFile.source!,
  );

  assertEquals(summary.players.length, 4);
  assertEquals(summary.players.map((p) => p.team), [
    "enemy",
    "enemy",
    "self",
    "self",
  ]);
  assertEquals(summary.self?.weapon, "order_shooter_replica");
  assertEquals(summary.self?.kills, 3);
  assertEquals(summary.self?.deaths, 5);
  assertEquals(summary.self?.specials, 3);
  assertEquals(summary.self?.paint, 861);
  assertEquals(summary.outcome, "LOSE");
  assertEquals(summary.stage_key, "amabi");
  assertEquals(summary.hud, { kills: 2, deaths: 0, specials: 2 });

  assertEquals(labels.filter((l) => l.event_type === "result").length, 4);
  const hud = labels.find((l) => l.event_type === "hud_deaths");
  assertEquals(hud?.payload.self, [5, 5, 8, 6]);
  assertEquals(hud?.payload.enemy, [3, 4, 5, 6]);

  const text = JSON.stringify(labels);
  assert(!text.includes("Tester"), "player names must not be copied");
  assert(!text.includes("RivalA"), "player names must not be copied");
  assertStringIncludes(text, '"me":true');
});

Deno.test("battleFiles splits multi-battle recordings", () => {
  const two: CaptureFile = {
    battles: [battleFile.battles![0], battleFile.battles![0]],
  };
  const out = battleFiles(two, "2026-12-04 14-25-56.mkv");
  assertEquals(out.map((b) => b.matchId), [
    "2026-12-04_14-25-56#1",
    "2026-12-04_14-25-56#2",
  ]);
});

Deno.test("CLI writes jsonl, summary and a hashed manifest", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const input = `${dir}/in`;
    const out = `${dir}/out`;
    await Deno.mkdir(input, { recursive: true });
    await Deno.writeTextFile(
      `${input}/2026-12-04 14-25-56.json`,
      JSON.stringify(battleFile),
    );
    const run = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-read",
        "--allow-write",
        `${HERE}convert.ts`,
        "--dir",
        input,
        "--out",
        out,
      ],
    }).output();
    assertEquals(run.code, 0, new TextDecoder().decode(run.stderr));
    const second = {
      source: "E:\\recording\\2026-12-01 08-07-44.mkv",
      battles: battleFile.battles,
    };
    await Deno.writeTextFile(
      `${input}/2026-12-01 08-07-44.json`,
      JSON.stringify(second),
    );
    // repeated --battle values must all survive the flag parser
    const repeated = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-read",
        "--allow-write",
        `${HERE}convert.ts`,
        "--battle",
        `${input}/2026-12-04 14-25-56.json`,
        "--battle",
        `${input}/2026-12-01 08-07-44.json`,
        "--out",
        out,
      ],
    }).output();
    assertEquals(repeated.code, 0, new TextDecoder().decode(repeated.stderr));

    const jsonl = await Deno.readTextFile(
      `${out}/2026-12-04_14-25-56.jsonl`,
    );
    assertEquals(jsonl.trim().split("\n").length, 7);
    assert(!jsonl.includes("Tester"));

    const summary = JSON.parse(
      await Deno.readTextFile(`${out}/2026-12-04_14-25-56.summary.json`),
    );
    assertEquals(summary.self.paint, 861);

    const manifest = JSON.parse(
      await Deno.readTextFile(`${out}/manifest.json`),
    );
    assertEquals(manifest.matches.length, 2);
    assertEquals(manifest.matches[0].scoreboard, true);
    assertEquals(manifest.files["2026-12-04_14-25-56.jsonl"].sha256.length, 64);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("normalizeBattle records the UI language it was told", () => {
  const { labels, summary } = normalizeBattle(
    battleFile.battles![0],
    "2026-12-09_13-19-25",
    "E:\\recording\\2026-12-09 13-19-25.mkv",
    "ja",
  );
  assertEquals(labels.every((l) => l.ui_lang === "ja"), true);
  assertEquals(summary.ui_lang, "ja");
  // the default stays the Simplified-Chinese batch the tool was written for
  const zh = normalizeBattle(
    battleFile.battles![0],
    "2026-12-04_14-25-56",
    "E:\\recording\\2026-12-04 14-25-56.mkv",
  );
  assertEquals(zh.summary.ui_lang, "zh-Hans");
});

Deno.test("CLI honours --ui-lang and rejects an unknown one", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const input = `${dir}/in`;
    const out = `${dir}/out`;
    await Deno.mkdir(input, { recursive: true });
    await Deno.writeTextFile(
      `${input}/2026-12-09 13-19-25.json`,
      JSON.stringify({
        source: "E:\\recording\\2026-12-09 13-19-25.mkv",
        battles: battleFile.battles,
      }),
    );
    const ok = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-read",
        "--allow-write",
        `${HERE}convert.ts`,
        "--dir",
        input,
        "--out",
        out,
        "--ui-lang",
        "ja",
      ],
    }).output();
    assertEquals(ok.code, 0, new TextDecoder().decode(ok.stderr));
    const manifest = JSON.parse(
      await Deno.readTextFile(`${out}/manifest.json`),
    );
    assertEquals(manifest.ui_lang, "ja");
    const summary = JSON.parse(
      await Deno.readTextFile(`${out}/2026-12-09_13-19-25.summary.json`),
    );
    assertEquals(summary.ui_lang, "ja");

    const bad = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-read",
        "--allow-write",
        `${HERE}convert.ts`,
        "--dir",
        input,
        "--out",
        out,
        "--ui-lang",
        "fr",
      ],
    }).output();
    assert(bad.code !== 0);
    assertStringIncludes(
      new TextDecoder().decode(bad.stderr),
      "--ui-lang must be one of",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
