import { assertEquals } from "../../dev_deps.ts";
import type { CardFingerprint } from "./feed_cards.ts";
import {
  type EventInput,
  type FeedObservation,
  type Observation,
  OnlineFusion,
  type PhysicalCard,
  type StepEvent,
} from "./temporal.ts";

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
    feedObserved: true,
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

/** A personal death screen: no HUD, the centre banner is up. */
function deathFrame(t: number): Observation {
  return {
    ...liveFrame(t),
    hud: false,
    timer: null,
    death_banner: true,
  };
}

function mapFrame(t: number): Observation {
  return {
    ...liveFrame(t),
    hud: false,
    map: true,
    timer: null,
  };
}

/** HUD/timer missing with no menu/end-screen evidence (ink/special/cutscene). */
function lostFrame(t: number): Observation {
  return {
    ...liveFrame(t),
    hud: false,
    timer: null,
  };
}

type TestRow = FeedObservation & { card?: string };
type TestCard = { card: string; y: number };

/** Deterministic patch: same id => identical; different ids => near-zero NCC. */
function cardFingerprint(id: string): CardFingerprint {
  let hash = 2166136261;
  for (const char of id) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const phase = (hash / 0xffffffff) * Math.PI * 2;
  const patch = new Float32Array(64 * 8);
  for (let i = 0; i < patch.length; i++) {
    patch[i] = Math.sin(i * 0.7 + phase) +
      0.5 * Math.cos(i * 0.13 + phase * 2);
  }
  return { patch };
}

function killRow(victim: string, y?: number): TestRow {
  return {
    marker: "kill",
    victim,
    key: victim,
    confidence: 0.9,
    y,
    card: y === undefined ? victim : String(y),
  };
}

function killCard(
  victim: string | null,
  y: number,
  card?: number,
): TestRow {
  return {
    marker: "kill",
    victim,
    key: victim,
    confidence: 0.9,
    y,
    card: card === undefined ? String(y) : String(card),
  };
}

function feedFrame(
  t: number,
  rows: TestRow[],
  cards?: TestCard[],
): Observation {
  const physical: PhysicalCard[] = cards
    ? cards.map((item) => ({
      y: item.y,
      fingerprint: cardFingerprint(item.card),
    }))
    : (() => {
      const byCard = new Map<string, number>();
      for (const row of rows) {
        const id = row.card ?? String(row.y ?? 0);
        if (!byCard.has(id)) byCard.set(id, row.y ?? 0);
      }
      return [...byCard].map(([id, y]) => ({
        y,
        fingerprint: cardFingerprint(id),
      }));
    })();
  return {
    ...liveFrame(t),
    feed: rows.length ? rows[rows.length - 1] : null,
    feedRows: rows.map(({ card: _card, ...row }) => row),
    feedCards: physical,
  };
}

function openBattle(fusion: OnlineFusion, frames = 4): void {
  for (let i = 0; i < frames; i++) fusion.step(liveFrame(i * 0.1));
}

Deno.test("OnlineFusion bounds frames but keeps the latest state", () => {
  const fusion = new OnlineFusion({ maxFrames: 8 });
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
  const fusion = new OnlineFusion();
  for (let i = 0; i < 120; i++) fusion.step(liveFrame(i * 0.1));
  assertEquals(fusion.frames.length, 64);
});

Deno.test("a battle session opens after two HUD frames and closes after idle", () => {
  const fusion = new OnlineFusion();
  for (let i = 0; i < 3; i++) fusion.step(menuFrame(i * 0.1));
  assertEquals(fusion.sessions.length, 0);

  const first = fusion.step(liveFrame(0.3));
  assertEquals(fusion.sessionOpen, false);
  assertEquals(first.events.length, 0);

  const second = fusion.step(liveFrame(0.4));
  assertEquals(fusion.sessionOpen, true);
  assertEquals(fusion.sessions.length, 1);
  assertEquals(fusion.sessions[0].start, 0.3);
  assertEquals(
    second.events.some((event) =>
      event.type === "session_start" && event.t === 0.3
    ),
    true,
  );

  let ended: StepEvent | null = null;
  for (let i = 0; i < 4; i++) {
    const result = fusion.step(menuFrame(0.5 + i * 0.1));
    ended ??= result.events.find((event) => event.type === "session_end") ??
      null;
  }
  assertEquals(ended?.t, 0.7);
  assertEquals(fusion.sessionOpen, false);
});

Deno.test("a short HUD loss is not a battle end; a sustained loss is", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 4);
  assertEquals(fusion.sessionOpen, true);

  // 0.3 s of ink/special/cutscene obscuring the HUD must not split the battle.
  for (let i = 0; i < 3; i++) fusion.step(lostFrame(0.4 + i * 0.1));
  assertEquals(fusion.sessionOpen, true);
  assertEquals(fusion.sessions.length, 1);

  // The same loss sustained for 3 s is an offline signal, not a battle.
  for (let i = 3; i <= 30; i++) fusion.step(lostFrame(0.4 + i * 0.1));
  assertEquals(fusion.sessionOpen, false);
  assertEquals(fusion.sessions.length, 1);
});

