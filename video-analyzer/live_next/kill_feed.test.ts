import { assertEquals } from "../../dev_deps.ts";
import type { CardFingerprint } from "./feed_cards.ts";
import {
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

Deno.test("slide-in settled view remembered past 3.5 s prevents M4 719.9 and M6 1476.7 splits", () => {
  const counter = new KillFeedCounter();

  // Toast slides in at y=208 (`716.3`), then settles at y=225.5 with a shifted
  // fingerprint and remains on screen past CARD_REPLACE_MIN_AGE_SECONDS (3.5 s).
  counter.update(
    [card(208, "moya-slidein")],
    [killRow("もや", 208)],
    [],
    716.3,
    1,
  );
  counter.update(
    [card(208, "moya-slidein")],
    [killRow("もやし", 208)],
    [],
    716.4,
    1,
  );
  assertEquals(counter.events.length, 1);

  for (let i = 0; i < 42; i++) {
    const t = 716.5 + i * 0.1; // through 720.6 (age 4.3 s > 3.5 s)
    counter.update(
      [card(225.5, "moya-settled")],
      [killRow("もやし", 225.5)],
      [],
      t,
      1,
    );
  }

  assertEquals(counter.events.length, 1);
  assertEquals(counter.events[0].t, 716.3);

  // A genuinely new victim after 4.4 s still splits cleanly in-place.
  for (let i = 0; i < 5; i++) {
    counter.update(
      [card(225.5, "next-enemy")],
      [killRow("次の敵", 225.5)],
      [],
      720.8 + i * 0.1,
      1,
    );
  }
  assertEquals(counter.events.length, 2);
});

function blendFingerprints(
  a: CardFingerprint,
  b: CardFingerprint,
  weightB: number,
): CardFingerprint {
  const patch = new Float32Array(a.patch.length);
  const weightA = 1 - weightB;
  for (let i = 0; i < patch.length; i++) {
    patch[i] = a.patch[i] * weightA + b.patch[i] * weightB;
  }
  return { patch };
}

Deno.test("anchorFingerprint survives gradual box drift past 3.5 s and still allows real replacement", () => {
  const counter = new KillFeedCounter();
  const settled = makeFingerprint("yufuin-settled");
  const drifted = makeFingerprint("yufuin-drifted");
  // Two intermediate steps keep frame-to-frame NCC >= 0.8 so `track.fingerprint`
  // drifts away from `settled` onto `drifted`, while `anchorFingerprint` keeps `settled`.
  const mid1 = blendFingerprints(settled, drifted, 0.35);
  const mid2 = blendFingerprints(settled, drifted, 0.65);

  // M4 `789.2->793.6 ゆうふいん` pattern:
  for (let i = 0; i <= 34; i++) {
    const t = 789.2 + i * 0.1; // 789.2 .. 792.6
    counter.update(
      [{ y: 225, fingerprint: settled }],
      [killRow("う", 225)],
      [],
      t,
      1,
    );
  }
  assertEquals(counter.events.length, 1);

  // Gradual box drift through y=216 around t=792.7..793.4 (past age 3.5 s).
  counter.update(
    [{ y: 221, fingerprint: mid1 }],
    [killRow("うふん", 221)],
    [],
    792.7,
    1,
  );
  counter.update(
    [{ y: 218, fingerprint: mid2 }],
    [killRow("うふん", 218)],
    [],
    792.8,
    1,
  );
  for (let i = 0; i < 6; i++) {
    counter.update(
      [{ y: 216, fingerprint: drifted }],
      [killRow("うふん", 216)],
      [],
      792.9 + i * 0.1,
      1,
    );
  }

  // Snaps back to the original settled patch at age 4.3..4.8 s (> 3.5 s):
  // without `anchorFingerprint`, this would trigger an in-place SPLIT duplicate.
  for (let i = 0; i < 6; i++) {
    const t = 793.5 + i * 0.1;
    counter.update(
      [{ y: 226, fingerprint: settled }],
      [killRow("ゆうふいん", 226)],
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
    const t = 794.2 + i * 0.1;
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

Deno.test("young-track jitter never corrupts settled fingerprint across a later re-acquire gap (en1 282.6->286.2)", () => {
  const counter = new KillFeedCounter();

  // Confirmed toast at y=224.5.
  counter.update([card(224.5, "wata")], [killRow("た", 225)], [], 282.6, 1);
  counter.update([card(225, "wata")], [killRow("た", 225)], [], 282.7, 1);
  assertEquals(counter.events.length, 1);

  // Two frames of vertical jitter at y=214 while young must be held WITHOUT
  // overwriting the settled fingerprint or y anchor.
  counter.update([card(214, "wata-jitter")], [], [], 283.2, 1);
  counter.update([card(214, "wata-jitter")], [], [], 283.3, 1);

  // Detector misses cards for 2.9 s (rows only on upper slot), then the exact
  // same `wata` capsule reappears at y=225.5.
  for (let i = 0; i < 20; i++) {
    counter.update([], [killRow("upper", 162)], [], 283.5 + i * 0.1, 1);
  }
  counter.update([card(225.5, "wata")], [killRow("わ", 226)], [], 286.2, 1);
  counter.update([card(225.5, "wata")], [killRow("わた", 226)], [], 286.3, 1);

  assertEquals(counter.events.length, 1);
  assertEquals(counter.events[0].t, 282.6);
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
  // Then stabilizes back onto its settled patch through 4.5 s.
  for (let i = 0; i < 30; i++) {
    const t = 1474.2 + i * 0.1;
    counter.update(
      [card(225, "chi-init")],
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

Deno.test("singleton track re-acquires the same capsule after a 2.3 s occlusion gap (jp3 48.8->51.1)", () => {
  const counter = new KillFeedCounter();

  // Single detection at t=48.8, then detector misses frames for 2.3 s.
  counter.update([card(225.5, "jp3-kill")], [], [], 48.8, 1);
  assertEquals(counter.events.length, 0);

  for (let i = 1; i <= 22; i++) {
    counter.update([], [], [], 48.8 + i * 0.1, 1);
  }

  // Same physical capsule returns at 51.1 with kill OCR row: must re-acquire
  // and emit the real kill instead of being dropped.
  counter.update(
    [card(224, "jp3-kill")],
    [killRow("ん~まアウッ", 224)],
    [],
    51.1,
    1,
  );
  assertEquals(counter.events.length, 1);
  assertEquals(counter.events[0].t, 48.8);
  assertEquals(counter.events[0].victim, "ん~まアウッ");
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
