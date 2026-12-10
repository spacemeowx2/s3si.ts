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
  fusion.step(feedFrame(0.9, rows));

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
  fusion.step(feedFrame(0.9, rows));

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
  fusion.step(feedFrame(0.8, [killRow(variants[0], 10)]));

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

/** One feed-card reading: amount of name is optional (seen in real runs). */
function killCard(
  victim: string | null,
  y: number,
  hash?: number,
): FeedObservation {
  return {
    marker: "kill",
    victim,
    key: victim,
    confidence: 0.9,
    y,
    hash,
  };
}

Deno.test("a nameless kill card still counts once", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 3; i++) fusion.step(liveFrame(i * 0.1));

  // `击倒了！` — PP-OCRv5 dropped the single-glyph name on almost every frame.
  const row = killCard(null, 208, 0x1234);
  for (let i = 0; i < 14; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [row]));
  }
  assertEquals(fusion.kills.length, 1);
  assertEquals(fusion.kills[0].victim, null);
});

Deno.test("a nameless card adopts a name that arrives later", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 3; i++) fusion.step(liveFrame(i * 0.1));

  fusion.step(feedFrame(0.3, [killCard(null, 208, 42)]));
  fusion.step(feedFrame(0.6, [killCard(null, 208, 42)]));
  fusion.step(feedFrame(0.9, [killCard("A", 208, 42)]));
  assertEquals(fusion.kills.length, 1);
  assertEquals(fusion.kills[0].victim, "A");
});

Deno.test("two stacked cards one pitch apart stay two kills", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 3; i++) fusion.step(liveFrame(i * 0.1));

  const rows = [killCard("上", 143, 1), killCard("下", 208, 2)];
  fusion.step(feedFrame(0.3, rows));
  fusion.step(feedFrame(0.9, rows));
  assertEquals(fusion.kills.length, 2);
  assertEquals(fusion.kills.map((kill) => kill.victim).sort(), ["上", "下"]);
});

Deno.test("a card shifting up one pitch keeps its identity", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 3; i++) fusion.step(liveFrame(i * 0.1));

  // The old card sits at the lower slot...
  fusion.step(feedFrame(0.3, [killCard("A", 208, 100)]));
  // ...then a new card arrives below: A moves up 65 px, B takes the slot.
  const shifted = [killCard("A", 143, 100), killCard("B", 208, 200)];
  fusion.step(feedFrame(0.6, shifted));
  fusion.step(feedFrame(0.9, shifted));
  fusion.step(feedFrame(1.2, shifted));
  assertEquals(fusion.kills.length, 2);
  assertEquals(
    fusion.kills.map((kill) => kill.victim).sort(),
    ["A", "B"],
  );
});

Deno.test("a one-frame garbled name does not mint a kill", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 3; i++) fusion.step(liveFrame(i * 0.1));

  for (let i = 0; i < 12; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("A", 225, 11)]));
  }
  assertEquals(fusion.kills.length, 1);

  // One frame misreads the victim as a different glyph, then the card returns
  // to its real name for the rest of its life.
  fusion.step(feedFrame(1.6, [killCard("日", 225, 22)]));
  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(1.7 + i * 0.1, [killCard("A", 225, 11)]));
  }
  assertEquals(fusion.kills.length, 1);
});

Deno.test("a new card after a fade at the same slot is a second kill", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 3; i++) fusion.step(liveFrame(i * 0.1));

  // First card (long Latin name) lives its full ~4.5 s toast and is emitted.
  for (let i = 0; i < 45; i++) {
    fusion.step(
      feedFrame(0.3 + i * 0.1, [killCard("NoworNeverSeven", 225, 11)]),
    );
  }
  assertEquals(fusion.kills.length, 1);

  // It fades and a different victim appears at the exact same slot.  The
  // pipeline cache kept the old row alive for a beat, so slot continuity
  // alone must not merge the two cards (B 20:49.5).
  for (let i = 0; i < 12; i++) {
    fusion.step(feedFrame(4.9 + i * 0.1, [killCard("帽子", 225, 22)]));
  }
  assertEquals(fusion.kills.length, 2);
  assertEquals(
    fusion.kills.map((kill) => kill.victim),
    ["NoworNeverSeven", "帽子"],
  );
});