Deno.test("forceSessionEnd resets the FSM and keeps the same card counted once", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 5);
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
  // must decode idle, not keep the pre-force live/map state.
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
  const fusion = new OnlineFusion({ maxHistory: 2 });
  let t = 0;
  for (let s = 0; s < 4; s++) {
    for (let i = 0; i < 4; i++) fusion.step(liveFrame(t += 0.1));
    assertEquals(fusion.sessionOpen, true);
    fusion.forceSessionEnd(t += 0.1);
  }
  assertEquals(fusion.sessions.length, 2);
  assertEquals(fusion.sessions.map((s) => s.id), [2, 3]);
});

Deno.test("same-frame double kill with overlapping names stays two kills", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  // "kenji" is close enough to "ken" that text clustering would collapse the
  // two physical cards; their slots keep them apart.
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
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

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
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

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

Deno.test("a truncated read is replaced by the full spelling, not a new kill", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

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
  assertEquals(fusion.kills[0].victim, "おれてキャリーてTV");
});

Deno.test("one physical card with dropped OCR frames emits once", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  // jp1 226.5–235.0: one physical capsule at y=225.  OCR misses an occasional
  // tick; the capsule itself stays present.  It is still one card.
  for (let i = 0; i < 40; i++) {
    const t = 0.3 + i * 0.1;
    const cards = [{ card: "111", y: 225 }];
    if (i % 11 === 10) {
      fusion.step(feedFrame(t, [], cards));
      continue;
    }
    fusion.step(feedFrame(t, [killCard("评审", 225, 111)], cards));
  }
  assertEquals(fusion.kills.length, 1);
});

Deno.test("one row with 17 px y jitter inside the cooldown emits once", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("评审", 225, 1)]));
  }
  assertEquals(fusion.kills.length, 1);

  // A single visible row jumps 17 px: beyond the slot tolerance, but still the
  // same physical card inside the per-slot 2.5 s emit cooldown.
  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(1.1 + i * 0.1, [killCard("评审", 242, 1)]));
  }
  assertEquals(fusion.kills.length, 1);
});

Deno.test("duplicate OCR rows in one frame are one kill", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  const row = killCard("评审", 208, 5);
  fusion.step(feedFrame(0.3, [row, row]));
  fusion.step(feedFrame(0.9, [row, row]));
  assertEquals(fusion.kills.length, 1);
});

Deno.test("same slot and same victim after a 3.3 s gap stays one kill", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("さほう", 225, 11)]));
  }
  assertEquals(fusion.kills.length, 1);

  // jp1 106.9/110.4: OCR pauses 3 s while the capsule stays on screen.
  const cards = [{ card: "11", y: 225 }];
  for (let i = 0; i < 28; i++) {
    fusion.step(feedFrame(1.1 + i * 0.1, [], cards));
  }
  for (let i = 0; i < 6; i++) {
    fusion.step(feedFrame(4.0 + i * 0.1, [killCard("さほう", 225, 11)], cards));
  }
  assertEquals(fusion.kills.length, 1);
});

Deno.test("a clearly different victim 0.6 s later is a new card", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 5; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("み", 225, 11)]));
  }
  assertEquals(fusion.kills.length, 1);

  // en1 91.7 `み` -> 92.4 `CCh`: a 0.9 s empty slot, different victim.
  for (let i = 0; i < 8; i++) fusion.step(feedFrame(0.8 + i * 0.1, []));
  for (let i = 0; i < 6; i++) {
    fusion.step(feedFrame(1.6 + i * 0.1, [killCard("CCh", 225, 22)]));
  }
  assertEquals(fusion.kills.length, 2);
  assertEquals(fusion.kills.map((kill) => kill.victim), ["み", "CCh"]);
});

Deno.test("a one-frame visual pulse does not split a continuous capsule", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("さら", 225, 1)]));
  }
  assertEquals(fusion.kills.length, 1);

  // jp1 84.5: the capsule pulses to a different internal bitmap for one frame;
  // the slot is continuously occupied, so this is not a new card.
  fusion.step(feedFrame(1.1, [killCard("さほう", 225, 2)]));
  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(1.2 + i * 0.1, [killCard("さらぼう", 225, 1)]));
  }
  assertEquals(fusion.kills.length, 1);
});

Deno.test("a card survives a 40 px detector y swing", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("评审", 225, 1)]));
  }
  assertEquals(fusion.kills.length, 1);

  fusion.step(feedFrame(1.1, [killCard("评审", 265, 1)]));
  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(1.2 + i * 0.1, [killCard("评审", 225, 1)]));
  }
  assertEquals(fusion.kills.length, 1);
});

