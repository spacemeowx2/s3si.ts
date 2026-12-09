import { assertEquals } from "../../dev_deps.ts";
import {
  type FeedObservation,
  HMMParams,
  isDuplicateDeathStart,
  type Observation,
  OnlineFusion,
} from "./temporal.ts";

const HMM_PATH = new URL("../temporal/models/hmm.json", import.meta.url)
  .pathname
  .replace(/^\/([A-Za-z]:)/, "$1");
const params = await HMMParams.load(HMM_PATH);

/** A normal battle HUD frame: high timer, HUD visible, no centre banner. */
function liveFrame(t: number): Observation {
  return {
    t,
    map: false,
    hud: true,
    menu: false,
    finish_banner: false,
    result_screen: false,
    timer: { visible: true, seconds: 120 },
    death_banner: false,
    respawn: null,
    feed: null,
    feedRows: [],
    overlay: null,
  };
}

/** A lobby/menu frame: no HUD, no timer. */
function menuFrame(t: number): Observation {
  return {
    t,
    map: false,
    hud: false,
    menu: true,
    finish_banner: false,
    result_screen: false,
    timer: null,
    death_banner: null,
    respawn: null,
    feed: null,
    feedRows: [],
    overlay: null,
  };
}

Deno.test("OnlineFusion bounds frames but keeps the latest state", () => {
  const fusion = new OnlineFusion(params, { maxFrames: 8 });
  let last = fusion.step(liveFrame(0)).frame;
  for (let i = 1; i < 40; i++) last = fusion.step(liveFrame(i * 0.1)).frame;

  assertEquals(fusion.frames.length, 8);
  assertEquals(fusion.lastFrame !== null, true);
  assertEquals(fusion.lastFrame!.t, last.t);
  assertEquals(fusion.lastFrame!.state, last.state);
  assertEquals(fusion.lastFrame!.dead_posterior, last.dead_posterior);
  assertEquals(fusion.frames[fusion.frames.length - 1].t, last.t);
});

Deno.test("OnlineFusion default keeps a 64-frame tail", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 120; i++) fusion.step(liveFrame(i * 0.1));
  assertEquals(fusion.frames.length, 64);
});

Deno.test("forceSessionEnd resets the HMM to idle and clears feed rows", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 5; i++) fusion.step(liveFrame(i * 0.1));
  assertEquals(fusion.sessionOpen, true);
  assertEquals(fusion.sessions.length, 1);

  const row = {
    marker: "kill",
    victim: "すみだか",
    key: "すみだか",
    confidence: 0.9,
  };
  fusion.step({ ...liveFrame(0.5), feed: row, feedRows: [row] });
  assertEquals(fusion.kills.length, 0);

  const forced = fusion.forceSessionEnd(0.6);
  assertEquals(fusion.sessionOpen, false);
  assertEquals(forced.some((event) => event.type === "session_end"), true);

  // The forced frame is an idle observation.  A lobby frame right after it
  // must decode idle, not keep the pre-force live/map posterior.
  const after = fusion.step(menuFrame(0.7));
  assertEquals(after.frame.state, "idle");
  assertEquals(after.frame.posterior > 0.9, true);
  assertEquals(after.frame.dead_posterior < 0.01, true);

  // The open row belonged to the ended battle.  Seeing it once again must not
  // merge with the old card (which would satisfy the two-hit kill rule).
  fusion.step({ ...liveFrame(0.8), feed: row, feedRows: [row] });
  assertEquals(fusion.kills.length, 0);

  // A clean new session still opens from HUD evidence.
  for (let i = 0; i < 3; i++) fusion.step(liveFrame(0.9 + i * 0.1));
  assertEquals(fusion.sessionOpen, true);
  assertEquals(fusion.sessions.length, 2);
});

