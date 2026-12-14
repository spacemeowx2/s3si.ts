/**
 * Conservation replay of the assist state machine over a recorded trace.
 *
 * `fixtures/assist_trace.json` is a deterministic frame-by-frame trace: marker
 * hits plus top-HUD enemy icon states, encoded directly, no video and no model.
 * The replay drives the *production* `AssistEventMachine` through a
 * `PlayfieldClock` exactly like `pipeline.ts` does, then asserts two things:
 *
 *   1. the scenario's expected end-to-end result (an assist for every real
 *      badge, nothing for the fixed HUD plate), and
 *   2. conservation — every episode that opened is emitted, filtered, deduped,
 *      dropped as static HUD, dropped as weak, suppressed, or still open, and
 *      every proposed marker is emitted, filtered or still pending.
 *
 * The counted output can therefore only change by changing the trace or the
 * state machine, and it can never change by silently swallowing an event: that
 * is the D1/D2/D3 class of bug this gate exists for.  It runs in `deno task
 * test` (so CI and `verify:static` both execute it) and in `verify:trace`.
 */
import { assert, assertEquals } from "../../dev_deps.ts";
import {
  AssistEventMachine,
  type AssistMachineStats,
  type AssistScene,
} from "./assist_events.ts";
import {
  frameSize,
  normX,
  normY,
  type PlayfieldTimeSec,
  secondsBetween,
  wallSec,
} from "./domain_types.ts";
import { PlayfieldClock } from "./playfield_clock.ts";

type TraceFrame = {
  t: number;
  scene?: AssistScene;
  slots?: boolean[];
  /** `[x, y, score]` per assist hit. */
  det?: number[][];
  repeat?: number;
};

type TraceScenario = {
  id: string;
  source: string;
  expect: {
    assists: number;
    deaths: number;
    opened: number;
    proposed: number;
    deduped: number;
    static_hud: number;
    weak: number;
    suppressed: number;
    filtered: number;
    open: number;
  };
  frames: TraceFrame[];
};

type Trace = {
  version: number;
  frame_seconds: number;
  drain_seconds: number;
  marker_frame: { width: number; height: number };
  scenarios: TraceScenario[];
};

const TRACE_URL = new URL("./fixtures/assist_trace.json", import.meta.url);
const RAW = JSON.parse(await Deno.readTextFile(TRACE_URL)) as Trace;
const DT = RAW.frame_seconds;
const FRAME = frameSize(RAW.marker_frame.width, RAW.marker_frame.height);

type RecordedFrame = {
  t: number;
  scene: AssistScene;
  slots: boolean[] | undefined;
  det: number[][];
};

/** Expand the run-length encoded trace into one entry per recorded frame. */
function expand(frames: TraceFrame[]): RecordedFrame[] {
  const out: RecordedFrame[] = [];
  for (const frame of frames) {
    const repeat = frame.repeat ?? 1;
    for (let i = 0; i < repeat; i++) {
      out.push({
        t: Math.round((frame.t + i * DT) * 1e6) / 1e6,
        scene: frame.scene ?? "playfield",
        slots: frame.slots,
        det: frame.det ?? [],
      });
    }
  }
  return out;
}

type ReplayResult = {
  assists: Array<{ wallT: number; startP: PlayfieldTimeSec }>;
  deaths: number;
  filtered: number;
  stats: AssistMachineStats;
  lastScene: AssistScene;
  lastSlots: boolean[] | null;
  lastT: number;
};

/**
 * Replay one scenario the way `LivePipeline.process()` drives it: one clock
 * read, one unconditional tick, and a quiet run-out so pending decisions close.
 */
function replay(scenario: TraceScenario): ReplayResult {
  const frames = expand(scenario.frames);
  // The trace must be a contiguous recording: a missing frame would silently
  // change every gap in the scenario.
  for (let i = 1; i < frames.length; i++) {
    assertEquals(
      Math.round((frames[i].t - frames[i - 1].t) * 1e6) / 1e6,
      DT,
      `${scenario.id}: frame ${i} at ${frames[i].t} is not contiguous`,
    );
  }
  const clock = new PlayfieldClock();
  const machine = new AssistEventMachine();
  const assists: Array<{ wallT: number; startP: PlayfieldTimeSec }> = [];
  let deaths = 0;
  let slots: boolean[] | null = null;
  let scene: AssistScene = "playfield";
  let lastT = frames[0].t;

  const step = (
    t: number,
    frameScene: AssistScene,
    det: number[][],
  ): void => {
    const wall = wallSec(t);
    const now = clock.at(wall);
    if (frameScene === "hidden") clock.pause(wall);
    else if (frameScene === "playfield") clock.resume(wall);
    const tick = machine.tick({
      now,
      scene: frameScene,
      detections: det.map(([x, y, score]) => ({
        label: "assist" as const,
        score,
        x: normX(x),
        y: normY(y),
        w: 0.05,
        h: 0.09,
      })),
      slots: frameScene === "playfield" ? slots : null,
      frame: FRAME,
    });
    deaths += tick.deaths.length;
    for (const hit of tick.assists) {
      assists.push({ wallT: clock.toWall(hit.startP), startP: hit.startP });
    }
  };

  for (const frame of frames) {
    if (frame.slots) slots = frame.slots;
    scene = frame.scene;
    step(frame.t, frame.scene, frame.det);
    lastT = frame.t;
  }

  // Quiet run-out: the recorder kept rolling after the last marked frame, so a
  // badge's ±1.5 s decision window is allowed to close.  Empty detections and
  // unchanged slots — no new evidence can appear here.
  const drained = machine.pendingCount === 0 ? 0 : Math.ceil(
    RAW.drain_seconds / DT,
  );
  for (let i = 1; i <= drained; i++) {
    step(Math.round((lastT + i * DT) * 1e6) / 1e6, scene, []);
  }
  assertEquals(
    machine.pendingCount,
    0,
    `${scenario.id}: ${machine.pendingCount} marker(s) never decided`,
  );

  return {
    assists,
    deaths,
    filtered: machine.stats.filtered,
    stats: machine.stats,
    lastScene: scene,
    lastSlots: slots,
    lastT,
  };
}