Deno.test("an unobservable feed pauses track absence aging", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("评审", 225, 111)]));
  }
  assertEquals(fusion.kills.length, 1);

  for (let i = 0; i < 5; i++) {
    fusion.step({
      ...feedFrame(1.1 + i * 0.1, [], []),
      hud: false,
      feedObserved: false,
    });
  }
  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(1.6 + i * 0.1, [killCard("评审", 225, 111)]));
  }
  assertEquals(fusion.kills.length, 1);
});

Deno.test("a continuously visible capsule past 4.5 s stays one track", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 46; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("A", 225, 1)]));
  }
  assertEquals(fusion.kills.length, 1);

  // Still the same physical capsule; the lifetime cap must not re-create it.
  for (let i = 0; i < 6; i++) {
    fusion.step(feedFrame(4.9 + i * 0.1, [killCard("A", 225, 1)]));
  }
  assertEquals(fusion.kills.length, 1);
});

Deno.test("a non-personal death row does not open a death episode", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 4);

  const row = { marker: "death", victim: null, confidence: 0.9, y: 208 };
  for (let i = 0; i < 6; i++) {
    fusion.step(feedFrame(0.4 + i * 0.1, [row]));
  }
  assertEquals(fusion.deaths.length, 0);
  assertEquals(fusion.state, "live");
});

Deno.test("a high-confidence single glyph cannot lock out the full name", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  const short = {
    marker: "kill",
    victim: "評",
    confidence: 0.99,
    y: 208,
  };
  const full = {
    marker: "kill",
    victim: "評審員A",
    confidence: 0.96,
    y: 208,
  };
  fusion.step(feedFrame(0.3, [short]));
  fusion.step(feedFrame(0.4, [short]));
  fusion.step(feedFrame(0.5, [full]));
  fusion.step(feedFrame(0.6, [full]));
  fusion.step(feedFrame(0.7, [full]));
  assertEquals(fusion.kills.length, 1);
  assertEquals(fusion.kills[0].victim, "評審員A");
});

Deno.test("a nameless kill card still counts once", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  // `击倒了！` — PP-OCRv5 dropped the single-glyph name on almost every frame.
  const row = killCard(null, 208, 0x1234);
  for (let i = 0; i < 14; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [row]));
  }
  assertEquals(fusion.kills.length, 1);
  assertEquals(fusion.kills[0].victim, null);
});

Deno.test("an already-counted card adopts a name read later", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 5; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard(null, 208, 42)]));
  }
  assertEquals(fusion.kills.length, 1);
  assertEquals(fusion.kills[0].victim, null);

  fusion.step(feedFrame(1.0, [killCard("A", 208, 42)]));
  assertEquals(fusion.kills.length, 1);
  assertEquals(fusion.kills[0].victim, "A");
});

Deno.test("two stacked cards one pitch apart stay two kills", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  const rows = [killCard("上", 143, 1), killCard("下", 208, 2)];
  fusion.step(feedFrame(0.3, rows));
  fusion.step(feedFrame(0.9, rows));
  assertEquals(fusion.kills.length, 2);
  assertEquals(fusion.kills.map((kill) => kill.victim).sort(), ["上", "下"]);
});

Deno.test("a card shifting up one pitch keeps its identity", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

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

Deno.test("a double kill with hash jitter still moves the old card up", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  fusion.step(feedFrame(0.3, [killCard("上", 208, 100)]));
  // A new card takes the bottom slot.  The old card shifts up and its
  // translucent capsule changes the bright-pixel hash, so exact equality
  // must not decide identity.
  const shifted = [killCard("上", 143, 100), killCard("下", 208, 201)];
  fusion.step(feedFrame(0.6, shifted));
  fusion.step(feedFrame(0.9, shifted));
  fusion.step(feedFrame(1.2, shifted));
  assertEquals(fusion.kills.length, 2);
  assertEquals(fusion.kills.map((kill) => kill.victim).sort(), ["上", "下"]);
});

Deno.test("a short gap with a changed fingerprint is a new card", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("A", 208, 11)]));
  }
  assertEquals(fusion.kills.length, 1);

  // The physical card is gone for 0.9 s, then a visibly different card takes
  // the slot: the gap ends the old track and the new capsule is its own kill.
  for (let i = 0; i < 8; i++) fusion.step(feedFrame(1.1 + i * 0.1, []));
  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(1.9 + i * 0.1, [killCard("B", 208, 22)]));
  }
  assertEquals(fusion.kills.length, 2);
});

Deno.test("a real same-slot replacement after the cooldown counts", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("A", 208, 11)]));
  }
  assertEquals(fusion.kills.length, 1);

  // Long enough absence and past the 2.5 s same-slot cooldown.
  for (let i = 0; i < 26; i++) fusion.step(feedFrame(1.1 + i * 0.1, []));
  for (let i = 0; i < 6; i++) {
    fusion.step(feedFrame(3.7 + i * 0.1, [killCard("B", 208, 22)]));
  }
  assertEquals(fusion.kills.length, 2);
  assertEquals(fusion.kills.map((kill) => kill.victim), ["A", "B"]);
});