Deno.test("maxHistory trims old sessions while keeping unique monotonic ids", () => {
  const fusion = new OnlineFusion(params, { maxHistory: 2 });
  let t = 0;
  for (let s = 0; s < 4; s++) {
    for (let i = 0; i < 4; i++) fusion.step(liveFrame(t += 0.1));
    assertEquals(fusion.sessionOpen, true);
    fusion.forceSessionEnd(t += 0.1);
  }
  assertEquals(fusion.sessions.length, 2);
  assertEquals(fusion.sessions.map((s) => s.id), [2, 3]);
});

function killRow(victim: string, y?: number): FeedObservation {
  return { marker: "kill", victim, key: victim, confidence: 0.9, y };
}

function feedFrame(
  t: number,
  rows: FeedObservation[],
): Observation {
  return {
    ...liveFrame(t),
    feed: rows.length ? rows[rows.length - 1] : null,
    feedRows: rows,
  };
}

Deno.test("same-frame double kill with overlapping names stays two kills", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 3; i++) fusion.step(liveFrame(i * 0.1));

  // "kenji" is close enough to "ken" to have collapsed into the first open
  // card under the old first-match loop.
  const rows = [killRow("ken", 10), killRow("kenji", 70)];
  fusion.step(feedFrame(0.3, rows));
  assertEquals(fusion.kills.length, 0);
  fusion.step(feedFrame(0.6, rows));

  assertEquals(fusion.kills.length, 2);
  assertEquals(
    fusion.kills.map((kill) => kill.victim).sort(),
    ["ken", "kenji"],
  );
});

Deno.test("same-frame double kill with one-glyph names stays two kills", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 3; i++) fusion.step(liveFrame(i * 0.1));

  // A 1-glyph name is a substring of almost anything, so includes() must not
  // merge "あ" into "あいう".
  const rows = [killRow("あ", 10), killRow("あいう", 70)];
  fusion.step(feedFrame(0.3, rows));
  assertEquals(fusion.kills.length, 0);
  fusion.step(feedFrame(0.6, rows));

  assertEquals(fusion.kills.length, 2);
  assertEquals(
    fusion.kills.map((kill) => kill.victim).sort(),
    ["あ", "あいう"],
  );
});

Deno.test("one persistent card with noisy OCR variants is one kill", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 3; i++) fusion.step(liveFrame(i * 0.1));

  const variants = [
    "はやゆう",
    "はやゆう!口動間",
    "はやゆう口動",
    "はやゆう",
  ];
  for (let i = 0; i < variants.length; i++) {
    fusion.step(feedFrame(0.2 + i * 0.1, [killRow(variants[i], 10)]));
  }

  assertEquals(fusion.kills.length, 1);
  assertEquals(fusion.kills[0].marker, "kill");
});

Deno.test("same-y card whose OCR expands from truncated to full stays one kill", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 3; i++) fusion.step(liveFrame(i * 0.1));

  // Real PP-OCRv5 drift on m0810: opening frames read "おTV" before settling
  // on "おれてキャリーてTV" at the exact same vertical slot (y=210).
  const ticks: Array<[number, string]> = [
    [1.0, "おTV"],
    [1.3, "おTV"],
    [1.6, "おれてキャリーてTV"],
    [1.9, "おれてキャリーてTV"],
  ];
  for (const [t, text] of ticks) {
    fusion.step(feedFrame(t, [killRow(text, 210)]));
  }
  assertEquals(fusion.kills.length, 1);
  assertEquals(fusion.kills[0].t, 1.0);
});

Deno.test("a death screen re-entered inside 3.5 s is the same death", () => {
  // Duplicate `death_start` timestamps seen on 2026-12-09 ja and zh runs:
  // 107.9/111.3, 157/159.5, 202/204.8.
  assertEquals(isDuplicateDeathStart(107.9, 111.3), true);
  assertEquals(isDuplicateDeathStart(157.0, 159.5), true);
  assertEquals(isDuplicateDeathStart(202.0, 204.8), true);
  // A normal ~5 s respawn is a new death.
  assertEquals(isDuplicateDeathStart(107.9, 115.0), false);
  // The first death has no previous start.
  assertEquals(isDuplicateDeathStart(-Infinity, 10), false);
});
