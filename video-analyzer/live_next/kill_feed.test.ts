import { assertEquals } from "../../dev_deps.ts";
import type { CardFingerprint } from "./feed_cards.ts";
import {
  CARD_RELEASE_SECONDS,
  type FeedObservation,
  KillFeedCounter,
  type PhysicalCard,
} from "./kill_feed.ts";

/** Deterministic orthogonal ink patches: same id => NCC=1, different ids => ~0 across all shifts. */
function makeFingerprint(id: string): CardFingerprint {
  let state = 2166136261;
  for (const ch of id) {
    state ^= ch.codePointAt(0) ?? 0;
    state = Math.imul(state, 16777619) >>> 0;
  }
  const patch = new Float32Array(64 * 8);
  for (let i = 0; i < patch.length; i++) {
    state = (state + 0x6D2B79F5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    patch[i] = ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  }
  return { patch };
}

function card(y: number, id: string): PhysicalCard {
  return { y, fingerprint: makeFingerprint(id) };
}

function killRow(victim: string | null, y: number): FeedObservation {
  return { marker: "kill", victim, key: victim, confidence: 0.95, y };
}

Deno.test("young-track hold refreshes lastT and converges settled slide-in capsule without 0.75 s duplicate", () => {
  const counter = new KillFeedCounter();

  // M4 `716.3->717.2 もや` / M6 `1473.0->1474.8 chi` pattern:
  // Toast slides in at y=208 with slide-in fingerprint, then settles at y=225
  // with a shifted fingerprint (NCC < CARD_CAPSULE_SIMILARITY).
  counter.update(
    [card(208, "moya-slidein")],
    [killRow("もや", 208)],
    [],
    716.3,
    1,
  );
  counter.update(
    [card(214, "moya-slidein")],
    [killRow("もや", 214)],
    [],
    716.4,
    1,
  );
  assertEquals(counter.events.length, 1);

  // Toast settles at y=225 and persists past the 0.75 s continuity window.
  for (let i = 0; i < 16; i++) {
    const t = 716.5 + i * 0.1;
    counter.update(
      [card(225, "moya-settled")],
      [killRow("もや", 225)],
      [],
      t,
      1,
    );
  }

  assertEquals(counter.events.length, 1);
  assertEquals(counter.events[0].victim, "もや");
  assertEquals(counter.events[0].t, 716.3);
});

Deno.test("slide-in fingerprint drift past 3.5 s stays one kill and still allows real 4.6 s replacement", () => {
  const counter = new KillFeedCounter();

  // M4 `789.2->793.6 ゆうふいん` pattern:
  // First frame is slide-in (y=216); subsequent frames settle at y=225.5 with
  // a different fingerprint and live for the full ~4.5 s toast lifetime.
  counter.update(
    [card(216, "yufuin-slidein")],
    [killRow("ゆうふいん", 216)],
    [],
    789.2,
    1,
  );
  for (let i = 1; i <= 45; i++) {
    const t = 789.2 + i * 0.1; // runs through 793.7 (age 4.5 s, past 3.5 s split threshold)
    counter.update(
      [card(225.5, "yufuin-settled")],
      [killRow("ゆうふいん", 225.5)],
      [],
      t,
      1,
    );
  }

  assertEquals(counter.events.length, 1);
  assertEquals(counter.events[0].victim, "ゆうふいん");
  assertEquals(counter.events[0].t, 789.2);

  // Now the old toast genuinely expires and a new kill replaces the slot in-place.
  for (let i = 0; i < 6; i++) {
    const t = 793.8 + i * 0.1;
    counter.update(
      [card(225.5, "next-victim")],
      [killRow("次の敵", 225.5)],
      [],
      t,
      1,
    );
  }

  assertEquals(counter.events.length, 2);
  assertEquals(
    counter.events.map((event) => event.victim),
    ["ゆうふいん", "次の敵"],
  );
});

Deno.test("young track survives > 0.75 s of frame-to-frame fingerprint jitter without duplicating", () => {
  const counter = new KillFeedCounter();

  counter.update([card(225, "chi-init")], [killRow("chi", 225)], [], 1473.0, 1);
  counter.update([card(225, "chi-init")], [killRow("chi", 225)], [], 1473.1, 1);
  assertEquals(counter.events.length, 1);

  // 1.0 s of non-repeating jitter frames (every frame differs from the previous
  // and from `chi-init`), exceeding CARD_SLOT_CONTINUITY_SECONDS (0.75 s).
  for (let i = 0; i < 10; i++) {
    const t = 1473.2 + i * 0.1;
    counter.update(
      [card(225, `chi-jitter-${i}`)],
      [killRow("chi", 225)],
      [],
      t,
      1,
    );
  }
  // Then stabilizes onto a settled patch through 4.5 s.
  for (let i = 0; i < 30; i++) {
    const t = 1474.2 + i * 0.1;
    counter.update(
      [card(225, "chi-settled")],
      [killRow("chi", 225)],
      [],
      t,
      1,
    );
  }

  assertEquals(counter.events.length, 1);
  assertEquals(counter.events[0].victim, "chi");
});

Deno.test("stale singleton zombies are pruned and never resurrected to split a shifted-up toast", () => {
  const counter = new KillFeedCounter();

  // M6 `1641.4 705` / `1643.0 null` / `1645.9 null` pattern:
  // 1-frame spurious capsules appear at upper slots y=147 and y=82 well before
  // the real kill.
  counter.update(
    [card(147, "zombie-147"), card(82, "zombie-82")],
    [],
    [],
    1638.0,
    1,
  );

  // Repeated frames where the card detector misses (`cards=[]`) while OCR sees
  // an unrelated row at y=225 must NOT resurrect the stale zombies at y=147/82.
  for (let i = 0; i < 30; i++) {
    const t = 1638.2 + i * 0.1;
    counter.update([], [killRow("other", 225)], [], t, 1);
  }

  // Real kill `705` appears at y=225 and is emitted once.
  for (let i = 0; i < 8; i++) {
    const t = 1641.4 + i * 0.1;
    counter.update([card(225, "victim-705")], [killRow("705", 225)], [], t, 1);
  }
  assertEquals(counter.events.length, 1);
  assertEquals(counter.events[0].victim, "705");

  // Newer kill `B` pushes `705` up one pitch to y=160 (near zombie y=147).
  for (let i = 0; i < 10; i++) {
    const t = 1642.5 + i * 0.1;
    counter.update(
      [card(160, "victim-705"), card(225, "victim-B")],
      [killRow("705", 160), killRow("B", 225)],
      [],
      t,
      1,
    );
  }
  assertEquals(counter.events.length, 2);

  // Third kill `C` pushes `705` up again to y=93 (near zombie y=82) and `B` to y=160.
  for (let i = 0; i < 10; i++) {
    const t = 1644.0 + i * 0.1;
    counter.update(
      [card(93, "victim-705"), card(160, "victim-B"), card(225, "victim-C")],
      [killRow("705", 93), killRow("B", 160), killRow("C", 225)],
      [],
      t,
      1,
    );
  }

  assertEquals(counter.events.length, 3);
  assertEquals(
    counter.events.map((event) => event.victim),
    ["705", "B", "C"],
  );
});

Deno.test("a recent 1-frame unconfirmed singleton cannot block topTaken for a confirmed shift-up", () => {
  const counter = new KillFeedCounter();

  // Confirmed kill `705` at y=225.
  for (let i = 0; i < 5; i++) {
    counter.update(
      [card(225, "victim-705")],
      [killRow("705", 225)],
      [],
      10.0 + i * 0.1,
      1,
    );
  }
  assertEquals(counter.events.length, 1);

  // Only 0.2 s before the queue push (inside CARD_RELEASE_SECONDS), a 1-frame
  // spurious capsule appears at y=147.
  counter.update(
    [card(147, "spurious-147"), card(225, "victim-705")],
    [killRow("705", 225)],
    [],
    10.5,
    1,
  );

  // At t=10.7, kill `B` arrives at y=225 and pushes `705` up to y=160.
  // The unconfirmed singleton at y=147 must NOT block `705` from shifting up
  // or steal its OCR row.
  for (let i = 0; i < 8; i++) {
    const t = 10.7 + i * 0.1;
    counter.update(
      [card(160, "victim-705"), card(225, "victim-B")],
      [killRow("705", 160), killRow("B", 225)],
      [],
      t,
      1,
    );
  }

  assertEquals(counter.events.length, 2);
  assertEquals(
    counter.events.map((event) => event.victim),
    ["705", "B"],
  );
});

Deno.test("unconfirmed singleton expires after CARD_RELEASE_SECONDS instead of 4.5 s", () => {
  const counter = new KillFeedCounter();

  // Single detection at t=1.0, then absent past CARD_RELEASE_SECONDS (0.75 s).
  counter.update([card(225, "blip")], [killRow("blip", 225)], [], 1.0, 1);
  assertEquals(counter.events.length, 0);

  // Even if the exact same capsule appears 1.0 s later (> 0.75 s, < 4.5 s),
  // the unconfirmed singleton was pruned so this single frame must NOT confirm it.
  counter.update(
    [card(225, "blip")],
    [killRow("blip", 225)],
    [],
    1.0 + CARD_RELEASE_SECONDS + 0.25,
    1,
  );
  assertEquals(counter.events.length, 0);
});

Deno.test("unobservable gap does not keep an unconfirmed singleton alive into a later shift", () => {
  const counter = new KillFeedCounter();

  // Confirmed kill `A` at y=225 and a 1-frame spurious capsule at y=147.
  counter.update([card(225, "victim-A")], [killRow("A", 225)], [], 1.0, 1);
  counter.update(
    [card(147, "spurious-147"), card(225, "victim-A")],
    [killRow("A", 225)],
    [],
    1.1,
    1,
  );
  assertEquals(counter.events.length, 1);

  // 4 s unobservable period (e.g. death cam / menu): confirmed track A survives,
  // but unconfirmed singleton at y=147 must NOT age past 3.5 s as a live zombie.
  for (let i = 0; i < 40; i++) {
    counter.update([], [], [], 1.2 + i * 0.1, 1, false);
  }

  // Feed returns: `A` shifts up to y=160 as `B` enters y=225.
  for (let i = 0; i < 6; i++) {
    const t = 5.2 + i * 0.1;
    counter.update(
      [card(160, "victim-A"), card(225, "victim-B")],
      [killRow("A", 160), killRow("B", 225)],
      [],
      t,
      1,
    );
  }

  assertEquals(counter.events.length, 2);
  assertEquals(
    counter.events.map((event) => event.victim),
    ["A", "B"],
  );
});