Deno.test("a capsule hidden by the death cam re-attaches after the gap", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("さらぼう", 225, 11)]));
  }
  assertEquals(fusion.kills.length, 1);

  // jp1 108.4..110.4: the HUD is unobservable / the capsule is not detected
  // for 2 s, then the same banner comes back in the same slot.
  for (let i = 0; i < 21; i++) {
    fusion.step(feedFrame(1.1 + i * 0.1, [], []));
  }
  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(3.2 + i * 0.1, [killCard("さらぼう", 225, 11)]));
  }
  assertEquals(fusion.kills.length, 1);
});

Deno.test("a queue push moves the old capsule up instead of re-counting", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("さくらもち", 225, 11)]));
  }
  assertEquals(fusion.kills.length, 1);

  // en1 282.6: a new banner appears at the bottom and the old one shifts one
  // pitch up in the same frame.
  for (let i = 0; i < 10; i++) {
    fusion.step(feedFrame(1.1 + i * 0.1, [
      killCard("さくらもち", 160, 11),
      killCard("わた", 225, 22),
    ]));
  }
  assertEquals(fusion.kills.length, 2);
  assertEquals(fusion.kills.map((kill) => kill.victim), ["さくらもち", "わた"]);
});

Deno.test("a confirmed in-place replacement is a second kill", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("さくらもち", 225, 11)]));
  }
  assertEquals(fusion.kills.length, 1);

  // jp1 231.9: the old toast expired (5 s) and a different banner takes its
  // slot with no empty frame in between.  Two frames of the new ink confirm it.
  for (let i = 0; i < 30; i++) {
    fusion.step(feedFrame(1.1 + i * 0.1, [killCard("さくらもち", 225, 11)]));
  }
  for (let i = 0; i < 10; i++) {
    fusion.step(feedFrame(4.1 + i * 0.1, [killCard("さらぼう", 225, 22)]));
  }
  assertEquals(fusion.kills.length, 2);
  assertEquals(fusion.kills.map((kill) => kill.victim), [
    "さくらもち",
    "さらぼう",
  ]);
});

Deno.test("a one-frame garbled name does not mint a kill", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 12; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("A", 225, 11)]));
  }
  assertEquals(fusion.kills.length, 1);

  // One frame misreads the victim as a different glyph, then the card returns
  // to its real name for the rest of its life.  The card identity is visual.
  fusion.step(feedFrame(1.6, [killCard("日", 225, 22)]));
  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(1.7 + i * 0.1, [killCard("A", 225, 11)]));
  }
  assertEquals(fusion.kills.length, 1);
});

Deno.test("a new card after a fade at the same slot is a second kill", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  // First card (long Latin name) lives its full toast and is emitted.
  for (let i = 0; i < 45; i++) {
    fusion.step(
      feedFrame(0.3 + i * 0.1, [killCard("NoworNeverSeven", 225, 11)]),
    );
  }
  assertEquals(fusion.kills.length, 1);

  // It really disappears from the crop before a different card appears at the
  // same slot; toast lifetime and replacement gap have both elapsed.
  for (let i = 0; i < 7; i++) fusion.step(feedFrame(4.8 + i * 0.1, []));
  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(5.5 + i * 0.1, [killCard("帽子", 225, 22)]));
  }
  assertEquals(fusion.kills.length, 2);
  assertEquals(
    fusion.kills.map((kill) => kill.victim),
    ["NoworNeverSeven", "帽子"],
  );
});

Deno.test("a visible emitted card never re-emits on y jitter", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  // One physical card stays on screen while its y wobbles 225 <-> 219.
  for (let i = 0; i < 40; i++) {
    const t = 0.3 + i * 0.1;
    const y = i % 7 === 0 ? 219 : 225;
    fusion.step(feedFrame(t, [killCard("ウイング", y, 111)]));
  }
  assertEquals(fusion.kills.length, 1);
});

Deno.test("an OCR gap on a visible card does not re-count it", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("ウイング", 225, 111)]));
  }
  assertEquals(fusion.kills.length, 1);

  // OCR drops the row for a second while the capsule stays on screen, then
  // reads the same visual card again.  Same fingerprint, same event.
  const cards = [{ card: "111", y: 225 }];
  for (let i = 0; i < 6; i++) {
    fusion.step(feedFrame(1.2 + i * 0.1, [], cards));
  }
  fusion.step(feedFrame(1.9, [killCard("ウイング", 225, 111)], cards));
  assertEquals(fusion.kills.length, 1);
});

Deno.test("a card re-read after a session reset does not emit twice", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  for (let i = 0; i < 12; i++) {
    fusion.step(feedFrame(0.3 + i * 0.1, [killCard("ウイング", 225, 111)]));
  }
  assertEquals(fusion.kills.length, 1);

  // A menu blip ends the battle while the same card is still visible
  // (134.7 s / 137.0 s, same hash).  The physical track is kept, so the new
  // session cannot count it again.
  fusion.forceSessionEnd(1.6);
  for (let i = 0; i < 12; i++) {
    fusion.step(feedFrame(1.7 + i * 0.1, [killCard("ウイング", 225, 111)]));
  }
  assertEquals(fusion.kills.length, 1);
});

