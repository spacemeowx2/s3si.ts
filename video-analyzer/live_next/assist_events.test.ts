/**
 * The assist decision machine end to end: episodes, enemy deaths, the ±1.5 s
 * window, scene pauses and the conservation ledger.
 *
 * These tests drive the *production* machine through a `PlayfieldClock`, which
 * is the same pairing `pipeline.ts` wires up — there is no test-only copy of
 * the decision loop any more.
 */
import { assert, assertEquals } from "../../dev_deps.ts";
import { AssistEventMachine, type AssistScene } from "./assist_events.ts";
import type { MarkerDetection } from "./assist_episodes.ts";
import { frameSize, normX, normY, wallSec } from "./domain_types.ts";
import { PlayfieldClock } from "./playfield_clock.ts";

const MARKER_FRAME = frameSize(640, 360);
const ALIVE = [true, true, true, true];

function detection(x = 0.5, y = 0.5): MarkerDetection {
  return {
    label: "assist",
    score: 0.9,
    x: normX(x),
    y: normY(y),
    w: 0.05,
    h: 0.09,
  };
}

/** One recorded frame, exactly as the pipeline would offer it. */
type Step = {
  /** Analyzer clock (`frame.t`). */
  t: number;
  scene?: AssistScene;
  det?: MarkerDetection[];
  /** Top-HUD enemy alive flags; sticky in `run()`. */
  slots?: boolean[];
  /** Feed kills read on this frame (analyzer clock). */
  kills?: number[];
};

/**
 * Drive clock + machine the way `#stepAssists` does: one clock read, then one
 * unconditional tick.
 */
function run(steps: Step[]) {
  const clock = new PlayfieldClock();
  const machine = new AssistEventMachine();
  const assists: Array<{ wallT: number; deaths: number }> = [];
  let slots: boolean[] | null = ALIVE;
  for (const step of steps) {
    const wall = wallSec(step.t);
    const now = clock.at(wall);
    const scene = step.scene ?? "playfield";
    if (scene === "hidden") clock.pause(wall);
    else if (scene === "playfield") clock.resume(wall);
    if (step.slots) slots = step.slots;
    for (const kill of step.kills ?? []) {
      machine.consumeKill(clock.toPlayfield(wallSec(kill)));
    }
    const tick = machine.tick({
      now,
      scene,
      detections: step.det ?? [],
      slots: scene === "playfield" ? slots : null,
      frame: MARKER_FRAME,
    });
    for (const hit of tick.assists) {
      assists.push({ wallT: clock.toWall(hit.startP), deaths: hit.death.id });
    }
  }
  return { clock, machine, assists };
}

/** Frames at a fixed rate from `from` to `to`, inclusive. */
function frames(
  from: number,
  to: number,
  step: number,
  make: (t: number) => Omit<Step, "t">,
): Step[] {
  const out: Step[] = [];
  for (let t = from; t <= to + 1e-9; t = Math.round((t + step) * 1e6) / 1e6) {
    out.push({ t, ...make(t) });
  }
  return out;
}

/**
 * The two conservation laws.
 *
 * 1. Every episode that opened is reported, deduped, dropped as fixed HUD,
 *    dropped as weak, suppressed, or still open — nothing is swallowed.
 * 2. Every proposed marker is emitted, filtered or still waiting for its
 *    ±1.5 s window — no marker disappears between tracking and the gate.
 */
function assertConserved(machine: AssistEventMachine): void {
  const stats = machine.stats;
  const episodes = stats.episodes;
  assertEquals(
    episodes.opened,
    episodes.proposed + episodes.deduped + episodes.staticHud +
      episodes.weak + episodes.suppressed + stats.open,
  );
  assertEquals(
    episodes.proposed,
    stats.emitted + stats.filtered + stats.pending,
  );
  assertEquals(stats.emitted, machine.stats.emitted);
}

Deno.test("machine: a marker with no enemy death is filtered, not counted", () => {
  const { machine, assists } = run(frames(10, 14, 0.2, (t) => ({
    det: t >= 10.2 && t < 11.4 ? [detection()] : [],
  })));
  assertEquals(assists.length, 0);
  assertEquals(machine.stats.filtered, 1);
  assertConserved(machine);
});

Deno.test("machine: one death and one kill leave no assist", () => {
  const { machine, assists } = run(frames(10, 18, 0.2, (t) => ({
    det: t >= 10.2 && t < 11.4 ? [detection()] : [],
    slots: t >= 10.4 && t < 13 ? [false, true, true, true] : ALIVE,
    kills: t === 10.2 ? [10.2] : [],
  })));
  assertEquals(assists.length, 0);
  assertEquals(machine.stats.filtered, 1);
});

Deno.test("machine: two deaths back one kill and one marker", () => {
  const { machine, assists } = run(frames(10, 18, 0.2, (t) => ({
    det: t >= 10.2 && t < 11.4 ? [detection()] : [],
    slots: t >= 10.4 && t < 13.2 ? [false, false, true, true] : ALIVE,
    kills: t === 10.2 ? [10.2] : [],
  })));
  assertEquals(assists.length, 1);
  assertEquals(machine.stats.emitted, 1);
  assertConserved(machine);
});

