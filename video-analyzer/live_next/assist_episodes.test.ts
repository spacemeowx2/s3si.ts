/**
 * Marker episodes: tracking, gap closing, fixed-HUD rejection, per-marker
 * dedupe.
 *
 * Every test here also checks the tracker's conservation ledger: an episode
 * that opened must end up reported, deduped, dropped as fixed HUD, dropped as
 * weak, suppressed, or still open.  A silent swallow is exactly the class of bug
 * this module exists to prevent.
 */
import { assert, assertEquals } from "../../dev_deps.ts";
import {
  type AssistEpisode,
  AssistEpisodeTracker,
  type EpisodeTrackerStats,
  type MarkerDetection,
} from "./assist_episodes.ts";
import {
  frameSize,
  normX,
  normY,
  playfieldSec,
  type PlayfieldTimeSec,
} from "./domain_types.ts";

const MARKER_FRAME = frameSize(640, 360);

function detection(
  partial: Omit<Partial<MarkerDetection>, "x" | "y"> & {
    x?: number;
    y?: number;
  } = {},
): MarkerDetection {
  const { x, y, ...rest } = partial;
  return {
    label: "assist",
    score: 0.9,
    w: 0.05,
    h: 0.09,
    ...rest,
    x: normX(x ?? 0.5),
    y: normY(y ?? 0.5),
  };
}

function tick(
  tracker: AssistEpisodeTracker,
  t: number,
  detections: MarkerDetection[] = [],
): AssistEpisode[] {
  return tracker.tick(playfieldSec(t), detections, MARKER_FRAME);
}

/** Every opened episode is accounted for, and nothing is counted twice. */
function assertConserved(tracker: AssistEpisodeTracker): EpisodeTrackerStats {
  const stats = tracker.stats;
  assertEquals(
    stats.opened,
    stats.proposed + stats.deduped + stats.staticHud + stats.weak +
      stats.suppressed + tracker.openCount,
  );
  return stats;
}

Deno.test("episodes: one marker over four frames is one episode", () => {
  const tracker = new AssistEpisodeTracker();
  const out: AssistEpisode[] = [];
  for (let i = 0; i < 4; i++) {
    out.push(...tick(tracker, 10 + i * 0.2, [detection()]));
  }
  out.push(...tick(tracker, 11.8));
  assertEquals(out.length, 1);
  assertEquals(out[0].votes, 4);
  assertEquals(out[0].startP, playfieldSec(10));
  assertEquals(out[0].endP, playfieldSec(10.6));
  const stats = assertConserved(tracker);
  assertEquals(stats.proposed, 1);
});

Deno.test("episodes: a badge that never leaves is fixed HUD", () => {
  const tracker = new AssistEpisodeTracker();
  const out: AssistEpisode[] = [];
  for (let i = 0; i < 40; i++) {
    out.push(...tick(tracker, 20 + i * 0.2, [detection()]));
  }
  assertEquals(out.length, 0);
  const stats = assertConserved(tracker);
  assertEquals(stats.proposed, 0);
  assert(stats.staticHud >= 1);
});

Deno.test("episodes: a badge visible for 2 s is an assist, not fixed UI", () => {
  // The emit happens one `maxGap` after the last hit, and the old age check ran
  // from "now", so any marker that lived >= maxAge - maxGap (3.0 - 1.0 = 2.0 s)
  // was dropped as fixed UI (D3).  en1's third badge lived exactly 2.0 s.
  const tracker = new AssistEpisodeTracker();
  const out: AssistEpisode[] = [];
  for (let i = 0; i <= 10; i++) {
    out.push(...tick(tracker, 10 + i * 0.2, [detection()]));
  }
  out.push(...tick(tracker, 13.2));
  assertEquals(out.length, 1);
  assertEquals(out[0].votes, 11);
  assertEquals(assertConserved(tracker).staticHud, 0);
});

Deno.test("episodes: a 5 s badge still emits, only > staticHud is HUD", () => {
  // The static-HUD threshold is 6 s, deliberately far above any real badge, so
  // a slow fade cannot be mistaken for the objective plate.
  const tracker = new AssistEpisodeTracker();
  const out: AssistEpisode[] = [];
  for (let i = 0; i <= 25; i++) {
    out.push(...tick(tracker, 10 + i * 0.2, [detection()]));
  }
  out.push(...tick(tracker, 16.4));
  assertEquals(out.length, 1);
  assertEquals(assertConserved(tracker).staticHud, 0);
});