Deno.test("the visual hash keeps one card across a position change", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  fusion.step(feedFrame(0.3, [killCard("A", 208, 777)]));
  fusion.step(feedFrame(0.9, [killCard("A", 143, 777)]));
  assertEquals(fusion.kills.length, 1);
});

Deno.test("map-open frames do not change K/D or session boundaries", () => {
  const build = (withMap: boolean) => {
    const fusion = new OnlineFusion();
    for (let i = 0; i < 60; i++) {
      const t = i * 0.1;
      const base = liveFrame(t);
      const mapOpen = withMap && i >= 20 && i < 30;
      const frame = mapOpen ? mapFrame(t) : base;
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

Deno.test("one death screen re-entered after a blink stays one death", () => {
  const fusion = new OnlineFusion();
  const starts: StepEvent[] = [];
  const push = (events: StepEvent[]) => {
    starts.push(...events.filter((event) => event.type === "death_start"));
  };
  openBattle(fusion, 4);

  for (let i = 0; i < 6; i++) {
    push(fusion.step(deathFrame(0.5 + i * 0.1)).events);
  }
  assertEquals(starts.length, 1);
  assertEquals(starts[0].t, 0.5);

  // Four live frames is less than the respawn latch, but the next banner
  // onset closes the old episode at the first live frame and blocks a
  // duplicate start via the 4 s same-death interval.
  const ends: StepEvent[] = [];
  for (let i = 0; i < 4; i++) {
    const result = fusion.step(liveFrame(1.1 + i * 0.1));
    push(result.events);
    ends.push(...result.events.filter((event) => event.type === "death_end"));
  }
  for (let i = 0; i < 5; i++) {
    const result = fusion.step(deathFrame(1.5 + i * 0.1));
    push(result.events);
    ends.push(...result.events.filter((event) => event.type === "death_end"));
  }
  assertEquals(starts.length, 1);
  assertEquals(ends.length, 1);
  assertEquals(ends[0].t, 1.1);
  assertEquals(fusion.deaths.length, 1);

  // No further death_end from the later live frames.
  for (let i = 0; i < 6; i++) {
    const result = fusion.step(liveFrame(2.0 + i * 0.1));
    push(result.events);
    ends.push(...result.events.filter((event) => event.type === "death_end"));
  }
  assertEquals(ends.length, 1);

  // A later death is a new episode (outside the 4 s same-death interval).
  for (let i = 0; i < 4; i++) {
    push(fusion.step(deathFrame(5.0 + i * 0.1)).events);
  }
  assertEquals(starts.length, 2);
});

Deno.test("a death re-entered inside 4 s is the same death", () => {
  const fusion = new OnlineFusion();
  const starts: StepEvent[] = [];
  const step = (frame: Observation) => {
    const result = fusion.step(frame);
    starts.push(
      ...result.events.filter((event) => event.type === "death_start"),
    );
    return result;
  };
  openBattle(fusion, 4);

  for (let i = 0; i < 5; i++) step(deathFrame(0.4 + i * 0.1));
  assertEquals(starts.length, 1);

  // Respawn closes the first death.
  for (let i = 0; i < 6; i++) step(liveFrame(0.9 + i * 0.1));
  assertEquals(fusion.deaths.length, 1);

  // jp1 107.7/111.2 s pattern: re-enter 3.3 s after the first start.
  for (let i = 0; i < 5; i++) step(deathFrame(3.7 + i * 0.1));
  assertEquals(starts.length, 1);

  // Live evidence clears the blocked latch; a later death is new.
  for (let i = 0; i < 6; i++) step(liveFrame(4.2 + i * 0.1));
  for (let i = 0; i < 5; i++) step(deathFrame(5.0 + i * 0.1));
  assertEquals(starts.length, 2);
});

Deno.test("death_banner=true with a readable HUD still starts and ends", () => {
  const fusion = new OnlineFusion();
  const events: StepEvent[] = [];
  openBattle(fusion, 4);

  // Real death cams keep the timer/HUD readable; that must not suppress the
  // death.  Only the banner + respawn countdown own this transition.
  for (let i = 0; i < 6; i++) {
    events.push(
      ...fusion.step({ ...liveFrame(0.4 + i * 0.1), death_banner: true })
        .events,
    );
  }
  assertEquals(
    events.filter((event) => event.type === "death_start").length,
    1,
  );

  for (let i = 0; i < 3; i++) {
    events.push(
      ...fusion.step({
        ...liveFrame(1.0 + i * 0.1),
        death_banner: true,
        respawn: { visible: true, seconds: 3 },
      }).events,
    );
  }
  for (let i = 0; i < 4; i++) {
    events.push(
      ...fusion.step({ ...liveFrame(1.3 + i * 0.1), death_banner: true })
        .events,
    );
  }
  const end = events.find((event) => event.type === "death_end");
  assertEquals(end?.t, 1.3);
});

Deno.test("respawn countdown disappearance closes a lingering banner", () => {
  const fusion = new OnlineFusion();
  const events: StepEvent[] = [];
  openBattle(fusion, 4);

  for (let i = 0; i < 7; i++) {
    events.push(...fusion.step(deathFrame(0.4 + i * 0.1)).events);
  }
  assertEquals(fusion.deaths.length, 0);

  // The respawn countdown is visible, then disappears while the banner cache
  // is still true.  That is the respawn boundary (jp2 163 -> 168.5 s).
  for (let i = 0; i < 4; i++) {
    events.push(
      ...fusion.step({
        ...liveFrame(1.1 + i * 0.1),
        death_banner: true,
        respawn: { visible: true, seconds: 3 },
      }).events,
    );
  }
  for (let i = 0; i < 4; i++) {
    events.push(
      ...fusion.step({ ...liveFrame(1.5 + i * 0.1), death_banner: true })
        .events,
    );
  }
  const end = events.find((event) => event.type === "death_end");
  assertEquals(end?.t, 1.5);
  assertEquals(fusion.deaths.length, 1);

  // A genuinely later death (jp2 163 -> 168.5 s) is a second episode.
  for (let i = 0; i < 6; i++) {
    events.push(...fusion.step(liveFrame(1.9 + i * 0.1)).events);
  }
  for (let i = 0; i < 6; i++) {
    events.push(...fusion.step(deathFrame(5.0 + i * 0.1)).events);
  }
  const starts = events.filter((event) => event.type === "death_start");
  assertEquals(starts.length, 2);
  for (let i = 0; i < 6; i++) {
    events.push(...fusion.step(liveFrame(5.6 + i * 0.1)).events);
  }
  assertEquals(fusion.deaths.length, 2);
});

Deno.test("one live frame then a new banner starts a new death", () => {
  const fusion = new OnlineFusion();
  const events: StepEvent[] = [];
  openBattle(fusion, 4);

  for (let i = 0; i < 6; i++) {
    events.push(...fusion.step(deathFrame(0.4 + i * 0.1)).events);
  }
  assertEquals(
    events.filter((event) => event.type === "death_start").length,
    1,
  );

  // jp2: only one normal-HUD frame between the two death episodes.
  events.push(...fusion.step(liveFrame(5.0)).events);
  for (let i = 0; i < 4; i++) {
    events.push(...fusion.step(deathFrame(5.1 + i * 0.1)).events);
  }

  const ends = events.filter((event) => event.type === "death_end");
  assertEquals(ends.length, 1);
  assertEquals(ends[0].t, 5.0);
  assertEquals(
    events.filter((event) => event.type === "death_start").length,
    2,
  );
});

Deno.test("a 2-frame banner blink after live stays one death", () => {
  const fusion = new OnlineFusion();
  const events: StepEvent[] = [];
  openBattle(fusion, 4);

  for (let i = 0; i < 6; i++) {
    events.push(...fusion.step(deathFrame(0.4 + i * 0.1)).events);
  }
  events.push(...fusion.step(liveFrame(5.0)).events);
  // jp1 250.2: the banner returns for only two frames, then clears.
  for (let i = 0; i < 2; i++) {
    events.push(...fusion.step(deathFrame(5.1 + i * 0.1)).events);
  }
  for (let i = 0; i < 8; i++) {
    events.push(...fusion.step(liveFrame(5.3 + i * 0.1)).events);
  }

  assertEquals(
    events.filter((event) => event.type === "death_start").length,
    1,
  );
  assertEquals(fusion.deaths.length, 1);
  const end = events.find((event) => event.type === "death_end");
  assertEquals(end?.t, 5.0);
});

Deno.test("a death banner that never clears is capped at 7 s", () => {
  const fusion = new OnlineFusion();
  const events: StepEvent[] = [];
  openBattle(fusion, 4);

  for (let i = 0; i < 76; i++) {
    events.push(...fusion.step(deathFrame(0.4 + i * 0.1)).events);
  }
  const end = events.find((event) => event.type === "death_end");
  assertEquals(end?.t, 7.4);
  assertEquals(end?.duration, 7.0);
  assertEquals(fusion.deaths.length, 1);
});

Deno.test("finish closes an open death episode at the end screen", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 4);

  const events: StepEvent[] = [];
  for (let i = 0; i < 5; i++) {
    events.push(...fusion.step(deathFrame(0.5 + i * 0.1)).events);
  }
  assertEquals(
    events.filter((event) => event.type === "death_start").length,
    1,
  );

  const finish = fusion.step({
    ...liveFrame(1.0),
    finish_banner: true,
    timer: null,
  });
  const end = finish.events.find((event) => event.type === "death_end");
  assertEquals(end?.t, 1.0);
  assertEquals(end?.duration, 0.5);
  assertEquals((end?.duration ?? 0) >= 0, true);
  assertEquals(fusion.deaths.length, 1);
});

Deno.test("finish and result screens stay inside the battle, then idle ends it", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 4);

  const finish = fusion.step({
    ...liveFrame(0.5),
    finish_banner: true,
    timer: null,
  });
  assertEquals(finish.frame.state, "finish");
  assertEquals(fusion.sessionOpen, true);

  const result = fusion.step({
    ...liveFrame(0.6),
    result_screen: true,
    timer: null,
  });
  assertEquals(result.frame.state, "result");
  assertEquals(fusion.sessionOpen, true);

  for (let i = 0; i < 4; i++) fusion.step(menuFrame(0.7 + i * 0.1));
  assertEquals(fusion.sessionOpen, false);
});