/** The two conservation laws, asserted for every scenario. */
function assertConserved(id: string, result: ReplayResult): void {
  const { episodes, open, emitted, filtered, pending } = result.stats;
  assertEquals(
    episodes.opened,
    episodes.proposed + episodes.deduped + episodes.staticHud +
      episodes.weak + episodes.suppressed + open,
    `${id}: episodes leaked out of the ledger`,
  );
  assertEquals(
    episodes.proposed,
    emitted + filtered + pending,
    `${id}: proposed markers leaked out of the ledger`,
  );
  assertEquals(emitted, result.assists.length, `${id}: emitted != assists`);
  assertEquals(filtered, result.filtered, `${id}: filtered mismatch`);
}

Deno.test("trace: the fixture is a contiguous, well-formed recording", () => {
  assertEquals(RAW.version, 1);
  assert(RAW.frame_seconds > 0);
  assert(DT <= 0.2, "the trace must sample at the analyzer marker rate");
  assertEquals(RAW.marker_frame.width, 640);
  assertEquals(RAW.marker_frame.height, 360);
  const ids = new Set(RAW.scenarios.map((scenario) => scenario.id));
  assertEquals(ids.size, RAW.scenarios.length, "scenario ids must be unique");
  // The six required failure modes, by id, so a scenario cannot be deleted.
  for (
    const id of [
      "plain-assist",
      "pause-then-assist",
      "long-badge",
      "interleaved-pair",
      "empty-frame-gaps",
      "static-hud",
    ]
  ) {
    assert(ids.has(id), `missing scenario ${id}`);
  }
});

for (const scenario of RAW.scenarios) {
  Deno.test(`trace conservation: ${scenario.id}`, () => {
    const result = replay(scenario);
    assertConserved(scenario.id, result);
    const { episodes, emitted, filtered, open } = result.stats;
    assertEquals(emitted, scenario.expect.assists, `${scenario.id}: assists`);
    assertEquals(
      result.deaths,
      scenario.expect.deaths,
      `${scenario.id}: deaths`,
    );
    assertEquals(
      episodes.opened,
      scenario.expect.opened,
      `${scenario.id}: opened`,
    );
    assertEquals(
      episodes.proposed,
      scenario.expect.proposed,
      `${scenario.id}: proposed`,
    );
    assertEquals(
      episodes.deduped,
      scenario.expect.deduped,
      `${scenario.id}: deduped`,
    );
    assertEquals(
      episodes.staticHud,
      scenario.expect.static_hud,
      `${scenario.id}: static_hud`,
    );
    assertEquals(episodes.weak, scenario.expect.weak, `${scenario.id}: weak`);
    assertEquals(
      episodes.suppressed,
      scenario.expect.suppressed,
      `${scenario.id}: suppressed`,
    );
    assertEquals(
      filtered,
      scenario.expect.filtered,
      `${scenario.id}: filtered`,
    );
    assertEquals(open, scenario.expect.open, `${scenario.id}: open`);
  });
}

Deno.test("trace: every emitted assist maps back inside its own scenario", () => {
  for (const scenario of RAW.scenarios) {
    const frames = expand(scenario.frames);
    const first = frames[0].t;
    const last = frames[frames.length - 1].t;
    for (const assist of replay(scenario).assists) {
      assert(
        assist.wallT >= first && assist.wallT <= last + DT,
        `${scenario.id}: assist at ${assist.wallT} is outside the recording`,
      );
    }
  }
});

Deno.test("trace: a pause never moves an assist off its analyzer instant", () => {
  // D2's wire-level contract: the badge's `t` is the instant it was seen, not
  // the instant the map closed.
  const scenario = RAW.scenarios.find((s) => s.id === "pause-then-assist")!;
  const result = replay(scenario);
  assertEquals(result.assists.length, 1);
  assertEquals(result.assists[0].wallT, 20.4);
  assertEquals(
    secondsBetween(result.assists[0].startP, result.assists[0].startP),
    0,
  );
});

Deno.test("trace: the total across scenarios is conserved", () => {
  let assists = 0;
  let opened = 0;
  let accounted = 0;
  let filtered = 0;
  let deaths = 0;
  for (const scenario of RAW.scenarios) {
    const result = replay(scenario);
    const { episodes, open, emitted, pending } = result.stats;
    assists += emitted;
    deaths += result.deaths;
    opened += episodes.opened;
    accounted += episodes.proposed + episodes.deduped + episodes.staticHud +
      episodes.weak + episodes.suppressed + open;
    filtered += result.filtered;
    assertEquals(pending, 0);
  }
  assertEquals(opened, accounted);
  const expected = RAW.scenarios.reduce((sum, s) => sum + s.expect.assists, 0);
  assertEquals(assists, expected);
  assertEquals(
    deaths,
    RAW.scenarios.reduce((sum, s) => sum + s.expect.deaths, 0),
  );
  // 7 real badges over 6 scenarios, 7 deaths, 1 static HUD plate rejected.
  assertEquals(assists, 7);
  assertEquals(filtered, 0);
});