Deno.test("a visible emitted card never re-emits on y/hash jitter", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 3; i++) fusion.step(liveFrame(i * 0.1));

  // One card stays on screen; its y wobbles 225 <-> 219 and the visual hash
  // changes between OCR ticks (12-01 08-14-23: 336.1 s / 337.8 s).
  for (let i = 0; i < 40; i++) {
    const t = 0.3 + i * 0.1;
    const y = i % 7 === 0 ? 219 : 225;
    const hash = i < 20 ? 111 : 222;
    fusion.step(feedFrame(t, [killCard("ウイング", y, hash)]));
  }
  assertEquals(fusion.kills.length, 1);
});

Deno.test("a card re-read after a session reset does not emit twice", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 3; i++) fusion.step(liveFrame(i * 0.1));

  for (let i = 0; i < 12; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("ウイング", 225, 111)]));
  }
  assertEquals(fusion.kills.length, 1);

  // A menu blip clears the open rows while the same card is still visible
  // (134.7 s / 137.0 s, same hash).  The repeat-emit window keeps it at one.
  fusion.forceSessionEnd(1.6);
  for (let i = 0; i < 12; i++) {
    fusion.step(feedFrame(1.7 + i * 0.1, [killCard("ウイング", 225, 111)]));
  }
  assertEquals(fusion.kills.length, 1);
});

Deno.test("the visual hash keeps one card across a position change", () => {
  const fusion = new OnlineFusion(params);
  for (let i = 0; i < 3; i++) fusion.step(liveFrame(i * 0.1));

  fusion.step(feedFrame(0.3, [killCard("A", 208, 777)]));
  fusion.step(feedFrame(0.9, [killCard("A", 143, 777)]));
  assertEquals(fusion.kills.length, 1);
});

Deno.test("map-open frames do not change K/D or session boundaries", () => {
  const build = (withMap: boolean) => {
    const fusion = new OnlineFusion(params);
    for (let i = 0; i < 60; i++) {
      const t = i * 0.1;
      const base = liveFrame(t);
      const mapOpen = withMap && i >= 20 && i < 30;
      const frame = mapOpen
        ? { ...base, map: true, hud: false, timer: null }
        : base;
      const rows = i >= 18 && i < 40 ? [killCard("评审", 208, 5)] : [];
      fusion.step({
        ...frame,
        feed: rows.length ? rows[rows.length - 1] : null,
        feedRows: rows,
      });
    }
    return fusion;
  };
  const plain = build(false);
  const mapped = build(true);
  assertEquals(mapped.sessions.length, plain.sessions.length);
  assertEquals(
    mapped.sessions.map((s) => s.id),
    plain.sessions.map((s) => s.id),
  );
  assertEquals(mapped.kills.length, plain.kills.length);
  assertEquals(
    mapped.kills.map((kill) => kill.victim),
    plain.kills.map((kill) => kill.victim),
  );
  assertEquals(mapped.deaths.length, plain.deaths.length);
});

Deno.test("a death screen re-entered inside 3.5 s is the same death", () => {
  // Duplicate `death_start` timestamps seen on 2026-12-09 ja and zh runs:
  // 107.9/111.3, 157/159.5, 202/204.8.
  assertEquals(isDuplicateDeathStart(107.9, 111.3), true);
  assertEquals(isDuplicateDeathStart(157.0, 159.5), true);
  assertEquals(isDuplicateDeathStart(202.0, 204.8), true);
  // `13-19-25` re-entered the same death at 107.9 and 111.4 (exactly 3.5 s);
  // the inclusive 4.0 s window keeps that duplicate suppressed.
  assertEquals(isDuplicateDeathStart(107.9, 111.4), true);
  assertEquals(isDuplicateDeathStart(107.9, 111.9), true);
  // A normal ~5 s respawn is a new death.
  assertEquals(isDuplicateDeathStart(107.9, 112.0), false);
  assertEquals(isDuplicateDeathStart(107.9, 115.0), false);
  // The first death has no previous start.
  assertEquals(isDuplicateDeathStart(-Infinity, 10), false);
});