Deno.test("an external assist is kept but an assist card never counts as kill", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 4);

  fusion.step({
    ...liveFrame(0.4),
    events: [{
      source: "yolo",
      id: "assist-1",
      marker: "assist",
      victim: "队友",
      confidence: 0.8,
    }],
  });
  assertEquals(fusion.kills.length, 1);
  assertEquals(fusion.kills[0].marker, "assist");

  // A physical assist capsule is classified "other" and never escapes as a
  // kill event; the external assist above remains a protocol-level event.
  const assistCard: FeedObservation = {
    marker: "assist",
    victim: "队友2",
    confidence: 0.9,
    y: 208,
  };
  fusion.step(feedFrame(0.5, [assistCard]));
  fusion.step(feedFrame(0.9, [assistCard]));
  assertEquals(fusion.kills.length, 1);
});

Deno.test("YOLO markers and causal top-death events use the unified tracker", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 4);

  const yolo = (id: string, victim: string, t: number): Observation => ({
    ...liveFrame(t),
    events: [{ source: "yolo", id, marker: "kill", victim } as EventInput],
  });
  fusion.step(yolo("enemy-7", "评", 0.3));
  assertEquals(fusion.kills.length, 1);
  assertEquals(fusion.kills[0].victim, "评");

  // The same physical marker is one event, and its OCR label can refresh.
  fusion.step(yolo("enemy-7", "评审", 0.4));
  assertEquals(fusion.kills.length, 1);
  assertEquals(fusion.kills[0].victim, "评审");

  // A different physical marker is a second event without touching the cards.
  fusion.step(yolo("enemy-8", "別", 0.5));
  assertEquals(fusion.kills.length, 2);

  // The top-HUD enemy-death slot is a causal event with the same shape.
  fusion.step({
    ...liveFrame(0.6),
    events: [{
      source: "enemy_death",
      id: "slot-2",
      marker: "kill",
      victim: null,
      confidence: 0.7,
    }],
  });
  assertEquals(fusion.kills.length, 3);
});

