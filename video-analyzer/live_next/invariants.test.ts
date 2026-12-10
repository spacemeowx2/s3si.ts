/**
 * Deterministic statechart/property tests for the high-risk live battle edges.
 *
 * These are the invariants that used to be caught only by a manual diff after
 * a real match regressed:
 *
 *   - a sub-2 s HUD occlusion splitting the battle session (and resetting K/D)
 *   - a double kill on the shifted top row, or a same-slot replacement card,
 *     being swallowed by the feed tracker
 *   - `marker` hard-filtering `assist`
 *   - a one-glyph high-confidence OCR reading overwriting a stable full name
 *   - `death.duration` staying open through the finish/result screen
 *   - a pre-battle 0v0 HUD fade-in minting a phantom wipeout
 *   - Turf War emitting a ranked objective counter
 *
 * The temporal decoder is an HMM, so the session/death tests drive it with a
 * deliberately brittle stub: every unknown frame decodes `idle` immediately.
 * That is the worst case for the lifecycle guard; a real HMM is smoother, so a
 * test that passes here is independent of the learned transition table.
 *
 * Run with the analyzer task:
 *   cd video-analyzer && deno task test
 */

import { assertEquals } from "../../dev_deps.ts";
import { FEED_CARD_PITCH } from "./feed_cards.ts";
import { marker, type UiLang } from "./ocr.ts";
import {
  INVARIANTS,
  objectiveCounterForMode,
  renderMermaid,
  WipeoutLatch,
} from "./statechart.ts";
import {
  type FeedObservation,
  HMMParams,
  type Observation,
  OnlineFusion,
  SESSION_HUD_LOSS_GRACE_SECONDS,
  STATES,
} from "./temporal.ts";

const HMM_PATH = new URL("../temporal/models/hmm.json", import.meta.url)
  .pathname
  .replace(/^\/([A-Za-z]:)/, "$1");
const params = await HMMParams.load(HMM_PATH);

// ---------------------------------------------------------------------------
// Deterministic property helpers
// ---------------------------------------------------------------------------

