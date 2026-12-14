/**
 * The nominal unit contract.
 *
 * The runtime assertions prove the conversions; the `@ts-expect-error` block is
 * the part that matters — it is a *compile-time* test that the two clock types
 * and the two pixel axes cannot be mixed.  `deno task check` fails if any of
 * those lines ever type-checks, which is exactly how D2 (two clocks) and the
 * PR #167 `dx * frameHeight` axis mix would come back.
 */
import { assert, assertEquals } from "../../dev_deps.ts";
import {
  distancePx,
  frameSize,
  normDX,
  normDXToPx,
  normDY,
  normDYToPx,
  normX,
  normXToPx,
  normY,
  normYToPx,
  pctOfHeight,
  playfieldSec,
  plusSeconds,
  secondsBetween,
  wallSec,
} from "./domain_types.ts";
import { AssistEpisodeTracker } from "./assist_episodes.ts";
import { EnemyDeathGate } from "./enemy_death_gate.ts";
import { PlayfieldClock } from "./playfield_clock.ts";

const FRAME = frameSize(640, 360);

Deno.test("units: each normalised axis scales by its own frame dimension", () => {
  assertEquals(normXToPx(normX(0.5), FRAME.width), 320);
  assertEquals(normYToPx(normY(0.5), FRAME.height), 180);
  // 0.1 of the width is 64 px, of the height 36 px: the aspect is real.
  assertEquals(Math.round(normDXToPx(normDX(0.1), FRAME.width)), 64);
  assertEquals(Math.round(normDYToPx(normDY(0.1), FRAME.height)), 36);
  assertEquals(pctOfHeight(0.05, FRAME), 18);
});

Deno.test("units: distancePx scales each axis separately", () => {
  const a = { x: normX(0.5), y: normY(0.5) };
  // dx 0.1 = 64 px, dy 0.1 = 36 px, so the distance is not 12:9 of anything.
  const diagonal = distancePx(a, { x: normX(0.4), y: normY(0.4) }, FRAME);
  assertEquals(Math.round(diagonal), Math.round(Math.hypot(64, 36)));
  assertEquals(
    Math.round(distancePx(a, { x: normX(0.5), y: normY(0.3) }, FRAME)),
    72,
  );
  // A purely horizontal offset must not be scaled by the height.
  assertEquals(
    Math.round(distancePx(a, { x: normX(0.4), y: normY(0.5) }, FRAME)),
    64,
  );
});

Deno.test("units: clock arithmetic keeps the unit", () => {
  assertEquals(secondsBetween(playfieldSec(3.5), playfieldSec(1.5)), 2);
  assertEquals(plusSeconds(playfieldSec(1.5), 1.5), 3);
  assertEquals(secondsBetween(wallSec(10), wallSec(4)), 6);
});

Deno.test("units: the compiler rejects every cross-unit mix", () => {
  const tracker = new AssistEpisodeTracker();
  const gate = new EnemyDeathGate();
  const clock = new PlayfieldClock();

  // A `number` (i.e. `frame.t`) is not a `PlayfieldTimeSec`.
  // @ts-expect-error the analyzer clock must be mapped through PlayfieldClock.
  tracker.tick(10, [], FRAME);
  // @ts-expect-error the gate is a causal consumer: playfield time only.
  gate.updateSlots(wallSec(10), [true, true, true, true]);
  // @ts-expect-error a playfield instant is not interchangeable with a wall one.
  clock.at(playfieldSec(5));
  // @ts-expect-error toWall() answers in analyzer seconds, not playfield ones.
  clock.toWall(wallSec(5));

  // `x` is normalised by the width: scaling it by the height is the #167 bug.
  // @ts-expect-error normXToPx() needs the frame width, not its height.
  normXToPx(normX(0.5), FRAME.height);
  // @ts-expect-error normYToPx() needs the frame height, not its width.
  normYToPx(normY(0.5), FRAME.width);

  // Coordinates are not interchangeable between axes.
  // @ts-expect-error a vertical coordinate is not a horizontal one.
  const mixed: ReturnType<typeof normX> = normY(0.5);
  // @ts-expect-error a raw literal is not branded until it crosses a conversion.
  const raw: ReturnType<typeof normX> = 0.5;
  void mixed;
  void raw;
});

Deno.test("units: the brands are erased at runtime", () => {
  const value = playfieldSec(12.5);
  assertEquals(typeof value, "number");
  assertEquals(value + 0.5, 13);
  assert(Number.isFinite(value));
});