Deno.test("OCR-only frame does not resurrect an expired upper-row track", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 4);

  // Kill A starts at bottom (208), then shifts up to 143 when kill B arrives.
  fusion.step(feedFrame(0.3, [killCard("A", 208, 10)]));
  fusion.step(feedFrame(0.4, [killCard("A", 208, 10)]));
  fusion.step(feedFrame(0.6, [killCard("A", 143, 10), killCard("B", 208, 20)]));
  fusion.step(feedFrame(0.7, [killCard("A", 143, 10), killCard("B", 208, 20)]));
  assertEquals(fusion.kills.length, 2);

  // Kill A disappears from the upper slot for > 0.75 s while B stays at 208.
  for (let i = 0; i < 12; i++) {
    fusion.step(feedFrame(0.9 + i * 0.1, [killCard("B", 208, 20)]));
  }
  // A frame where card detection misses but OCR still carries B's row must not
  // resurrect expired A at y=143 and block B from shifting up when C arrives.
  fusion.step({
    ...liveFrame(2.1),
    feedRows: [{ marker: "kill", victim: "B", confidence: 0.9, y: 208 }],
    feedCards: [],
  });
  fusion.step(feedFrame(2.2, [killCard("B", 143, 20), killCard("C", 208, 30)]));
  fusion.step(feedFrame(2.3, [killCard("B", 143, 20), killCard("C", 208, 30)]));
  assertEquals(fusion.kills.length, 3);
  assertEquals(
    fusion.kills.map((kill) => kill.victim).sort(),
    ["A", "B", "C"],
  );
});