Deno.test("machine: one flickering badge spends one enemy death", () => {
  // Two enemies die at 10.4 and no kill is read, so a split marker would have
  // two deaths to spend.  The per-badge anchor keeps it at one assist.
  const { machine, assists } = run(frames(10, 24, 0.2, (t) => ({
    det: (t >= 10.2 && t < 10.6) || (t >= 11.6 && t < 12.0)
      ? [detection()]
      : [],
    slots: t >= 10.4 ? [false, false, true, true] : ALIVE,
  })));
  assertEquals(assists.length, 1);
  assertEquals(machine.stats.episodes.deduped, 1);
  assertConserved(machine);
});

Deno.test("machine: a paused playfield does not age the badge (D2)", () => {
  // Badge at 30.0-30.2, the map opens at 30.4 for 3 s, and the enemy icon is
  // only readable again after the resume.  On one shared playfield clock the
  // death lands 0.2 s of playfield time after the badge's last hit and pairs; on
  // the old split clocks the episode was shifted by 3 s and the pairing missed.
  const steps: Step[] = [
    ...frames(30, 30.2, 0.2, () => ({ det: [detection()] })),
    ...frames(30.4, 33.2, 0.2, () => ({ scene: "hidden" as const })),
    ...frames(33.4, 36, 0.2, (t) => ({
      slots: t < 34.6 ? [false, true, true, true] : ALIVE,
    })),
  ];
  const { machine, assists } = run(steps);
  assertEquals(assists.length, 1);
  // The wire timestamp is the analyzer instant of the badge, not the resume.
  assertEquals(assists[0].wallT, 30);
  assertEquals(machine.stats.episodes.suppressed, 0);
  assertConserved(machine);
});

Deno.test("machine: an open map freezes instead of closing the badge", () => {
  const steps: Step[] = [
    ...frames(10, 10.2, 0.2, () => ({ det: [detection()] })),
    ...frames(10.4, 16.0, 0.2, () => ({ scene: "hidden" as const })),
    ...frames(16.2, 18, 0.2, (t) => ({
      det: t < 16.4 ? [detection()] : [],
      slots: t >= 16.4 ? [false, true, true, true] : ALIVE,
    })),
  ];
  const { machine, assists } = run(steps);
  // 6 s of wall time is 0.4 s of playfield time: the badge is still fresh.
  assertEquals(assists.length, 1);
  assertEquals(machine.stats.episodes.staticHud, 0);
});

Deno.test("machine: the result screen suppresses the open episodes", () => {
  const { machine, assists } = run([
    ...frames(10, 10.6, 0.2, () => ({ det: [detection()] })),
    ...frames(10.8, 12, 0.2, () => ({ scene: "ended" as const })),
  ]);
  assertEquals(assists.length, 0);
  assertEquals(machine.stats.episodes.suppressed, 1);
  assertConserved(machine);
});

Deno.test("machine: two badges close in time both count when two enemies die", () => {
  // 0.4 s apart at different positions.  A time-only "one assist per 1.5 s"
  // guard used to drop the second one; the per-marker dedupe anchor already
  // folds a *same-badge* flicker, so distinct badges must both count.
  const { machine, assists } = run(frames(10, 22, 0.2, (t) => ({
    det: (t >= 10.2 && t < 10.8)
      ? [detection(0.3)]
      : (t >= 10.6 && t < 11.2)
      ? [detection(0.7)]
      : [],
    slots: t >= 10.4 && t < 20 ? [false, false, true, true] : ALIVE,
  })));
  assertEquals(assists.length, 2);
  assertEquals(machine.stats.filtered, 0);
  assertConserved(machine);
});

Deno.test("machine: a kill read during a pause maps to the frozen instant", () => {
  // The feed row arrives while the map is open; `toPlayfield()` clamps it to
  // where the playfield clock stopped, so it still spends the death the icon
  // reported just before the pause instead of stealing a later one.
  const steps: Step[] = [
    ...frames(10, 10.2, 0.2, () => ({
      det: [detection()],
      slots: [false, true, true, true],
    })),
    ...frames(10.4, 12.4, 0.2, () => ({ scene: "hidden" as const })),
    ...frames(12.6, 16, 0.2, (t) => ({
      kills: t === 12.6 ? [11.4] : [],
      slots: ALIVE,
    })),
  ];
  const { machine, assists } = run(steps);
  // The kill spends the only death, so the marker has nothing left to explain.
  assertEquals(assists.length, 0);
  assertEquals(machine.stats.filtered, 1);
});

Deno.test("machine: a frame with no detection still closes the badge (D1)", () => {
  const { machine, assists } = run([
    { t: 9.8, slots: ALIVE },
    { t: 10, det: [detection()], slots: [false, true, true, true] },
    { t: 10.2, det: [detection()] },
    { t: 10.4 },
    { t: 10.6 },
    { t: 10.8 },
    { t: 11.0 },
    { t: 11.2 },
    { t: 11.4 },
    { t: 11.6 },
    { t: 11.8 },
  ]);
  assertEquals(assists.length, 1);
  assertEquals(machine.stats.episodes.proposed, 1);
  assertConserved(machine);
});

Deno.test("machine: a static HUD plate never becomes an assist", () => {
  const { machine, assists } = run(frames(10, 30, 0.2, () => ({
    det: [detection()],
    slots: ALIVE,
  })));
  assertEquals(assists.length, 0);
  assert(machine.stats.episodes.staticHud >= 1);
  assertConserved(machine);
});