Deno.test("episodes: velocity prediction links a fast pan", () => {
  // The marker accelerates: 40 px, 40 px, 55 px, then 63 px per frame at 360p.
  // The last step is outside the 58 px still radius, so only the learned
  // velocity can link it (prediction residual ~20 px).
  const tracker = new AssistEpisodeTracker();
  const xs = [0.3, 0.411, 0.522, 0.675, 0.85];
  const out: AssistEpisode[] = [];
  for (let i = 0; i < xs.length; i++) {
    out.push(...tick(tracker, 10 + i * 0.2, [detection({ x: xs[i] })]));
  }
  out.push(...tick(tracker, 12.0));
  assertEquals(out.length, 1);
  assertEquals(out[0].votes, 5);
});

Deno.test("episodes: a badge re-detected after a dropout is one event", () => {
  // Two hits, a 1.2 s detection dropout (> maxGap 1.0 s) and two more hits at
  // the same spot.  The second burst used to start a second episode, clear
  // minVotes and spend a second enemy death.
  const tracker = new AssistEpisodeTracker();
  const out: AssistEpisode[] = [];
  for (const t of [10, 10.2]) out.push(...tick(tracker, t, [detection()]));
  out.push(...tick(tracker, 11.4));
  assertEquals(out.length, 1);
  for (const t of [11.6, 11.8]) out.push(...tick(tracker, t, [detection()]));
  out.push(...tick(tracker, 13.0));
  assertEquals(out.length, 1);
  assertEquals(tracker.deduped, 1);
  assertConserved(tracker);
});

Deno.test("episodes: a second badge elsewhere still reports", () => {
  const tracker = new AssistEpisodeTracker();
  const out: AssistEpisode[] = [];
  for (const t of [10, 10.2]) out.push(...tick(tracker, t, [detection()]));
  out.push(...tick(tracker, 11.4));
  for (const t of [11.6, 11.8]) {
    out.push(...tick(tracker, t, [detection({ x: 0.2 })]));
  }
  out.push(...tick(tracker, 13.0));
  assertEquals(out.length, 2);
  assertEquals(tracker.deduped, 0);
});

Deno.test("episodes: two interleaved badges each keep their own anchor", () => {
  // Badge A alone in the frame, then both A and B, then both flicker and come
  // back.  A single `#lastEmit` anchor was overwritten by B, so A's return was
  // reported as a second assist (and B's return was then compared against A).
  const tracker = new AssistEpisodeTracker();
  const both = [detection({ x: 0.3 }), detection({ x: 0.7 })];
  const out: AssistEpisode[] = [];
  for (const t of [10, 10.2]) out.push(...tick(tracker, t, both));
  out.push(...tick(tracker, 11.4));
  assertEquals(out.length, 2);
  for (const t of [11.6, 11.8]) out.push(...tick(tracker, t, both));
  out.push(...tick(tracker, 13.0));
  assertEquals(out.length, 2);
  assertEquals(tracker.deduped, 2);
  assertConserved(tracker);
});

Deno.test("episodes: the horizontal dedupe radius uses the frame width", () => {
  // `x` is normalised by width, so a 0.035 dx is 22.4 px on a 640x360 frame and
  // 12.6 px if it were scaled by the height.  The 18 px radius must not fold
  // this badge: scaling x by `frameHeight` used to widen it to 1.78x.
  const tracker = new AssistEpisodeTracker();
  const out: AssistEpisode[] = [];
  for (const t of [10, 10.2]) out.push(...tick(tracker, t, [detection()]));
  out.push(...tick(tracker, 11.4));
  for (const t of [11.6, 11.8]) {
    out.push(...tick(tracker, t, [detection({ x: 0.5 + 0.035 })]));
  }
  out.push(...tick(tracker, 13.0));
  assertEquals(out.length, 2);
  assertEquals(tracker.deduped, 0);
  // A vertical offset of the same normalised size is inside the radius, so the
  // fold still works and the fix only touched the horizontal axis.
  const vertical = new AssistEpisodeTracker();
  const vout: AssistEpisode[] = [];
  for (const t of [10, 10.2]) vout.push(...tick(vertical, t, [detection()]));
  vout.push(...tick(vertical, 11.4));
  for (const t of [11.6, 11.8]) {
    vout.push(...tick(vertical, t, [detection({ y: 0.5 + 0.035 })]));
  }
  vout.push(...tick(vertical, 13.0));
  assertEquals(vout.length, 1);
  assertEquals(vertical.deduped, 1);
});