Deno.test("triple-kill simultaneous multi-row queue push counts three kills", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 4);

  // Kill A at 225 -> pushed to 160 by B -> both A and B pushed up 65 px on the
  // same frame when C arrives at 225.
  fusion.step(feedFrame(0.3, [killCard("A", 225, 11)]));
  fusion.step(feedFrame(0.4, [killCard("A", 225, 11)]));
  fusion.step(feedFrame(0.6, [killCard("A", 160, 11), killCard("B", 225, 22)]));
  fusion.step(feedFrame(0.7, [killCard("A", 160, 11), killCard("B", 225, 22)]));
  const triple = [
    killCard("A", 95, 11),
    killCard("B", 160, 22),
    killCard("C", 225, 33),
  ];
  fusion.step(feedFrame(0.8, triple));
  fusion.step(feedFrame(0.9, triple));
  fusion.step(feedFrame(1.7, triple));
  assertEquals(fusion.kills.length, 3);
  assertEquals(
    fusion.kills.map((kill) => kill.victim).sort(),
    ["A", "B", "C"],
  );
});

Deno.test("upper-slot re-acquire is not stolen by a similar lower track after a gap", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 4);

  // Build two patches that share ~0.65 similarity (like English "Splatted ...!"
  // toasts with different victim names): above CARD_SIMILARITY_MIN (0.55) but
  // well below CARD_CAPSULE_SIMILARITY (0.80).
  const sharedPrefix = new Float32Array(64 * 8);
  const patchA = new Float32Array(64 * 8);
  const patchB = new Float32Array(64 * 8);
  for (let i = 0; i < sharedPrefix.length; i++) {
    const col = i % 64;
    if (col < 38) {
      const v = ((i * 37) % 13 < 4) ? 25 : 0;
      patchA[i] = v;
      patchB[i] = v;
    } else {
      patchA[i] = (col % 3 === 0) ? 25 : 0;
      patchB[i] = (col % 3 === 1) ? 25 : 0;
    }
  }
  const fpA = { patch: patchA };
  const fpB = { patch: patchB };
  const frameAt = (
    t: number,
    cards: Array<{ y: number; fp: { patch: Float32Array }; victim: string }>,
  ): Observation => ({
    ...liveFrame(t),
    feedCards: cards.map((c) => ({ y: c.y, fingerprint: c.fp })),
    feedRows: cards.map((c) => ({
      marker: "kill",
      victim: c.victim,
      confidence: 0.9,
      y: c.y,
    })),
  });

  fusion.step(frameAt(0.3, [{ y: 225, fp: fpA, victim: "A" }]));
  fusion.step(frameAt(0.4, [{ y: 225, fp: fpA, victim: "A" }]));
  fusion.step(
    frameAt(0.6, [
      { y: 160, fp: fpA, victim: "A" },
      { y: 225, fp: fpB, victim: "B" },
    ]),
  );
  fusion.step(
    frameAt(0.7, [
      { y: 160, fp: fpA, victim: "A" },
      { y: 225, fp: fpB, victim: "B" },
    ]),
  );
  assertEquals(fusion.kills.length, 2);

  // Both cards hidden for 2.2 s (e.g. death cam); upper card A returns first.
  // Track B must not steal A's upper card via shift-up.
  fusion.step(frameAt(2.9, [{ y: 160, fp: fpA, victim: "A" }]));
  // Both cards visible again: B must re-attach to its own lower track.
  fusion.step(
    frameAt(3.2, [
      { y: 160, fp: fpA, victim: "A" },
      { y: 225, fp: fpB, victim: "B" },
    ]),
  );
  fusion.step(
    frameAt(3.3, [
      { y: 160, fp: fpA, victim: "A" },
      { y: 225, fp: fpB, victim: "B" },
    ]),
  );
  assertEquals(fusion.kills.length, 2);
});

Deno.test("a fuller confident label wins over a repeated partial reading", () => {
  const fusion = new OnlineFusion();
  openBattle(fusion, 3);

  // The same physical card first reads as the clipped `なーン` twice, then
  // settles on the full `うなぎチャハーン` for a single frame.
  fusion.step(feedFrame(0.3, [killCard("なーン", 208, 31)]));
  fusion.step(feedFrame(0.5, [killCard("なーン", 208, 31)]));
  assertEquals(fusion.kills.length, 1);
  assertEquals(fusion.kills[0].victim, "なーン");

  fusion.step(feedFrame(0.7, [killCard("うなぎチャハーン", 208, 31)]));
  assertEquals(fusion.kills.length, 1);
  assertEquals(fusion.kills[0].victim, "うなぎチャハーン");

  // A later partial read must not downgrade the full label.
  fusion.step(feedFrame(0.9, [killCard("なーン", 208, 31)]));
  assertEquals(fusion.kills[0].victim, "うなぎチャハーン");
});

Deno.test("single-character victim labels survive the kill feed tracker", () => {
  for (const name of ["ん", "あ", "X"]) {
    const fusion = new OnlineFusion();
    openBattle(fusion, 3);
    for (let i = 0; i < 4; i++) {
      fusion.step(
        feedFrame(0.3 + i * 0.1, [killCard(name, 208, 41)]),
      );
    }
    assertEquals(fusion.kills.length, 1, name);
    assertEquals(fusion.kills[0].victim, name);
  }
});