/** Seeded PRNG (mulberry32): failures reproduce exactly from the seed. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: () => number, values: readonly T[]): T {
  return values[Math.floor(random() * values.length) % values.length];
}

function includesAll(actual: string[], expected: string[]): boolean {
  const copy = [...actual];
  for (const value of expected) {
    const index = copy.indexOf(value);
    if (index < 0) return false;
    copy.splice(index, 1);
  }
  return copy.length === 0;
}

// ---------------------------------------------------------------------------
// Frames and a brittle stub HMM
// ---------------------------------------------------------------------------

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

/** No HUD, no timer, no menu/finish/result: the short-occlusion shape. */
function lostHudFrame(t: number): Observation {
  return {
    t,
    map: false,
    hud: false,
    menu: false,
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

function menuFrame(t: number): Observation {
  return { ...lostHudFrame(t), menu: true };
}

function feedFrame(t: number, rows: FeedObservation[]): Observation {
  return {
    ...liveFrame(t),
    feed: rows.length ? rows[rows.length - 1] : null,
    feedRows: rows,
  };
}

function card(
  victim: string | null,
  y: number,
  hash?: number,
  marker = "kill",
): FeedObservation {
  return {
    marker,
    victim,
    key: victim,
    confidence: 0.99,
    y,
    hash,
  };
}

function forcedState(features: Record<string, string>): string {
  if (features.result === "yes") return "result";
  if (features.finish === "yes") return "finish";
  if (features.death_banner === "visible") return "dead";
  if (features.hud === "yes") return "live";
  if (features.map === "open") return "map";
  return "idle";
}

/**
 * Worst-case HMM: one observation is enough to decode any state, and an
 * unknown frame immediately becomes `idle`.  The lifecycle guard must still
 * hold a session across a short occlusion.
 */
function brittleParams(): HMMParams {
  const uniform = STATES.map(() => Math.log(1 / STATES.length));
  const oneHot = (features: Record<string, string>): number[] => {
    const target = forcedState(features);
    return STATES.map((state) => state === target ? 0 : -60);
  };
  return {
    states: [...STATES],
    start: STATES.map(() => 1 / STATES.length),
    trans: [],
    emissions: {},
    featureValues: {},
    frameRateHz: 10,
    initialLogProbs: () => uniform,
    emissionLogProbs: oneHot,
    filterStep: (_alpha: number[], features: Record<string, string>) =>
      oneHot(features),
  } as unknown as HMMParams;
}

function openSession(fusion: OnlineFusion, start = 0): number {
  let t = start;
  for (let i = 0; i < 10; i++) fusion.step(liveFrame(t += 0.1));
  return t;
}

// ---------------------------------------------------------------------------
// Contract catalogue + Mermaid summary
// ---------------------------------------------------------------------------

Deno.test("the invariant catalogue names every high-risk edge exactly once", () => {
  const required = [
    "session-hud-occlusion",
    "feed-double-kill",
    "feed-slot-replacement",
    "feed-marker-assist",
    "feed-stable-label",
    "death-finish-close",
    "wipeout-positive-latch",
    "turf-no-ranked-score",
  ];
  const ids = INVARIANTS.map((invariant) => invariant.id);
  assertEquals(new Set(ids).size, ids.length);
  for (const id of required) assertEquals(ids.includes(id), true, id);
  for (const invariant of INVARIANTS) {
    for (const state of invariant.states) {
      assertEquals(STATES.includes(state), true, `${invariant.id}: ${state}`);
    }
  }
});

Deno.test("the Mermaid summary covers every declared state", () => {
  const mermaid = renderMermaid();
  for (const state of STATES) {
    assertEquals(mermaid.includes(state), true, state);
  }
  assertEquals(mermaid.startsWith("stateDiagram-v2"), true);
});

// ---------------------------------------------------------------------------
// 1. HUD occlusion < 2 s must not split a session
// ---------------------------------------------------------------------------

Deno.test("any sub-2 s HUD occlusion keeps the battle session and its K/D alive", () => {
  const random = rng(0x5E5510);
  for (let trial = 0; trial < 40; trial++) {
    const gap = 0.1 + random() * 1.8; // strictly < 2.0
    const fusion = new OnlineFusion(brittleParams());
    const allEvents: string[] = [];
    openSession(fusion);
    // A kill before the occlusion: K must not be cleared by a phantom reset.
    fusion.step(feedFrame(1.1, [card("评审", 208, 5)]));
    fusion.step(feedFrame(1.6, [card("评审", 208, 5)]));
    for (let i = 1; i <= Math.ceil(gap / 0.1); i++) {
      const result = fusion.step(lostHudFrame(1.6 + i * 0.1));
      allEvents.push(...result.events.map((event) => event.type));
    }
    for (let i = 1; i <= 10; i++) {
      const result = fusion.step(liveFrame(1.6 + gap + i * 0.1));
      allEvents.push(...result.events.map((event) => event.type));
    }
    assertEquals(
      allEvents.includes("session_end"),
      false,
      `gap=${gap.toFixed(3)} ended the session`,
    );
    assertEquals(fusion.sessions.length, 1, `gap=${gap.toFixed(3)}`);
    assertEquals(fusion.sessionOpen, true, `gap=${gap.toFixed(3)}`);
    // The pre-occlusion kill is still in the event history and was not
    // re-counted by a new session.
    assertEquals(fusion.kills.length, 1, `gap=${gap.toFixed(3)}`);
  }
});

Deno.test("a sustained HUD loss past the grace closes exactly one session", () => {
  const fusion = new OnlineFusion(brittleParams());
  const events: string[] = [];
  openSession(fusion);
  const gap = SESSION_HUD_LOSS_GRACE_SECONDS + 0.3;
  for (let i = 1; i <= Math.ceil(gap / 0.1); i++) {
    events.push(
      ...fusion.step(lostHudFrame(1 + i * 0.1)).events.map((e) => e.type),
    );
  }
  assertEquals(events.filter((event) => event === "session_end").length, 1);
  assertEquals(fusion.sessionOpen, false);
  // Live evidence opens a new battle, not a continuation of the old one.
  for (let i = 1; i <= 10; i++) fusion.step(liveFrame(2 + i * 0.1));
  assertEquals(fusion.sessions.length, 2);
  assertEquals(fusion.sessionOpen, true);
});

Deno.test("an explicit menu still closes immediately", () => {
  const fusion = new OnlineFusion(brittleParams());
  openSession(fusion);
  const result = fusion.step(menuFrame(1.1));
  assertEquals(
    result.events.some((event) => event.type === "session_end"),
    true,
  );
  assertEquals(fusion.sessionOpen, false);
});

// ---------------------------------------------------------------------------
// 2. Feed card lifecycle: no swallowed kills
// ---------------------------------------------------------------------------

Deno.test("property: a double kill on a shifted top row counts both cards", () => {
  const random = rng(0xD0B1E);
  const names = [
    "NoworNeverSeven",
    "おれてキャリーてTV",
    "评审",
    "kenji",
    "あいう",
    "みかたげーたのしい",
  ];
  for (let trial = 0; trial < 30; trial++) {
    const topY = 120 + Math.floor(random() * 130);
    const first = pick(random, names);
    const second = pick(random, names.filter((name) => name !== first));
    const fusion = new OnlineFusion(params);
    openSession(fusion);
    fusion.step(feedFrame(1.1, [card(first, topY, 11)]));
    // The first card moves up one pitch; a new card takes the old slot.
    const shifted = [
      card(first, topY - FEED_CARD_PITCH, 11),
      card(
        second,
        topY,
        22,
      ),
    ];
    for (const t of [1.7, 2.0, 2.3, 2.6]) {
      fusion.step(feedFrame(t, shifted));
    }
    assertEquals(fusion.kills.length, 2, `trial=${trial} y=${topY}`);
    assertEquals(
      includesAll(
        fusion.kills.map((kill) => kill.victim ?? ""),
        [first, second],
      ),
      true,
      `trial=${trial} got ${JSON.stringify(fusion.kills)}`,
    );
  }
});

Deno.test("property: a same-slot replacement after a short fade counts again", () => {
  const random = rng(0xB0B1E);
  const names = ["A", "帽子", "ウイング", "评审", "Ace"];
  for (let trial = 0; trial < 20; trial++) {
    const slotY = 200 + Math.floor(random() * 40);
    const first = pick(random, names);
    const second = pick(random, names.filter((name) => name !== first));
    const gap = 0.5 + random() * 0.7;
    const fusion = new OnlineFusion(params);
    openSession(fusion);
    // The first card must live past the named emit grace (0.5 s) so it is a
    // real counted kill before the replacement appears.
    for (const t of [1.1, 1.3, 1.5, 1.7]) {
      fusion.step(feedFrame(t, [card(first, slotY, 11)]));
    }
    const start = 1.7 + gap;
    for (let i = 0; i < 4; i++) {
      fusion.step(feedFrame(start + i * 0.2, [card(second, slotY, 22)]));
    }
    assertEquals(
      fusion.kills.length,
      2,
      `trial=${trial} gap=${gap.toFixed(2)} got ${
        JSON.stringify(fusion.kills)
      }`,
    );
    assertEquals(
      includesAll(
        fusion.kills.map((kill) => kill.victim ?? ""),
        [first, second],
      ),
      true,
      `trial=${trial} got ${JSON.stringify(fusion.kills)}`,
    );
  }
});

Deno.test("a one-frame garble on a stable card still never mints a kill", () => {
  const fusion = new OnlineFusion(params);
  openSession(fusion);
  for (let i = 0; i < 12; i++) {
    fusion.step(feedFrame(1.1 + i * 0.1, [card("A", 225, 11)]));
  }
  assertEquals(fusion.kills.length, 1);
  fusion.step(feedFrame(2.4, [card("日", 225, 22)]));
  for (let i = 0; i < 8; i++) {
    fusion.step(feedFrame(2.5 + i * 0.1, [card("A", 225, 11)]));
  }
  assertEquals(fusion.kills.length, 1);
});

// ---------------------------------------------------------------------------
// 3. kill + assist markers survive every layer
// ---------------------------------------------------------------------------

Deno.test("marker accepts kill and assist in zh-Hans, zh-Hant, ja and en", () => {
  const cases: Array<[UiLang, string, string]> = [
    ["zh-Hans", "击倒了Now or Never Seven!", "kill"],
    ["zh-Hans", "协助击倒了Now or Never Seven!", "assist"],
    ["zh-Hant", "擊倒了みかたげーたのしい!", "kill"],
    ["zh-Hant", "助攻", "assist"],
    ["ja", "くうん を たおした!", "kill"],
    ["ja", "X のアシスト", "assist"],
    ["en", "Splatted むらさ~ず!", "kill"],
    ["en", "Assisted by X", "assist"],
  ];
  for (const [lang, text, expected] of cases) {
    assertEquals(marker(text, lang), expected, `${lang}: ${text}`);
  }
});

Deno.test("an assist feed row reaches OnlineFusion with marker=assist", () => {
  const fusion = new OnlineFusion(params);
  openSession(fusion);
  const events: string[] = [];
  for (let i = 0; i < 4; i++) {
    const result = fusion.step(
      feedFrame(1.1 + i * 0.2, [card("评审", 208, 5, "assist")]),
    );
    events.push(...result.events.map((event) => event.type));
  }
  assertEquals(events.filter((event) => event === "kill_feed").length, 1);
  const feed = fusion.kills[0];
  assertEquals(feed.marker, "assist");
  assertEquals(feed.victim, "评审");
});

// ---------------------------------------------------------------------------
// 4. Stable full name vs one-glyph high-confidence noise
// ---------------------------------------------------------------------------

Deno.test("property: single-glyph noise never overwrites a stable full name", () => {
  const random = rng(0x5AB1E);
  const fullNames = [
    "おれてキャリーてTV",
    "NoworNeverSeven",
    "みかたげーたのしい",
    "评审",
  ];
  const noise = ["A", "あ", "7", "日"];
  for (let trial = 0; trial < 30; trial++) {
    const full = pick(random, fullNames);
    const noisy = pick(random, noise);
    const noiseReads = 2 + Math.floor(random() * 9);
    const fusion = new OnlineFusion(params);
    openSession(fusion);
    // Establish the full spelling on the visual card before the noise run.
    for (let i = 0; i < 3; i++) {
      fusion.step(feedFrame(1.1 + i * 0.1, [card(full, 225, 7)]));
    }
    let t = 1.4;
    for (let i = 0; i < noiseReads; i++) {
      fusion.step(feedFrame(t += 0.1, [card(noisy, 225, 7)]));
    }
    // The full spelling returns and the card lives long enough to emit.
    for (let i = 0; i < 8; i++) {
      fusion.step(feedFrame(t += 0.1, [card(full, 225, 7)]));
    }
    assertEquals(fusion.kills.length, 1, `trial=${trial}`);
    assertEquals(
      fusion.kills[0].victim,
      full,
      `trial=${trial} noise=${noisy} x${noiseReads} got ${
        fusion.kills[0].victim
      }`,
    );
  }
});

// ---------------------------------------------------------------------------
// 5. finish/result closes death.duration immediately
// ---------------------------------------------------------------------------

Deno.test("property: finish/result closes an open death at the end-screen timestamp", () => {
  for (const end of ["finish", "result"] as const) {
    const fusion = new OnlineFusion(brittleParams());
    openSession(fusion);
    const deathStart = 1.1;
    for (let i = 0; i < 3; i++) {
      fusion.step({
        ...liveFrame(deathStart + i * 0.1),
        death_banner: true,
        respawn: { visible: true, seconds: 4 },
      });
    }
    assertEquals(fusion.deaths.length, 0);
    const endT = deathStart + 0.3;
    const frame = end === "finish"
      ? { ...liveFrame(endT), finish_banner: true, hud: false, timer: null }
      : { ...liveFrame(endT), result_screen: true, hud: false, timer: null };
    const result = fusion.step(frame);
    const closed = result.events.find((event) => event.type === "death_end");
    assertEquals(closed !== undefined, true, end);
    assertEquals(closed!.t, endT);
    assertEquals(
      closed!.duration,
      Math.round((endT - deathStart) * 1000) / 1000,
    );
    assertEquals(fusion.deaths.length, 1);
    assertEquals(fusion.deaths[0].end, endT);
  }
});

// ---------------------------------------------------------------------------
// 6. Wipeout latch + Turf War objective guard
// ---------------------------------------------------------------------------

Deno.test("property: a wipeout never fires before a side has been seen alive", () => {
  const random = rng(0xA11E);
  for (let trial = 0; trial < 30; trial++) {
    const latch = new WipeoutLatch({
      confirmSeconds: 0.3,
      cooldownSeconds: 10,
    });
    const preBattleFrames = 1 + Math.floor(random() * 40);
    let t = 0;
    const events = [];
    for (let i = 0; i < preBattleFrames; i++) {
      // The top HUD fade-in can read 0/0, and a closed battle can too.
      events.push(
        ...latch.update(t += 0.1, { self: 0, enemy: 0 }, i % 3 !== 0),
      );
    }
    assertEquals(events.length, 0, `trial=${trial} fired pre-battle`);
    // Once both sides have been observed alive, a real 4v0 wave fires.
    latch.update(t += 0.1, { self: 4, enemy: 4 });
    latch.update(t += 0.1, { self: 4, enemy: 0 });
    events.push(...latch.update(t += 0.1, { self: 4, enemy: 0 }));
    assertEquals(events.length, 0);
    events.push(...latch.update(t += 0.1, { self: 4, enemy: 0 }));
    assertEquals(events.length, 0);
    events.push(...latch.update(t += 0.1, { self: 4, enemy: 0 }));
    assertEquals(events.length, 1, `trial=${trial}`);
    assertEquals(events[0].side, "enemy");
    // reset() re-arms the positive latch for the next battle's fade-in.
    latch.reset();
    const afterReset: number[] = [];
    for (let i = 0; i < 10; i++) {
      afterReset.push(
        ...latch.update(t += 0.1, { self: 0, enemy: 0 }).map(() => 1),
      );
    }
    assertEquals(
      afterReset.length,
      0,
      `trial=${trial} reset leaked a wipeout`,
    );
  }
});

Deno.test("property: Turf War never exposes a ranked objective counter", () => {
  const random = rng(0x7C0FF);
  const ranked = [
    "splat_zones",
    "tower_control",
    "rainmaker",
    "clam_blitz",
  ] as const;
  for (let trial = 0; trial < 20; trial++) {
    const counter = {
      myRemaining: Math.floor(random() * 100),
      enemyRemaining: Math.floor(random() * 100),
    };
    assertEquals(objectiveCounterForMode("turf_war", counter), null);
    for (const mode of ranked) {
      assertEquals(objectiveCounterForMode(mode, counter), counter);
    }
  }
});