Deno.test("episodes: the same badge outside the dedupe window reports", () => {
  const tracker = new AssistEpisodeTracker();
  const out: AssistEpisode[] = [];
  for (const t of [10, 10.2]) out.push(...tick(tracker, t, [detection()]));
  out.push(...tick(tracker, 11.4));
  // 2.4 s after the first marker ended: a fresh assist, not a flicker.
  for (const t of [12.6, 12.8]) out.push(...tick(tracker, t, [detection()]));
  out.push(...tick(tracker, 14.0));
  assertEquals(out.length, 2);
  assertEquals(tracker.deduped, 0);
});

Deno.test("episodes: dedupeWindowSeconds 0 restores one event per burst", () => {
  const tracker = new AssistEpisodeTracker({ dedupeWindowSeconds: 0 });
  const out: AssistEpisode[] = [];
  for (const t of [10, 10.2]) out.push(...tick(tracker, t, [detection()]));
  out.push(...tick(tracker, 11.4));
  for (const t of [11.6, 11.8]) out.push(...tick(tracker, t, [detection()]));
  out.push(...tick(tracker, 13.0));
  assertEquals(out.length, 2);
  assertEquals(tracker.deduped, 0);
});

Deno.test("episodes: reset forgets the dedupe anchor", () => {
  const tracker = new AssistEpisodeTracker();
  for (const t of [10, 10.2]) tick(tracker, t, [detection()]);
  tick(tracker, 11.4);
  tracker.reset();
  const out: AssistEpisode[] = [];
  for (const t of [11.6, 11.8]) out.push(...tick(tracker, t, [detection()]));
  out.push(...tick(tracker, 13.0));
  assertEquals(out.length, 1);
  assertEquals(tracker.deduped, 0);
  assertEquals(assertConserved(tracker).opened, 1);
});

Deno.test("episodes: a single hit closing is weak, not an event", () => {
  const tracker = new AssistEpisodeTracker();
  const out: AssistEpisode[] = [];
  out.push(...tick(tracker, 10, [detection()]));
  out.push(...tick(tracker, 12.0));
  assertEquals(out.length, 0);
  assertEquals(assertConserved(tracker).weak, 1);
});

Deno.test("episodes: suppress accounts for the open episodes it drops", () => {
  const tracker = new AssistEpisodeTracker();
  tick(tracker, 10, [detection()]);
  tick(tracker, 10.2, [detection()]);
  assertEquals(tracker.suppress(), 1);
  const stats = assertConserved(tracker);
  assertEquals(stats.suppressed, 1);
  assertEquals(tracker.openCount, 0);
});

Deno.test("episodes: tick without detections still advances and closes", () => {
  // D1 in the smallest possible shape: the only way to close an episode is a
  // tick that carries no detection.
  const tracker = new AssistEpisodeTracker();
  tick(tracker, 10, [detection()]);
  tick(tracker, 10.2, [detection()]);
  const out: AssistEpisode[] = [];
  for (const t of [10.4, 10.6, 10.8, 11.0, 11.2, 11.4]) {
    out.push(...tick(tracker, t));
  }
  assertEquals(out.length, 1);
});

Deno.test("episodes: playfield time freezes the badge instead of ageing it", () => {
  // The tracker has no pause API any more: it is only ever handed playfield
  // time, so a frozen clock is the whole mechanism.  A 3 s map opened 0.2 s
  // into a badge must not close or age it.
  const tracker = new AssistEpisodeTracker();
  tick(tracker, 10, [detection()]);
  tick(tracker, 10.2, [detection()]);
  const frozen: PlayfieldTimeSec = playfieldSec(10.2);
  for (let i = 0; i < 15; i++) tick(tracker, frozen);
  assertEquals(tracker.openCount, 1);
  tick(tracker, 10.4, [detection()]);
  const out: AssistEpisode[] = [];
  out.push(...tick(tracker, 11.6));
  assertEquals(out.length, 1);
  assertEquals(out[0].endP, playfieldSec(10.4));
});

Deno.test("episodes: a rapid pan, including a corner turn, keeps one moving badge", () => {
  for (
    const path of [
      [.46, .47, .64, .82, .84].map((y) => [.5, y]),
      [[.099, .662], [.231, .915], [.847, .914], [.953, .715]],
      [[.335, .424], [.227, .50], [.092, .721], [.407, .916], [.952, .843]],
    ]
  ) {
    const tracker = new AssistEpisodeTracker();
    path.forEach(([x, y], i) => tick(tracker, i * .2, [detection({ x, y })]));
    assertEquals(tick(tracker, 3).map((e) => e.votes), [path.length]);
    assertConserved(tracker);
  }
});

Deno.test("episodes: two moving markers keep distinct tracks independent of detection order", () => {
  for (const [a, b] of [[[.2, .48], [.39, .7]], [[.4, .52], [.44, .56]]]) {
    for (const order of [b, b.slice().reverse()]) {
      const tracker = new AssistEpisodeTracker();
      tick(tracker, 0, a.map((x) => detection({ x })));
      tick(tracker, .2, order.map((x) => detection({ x })));
      assertEquals(tick(tracker, 2).map((e) => e.votes), [2, 2]);
      assertConserved(tracker);
    }
  }
});

Deno.test("episodes: a jump between stationary badges or unrelated weak votes is not a pan", () => {
  const tracker = new AssistEpisodeTracker();
  [.4, .4, .99, .99].forEach((x, i) =>
    tick(tracker, i * .2, [detection({ x })])
  );
  assertEquals(tick(tracker, 2).length, 2);
  assertConserved(tracker);
  for (const [x, y, a, b] of [[.767, .36, .953, .789], [.4, .5, .64, .5]]) {
    const tr = new AssistEpisodeTracker();
    tick(tr, 0, [detection({ x, y })]);
    tick(tr, .2, [detection({ x: a, y: b })]);
    assertEquals(tick(tr, 2).length, 0);
    assertConserved(tr);
  }
  const restricted = new AssistEpisodeTracker({ linkDistancePct: .001 });
  tick(restricted, 0, [detection({ x: .1, y: .7 })]);
  tick(restricted, .2, [detection({ x: .25, y: .91 })]);
  assertEquals(tick(restricted, 2).length, 0);
  assertConserved(restricted);
});

Deno.test("episodes: a turn preserves a moving badge across two missed samples", () => {
  const tracker = new AssistEpisodeTracker();
  for (
    const [t, x, y] of [[0, .56, .31], [.2, .47, .43], [.8, .34, .27], [
      1.2,
      .42,
      .18,
    ]]
  ) {
    tick(tracker, t, [detection({ x, y, w: .026, h: .045 })]);
  }
  assertEquals(tick(tracker, 2.3).map((e) => e.votes), [4]);
  assertConserved(tracker);
});

Deno.test("episodes: accelerating toward the screen edge can preserve vertical motion", () => {
  const tracker = new AssistEpisodeTracker();
  // Establish velocity before the turn, then move by more than 30% in x.
  const points = [[.52, .92], [.48, .92], [.60, .80], [.917, .78], [.952, .82]];
  for (const [i, [x, y]] of points.entries()) {
    tick(tracker, i * .2, [detection({ x, y, w: .029, h: .05 })]);
  }
  assertEquals(tick(tracker, 2).map((e) => e.votes), [5]);
  assertConserved(tracker);
});

Deno.test("episodes: no motion, reversed motion or an implausible jump cannot bridge badges", () => {
  for (
    const [a, b, c, dt] of [[.4, .4, .65, .6], [.3, .4, .21, .6], [
      .38,
      .48,
      .92,
      .2,
    ]]
  ) {
    const tracker = new AssistEpisodeTracker();
    for (const [t, x] of [[0, a], [.2, b], [.2 + dt, c], [.4 + dt, c]]) {
      tick(tracker, t, [detection({ x, w: .029, h: .05 })]);
    }
    assertEquals(tick(tracker, 2.2).map((e) => e.votes), [2, 2]);
    assertConserved(tracker);
  }
});
