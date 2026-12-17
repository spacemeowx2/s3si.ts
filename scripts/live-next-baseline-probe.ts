/**
 * Baseline probe for the kernel workbench.
 *
 * Runs *inside* a git worktree of the PR's base ref (which may predate
 * `kernel/`) and answers two questions in JSON:
 *
 *   1. what state chart did that code implement?
 *   2. what events does its recognition path emit over the same
 *      `FrameObservation` frames?
 *
 * The probe is deliberately standalone: it dynamic-imports the baseline's own
 * `temporal.ts` / `assist_events.ts` / `playfield_clock.ts` by absolute URL, so
 * "baseline" means the old code, not the old numbers re-typed here.  When the
 * base has a `kernel/`, it imports that graph directly.
 *
 * Usage (called by `scripts/live-next-evidence.ts` / `kernel_replay.ts`):
 *
 *   deno run -A scripts/live-next-baseline-probe.ts \
 *     --root <worktree> --frames <frames.json> --json
 */
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

type FramesFile = {
  scenarios: Array<{ id: string; frames: unknown[] }>;
};

type ProbeArgs = {
  root: string;
  frames?: string;
  json: boolean;
};

function parseArgs(argv: string[]): ProbeArgs {
  const args: ProbeArgs = { root: "", json: false };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--root":
        args.root = argv[++i];
        break;
      case "--frames":
        args.frames = argv[++i];
        break;
      case "--json":
        args.json = true;
        break;
      case "--help":
      case "-h":
        console.log(
          "usage: live-next-baseline-probe.ts --root <worktree> [--frames frames.json] [--json]",
        );
        Deno.exit(0);
        break;
      default:
        throw new Error(`unknown option ${argv[i]}`);
    }
  }
  if (!args.root) throw new Error("--root is required");
  return args;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

const CONSTANT_FILES: Record<string, string[]> = {
  sessionConfirmFrames: ["temporal.ts", "SESSION_CONFIRM_FRAMES"],
  sessionReleaseFrames: ["temporal.ts", "SESSION_RELEASE_FRAMES"],
  sessionLossSeconds: ["temporal.ts", "SESSION_LOSS_SECONDS"],
  deathConfirmFrames: ["temporal.ts", "DEATH_CONFIRM_FRAMES"],
  deathReleaseFrames: ["temporal.ts", "DEATH_RELEASE_FRAMES"],
  deathRespawnGoneFrames: ["temporal.ts", "DEATH_RESPAWN_GONE_FRAMES"],
  deathNewBannerFrames: ["temporal.ts", "DEATH_NEW_BANNER_FRAMES"],
  deathMaxSeconds: ["temporal.ts", "DEATH_MAX_SECONDS"],
  minDeathStartIntervalSeconds: [
    "temporal.ts",
    "MIN_DEATH_START_INTERVAL_SECONDS",
  ],
  cardMinFrames: ["kill_feed.ts", "CARD_MIN_FRAMES"],
  cardReleaseSeconds: ["kill_feed.ts", "CARD_RELEASE_SECONDS"],
  cardSlotContinuitySeconds: ["kill_feed.ts", "CARD_SLOT_CONTINUITY_SECONDS"],
  cardMaxLifetimeSeconds: ["kill_feed.ts", "CARD_MAX_LIFETIME_SECONDS"],
  cardCapsuleSimilarity: ["kill_feed.ts", "CARD_CAPSULE_SIMILARITY"],
  cardReplaceMinAgeSeconds: ["kill_feed.ts", "CARD_REPLACE_MIN_AGE_SECONDS"],
  cardReplaceConfirm: ["kill_feed.ts", "CARD_REPLACE_CONFIRM"],
  episodeMaxGapSeconds: ["assist_episodes.ts", "EPISODE_MAX_GAP_SECONDS"],
  episodeStaticHudSeconds: ["assist_episodes.ts", "EPISODE_STATIC_HUD_SECONDS"],
  episodeDedupeSeconds: ["assist_episodes.ts", "EPISODE_DEDUPE_SECONDS"],
  episodeDedupeRadiusPct: ["assist_episodes.ts", "EPISODE_DEDUPE_RADIUS_PCT"],
  episodeLinkDistancePct: ["assist_episodes.ts", "EPISODE_LINK_DISTANCE_PCT"],
  enemyDeathRetainSeconds: [
    "enemy_death_gate.ts",
    "ENEMY_DEATH_RETAIN_SECONDS",
  ],
  enemyDeathPairSeconds: ["enemy_death_gate.ts", "ENEMY_DEATH_PAIR_SECONDS"],
  enemyDeathFlickerSeconds: [
    "enemy_death_gate.ts",
    "ENEMY_DEATH_FLICKER_SECONDS",
  ],
  l2WindowSeconds: ["two_stage_gate.ts", "L2_DEFAULT_WINDOW_SECONDS"],
  l2MaxWindows: ["two_stage_gate.ts", "L2_DEFAULT_MAX_WINDOWS"],
};

/** Read `const NAME = 1.5` (or `= OTHER_CONST`) from baseline source. */
function readConstants(
  sources: Map<string, string>,
): Record<string, number> {
  const env = new Map<string, number>();
  const pending: Array<[string, string, string]> = [];
  for (const [key, [file, name]] of Object.entries(CONSTANT_FILES)) {
    const source = sources.get(file);
    if (!source) continue;
    const match = new RegExp(
      `(?:export\\s+)?const\\s+${name}\\s*(?::[^=]+)?=\\s*(-?[\\w.]+)`,
    ).exec(source);
    if (!match) continue;
    const token = match[1];
    const numeric = Number(token);
    if (Number.isFinite(numeric)) env.set(key, numeric);
    else pending.push([key, token, file]);
  }
  // Resolve one level of aliases (CARD_SLOT_CONTINUITY_SECONDS = CARD_RELEASE_SECONDS).
  for (const [key, token] of pending) {
    const alias = Object.entries(CONSTANT_FILES).find(([, [, name]]) =>
      name === token
    );
    if (alias && env.has(alias[0])) env.set(key, env.get(alias[0])!);
  }
  return Object.fromEntries(env);
}

async function loadGraph(root: string): Promise<unknown> {
  const liveNext = join(root, "video-analyzer", "live_next");
  const kernelGraph = join(liveNext, "kernel", "graph.ts");
  if (await exists(kernelGraph)) {
    const module = await import(pathToFileURL(kernelGraph).href) as {
      KERNEL_STATE_GRAPH?: unknown;
      buildKernelStateGraph?: () => unknown;
    };
    return module.KERNEL_STATE_GRAPH ?? module.buildKernelStateGraph?.() ??
      null;
  }
  // No kernel in the baseline: read its constants and run them through the
  // shared edge table so a threshold change is still visible.
  const sources = new Map<string, string>();
  for (
    const file of new Set(Object.values(CONSTANT_FILES).map(([name]) => name))
  ) {
    if (await exists(join(liveNext, file))) {
      sources.set(file, await Deno.readTextFile(join(liveNext, file)));
    }
  }
  const parsed = readConstants(sources);
  const graphModule = await import(
    pathToFileURL(
      join(
        import.meta.dirname!,
        "..",
        "video-analyzer",
        "live_next",
        "kernel",
        "graph.ts",
      ),
    )
      .href
  ) as {
    CURRENT_THRESHOLDS: Record<string, number>;
    buildStateGraphFromThresholds: (
      thresholds: Record<string, number>,
    ) => unknown;
  };
  const merged = { ...graphModule.CURRENT_THRESHOLDS, ...parsed };
  return graphModule.buildStateGraphFromThresholds(merged);
}

type StepLike = {
  type: string;
  t: number;
  session_id?: number | null;
  episode_id?: number;
  marker?: string;
  victim?: string | null;
  confidence?: number;
  duration?: number;
  posterior?: number;
};

type TickLike = {
  assists: Array<{
    startP: number;
    endP: number;
    x: number;
    y: number;
    votes: number;
    confidence: number;
    death: { id: number; slot: number | null };
  }>;
  deaths: Array<{ id: number; slot: number | null; t: number }>;
  gateActive: boolean;
};

type ReplayResult = {
  trace: string;
  frames: number;
  version?: number;
  kind?: string;
  events: Array<{
    type: string;
    t: number;
    emittedAt: number;
    key: string;
    detail?: Record<string, string | number | boolean | null>;
  }>;
  transitions?: unknown[];
  track: Array<{
    t: number;
    screen: string;
    scene: string;
    playfield: number;
    session: boolean;
  }>;
  final: {
    screen: string;
    scene: string;
    playfield: number;
    assist_pending: number;
    [key: string]: unknown;
  };
  counters: {
    sessions: number;
    kills: number;
    deaths: number;
    assists: number;
    enemy_deaths: number;
  };
  timing: { ms: number; msPerFrame: number; framesPerSecond: number };
  legacy: boolean;
};

function keyOf(event: StepLike): string | null {
  switch (event.type) {
    case "session_start":
      return `session_start:${event.session_id ?? 0}`;
    case "session_end":
      return `session_end:${event.session_id ?? 0}`;
    case "death_start":
      return `death_start:${event.episode_id ?? 0}`;
    case "death_end":
      return `death_end:${event.episode_id ?? 0}`;
    case "kill_feed":
      return event.marker === "kill"
        ? `kill:${event.marker}:${event.victim ?? "?"}`
        : null;
  }
  return null;
}

/**
 * Replay through the baseline's own `kernel/` + `replay.ts` when it ships
 * them.  This is the same engine that produces the current result (including
 * `clock_pause` / `clock_resume` events), so the diff only reports real
 * behaviour changes instead of legacy-vs-kernel noise.
 */
async function kernelReplay(
  root: string,
  scenarioId: string,
  inputFrames: unknown[],
): Promise<ReplayResult | null> {
  const liveNext = join(root, "video-analyzer", "live_next");
  const replayPath = join(liveNext, "replay.ts");
  const kernelPath = join(liveNext, "kernel", "kernel.ts");
  if (!(await exists(replayPath)) || !(await exists(kernelPath))) {
    return null;
  }
  const module = await import(pathToFileURL(replayPath).href) as {
    replayFrames?: (
      frames: readonly unknown[],
      traceName: string,
      options?: unknown,
    ) =>
      & Omit<ReplayResult, "legacy">
      & Partial<Pick<ReplayResult, "trace" | "frames">>;
  };
  if (typeof module.replayFrames !== "function") return null;
  const result = module.replayFrames(inputFrames, scenarioId);
  return {
    ...result,
    trace: result.trace ?? scenarioId,
    frames: result.frames ?? inputFrames.length,
    legacy: false,
  };
}

async function legacyReplay(
  root: string,
  scenarioId: string,
  inputFrames: unknown[],
): Promise<ReplayResult | null> {
  const liveNext = join(root, "video-analyzer", "live_next");
  const required = [
    "assist_events.ts",
    "playfield_clock.ts",
    "domain_types.ts",
    "temporal.ts",
  ];
  for (const file of required) {
    if (!(await exists(join(liveNext, file)))) return null;
  }
  const assistModule = await import(
    pathToFileURL(join(liveNext, "assist_events.ts")).href
  ) as {
    AssistEventMachine: new (options?: unknown) => {
      tick(input: unknown): TickLike;
      consumeKill(t: unknown): unknown;
      reset(): void;
      stats: { pending: number };
    };
  };
  const clockModule = await import(
    pathToFileURL(join(liveNext, "playfield_clock.ts")).href
  ) as { PlayfieldClock: new () => ClockLike };
  const domain = await import(
    pathToFileURL(join(liveNext, "domain_types.ts")).href
  ) as {
    wallSec: (value: number) => number;
    normX: (value: number) => number;
    normY: (value: number) => number;
    frameSize: (width: number, height: number) => unknown;
  };
  const temporal = await import(
    pathToFileURL(join(liveNext, "temporal.ts")).href
  ) as {
    OnlineFusion: new (options?: unknown) => FusionLike;
  };
  const stageModule = await exists(join(liveNext, "two_stage_gate.ts"))
    ? await import(pathToFileURL(join(liveNext, "two_stage_gate.ts")).href) as {
      TwoStageGate: new (options?: unknown) => StageLike;
    }
    : null;

  const clock = new clockModule.PlayfieldClock();
  const machine = new assistModule.AssistEventMachine();
  const fusion = new temporal.OnlineFusion({ maxFrames: 64 });
  const stage = stageModule ? new stageModule.TwoStageGate() : null;
  const events: ReplayResult["events"] = [];
  let kills = 0;
  let deaths = 0;
  let assists = 0;
  let enemyDeaths = 0;
  let sessions = 0;
  let screen = "idle";
  let lastT = 0;
  const track: ReplayResult["track"] = [];
  const trackStride = Math.max(1, Math.ceil((inputFrames.length || 1) / 2000));
  const started = performance.now();

  for (let index = 0; index < inputFrames.length; index++) {
    const raw = inputFrames[index];
    const frame = raw as {
      t: number;
      screen: {
        active: boolean;
        scene?: string;
        map_open: boolean | null;
        hud: boolean | null;
        menu: boolean | null;
        finish_banner: boolean | null;
        result_screen: boolean | null;
      };
      timer: unknown;
      death_banner: boolean | null;
      respawn: unknown;
      feed: {
        observed: boolean;
        cards: Array<{ y: number; fingerprint: number[] }>;
        rows: Array<Record<string, unknown>>;
      };
      assists: Array<{
        label: string;
        score: number;
        x: number;
        y: number;
        w: number;
        h: number;
      }>;
      assistEvaluated?: boolean;
      markers: { width: number; height: number };
      enemy: { slots: boolean[] | null };
    };
    const t = Math.max(frame.t, lastT);
    lastT = t;
    const fusionResult = fusion.step({
      t,
      map: frame.screen.map_open,
      hud: frame.screen.hud,
      menu: frame.screen.menu,
      finish_banner: frame.screen.finish_banner,
      result_screen: frame.screen.result_screen,
      timer: frame.timer,
      death_banner: frame.death_banner,
      respawn: frame.respawn,
      feed: frame.feed.rows.length
        ? frame.feed.rows[frame.feed.rows.length - 1]
        : null,
      feedRows: frame.feed.rows,
      feedCards: frame.feed.cards.map((card) => ({
        y: card.y,
        fingerprint: { patch: Float32Array.from(card.fingerprint) },
      })),
      feedObserved: frame.feed.observed,
      events: [],
      overlay: null,
    });
    screen = fusionResult.frame.state;
    for (const event of fusionResult.events as StepLike[]) {
      const key = keyOf(event);
      if (!key) continue;
      if (event.type === "session_start") {
        sessions++;
        kills = 0;
        deaths = 0;
        assists = 0;
        enemyDeaths = 0;
        clock.reset();
        machine.reset();
        stage?.reset();
      }
      if (event.type === "death_start") deaths++;
      if (event.type === "kill_feed") kills++;
      events.push({
        type: event.type === "kill_feed" ? "kill" : event.type,
        t: event.t,
        emittedAt: t,
        key,
      });
    }
    for (const event of fusionResult.events as StepLike[]) {
      if (event.type !== "kill_feed" || event.marker !== "kill") continue;
      machine.consumeKill(clock.toPlayfield(domain.wallSec(event.t)));
      stage?.observeKill(event.t);
    }
    const scene = frame.screen.scene ??
      (!frame.screen.active || frame.screen.menu === true ||
          frame.screen.result_screen === true || screen === "finish"
        ? "ended"
        : frame.screen.map_open === true || screen === "map" ||
            screen === "dead_map"
        ? "hidden"
        : "playfield");
    const wall = domain.wallSec(t);
    const now = clock.at(wall);
    if (scene === "hidden") clock.pause(wall);
    else if (scene === "playfield") clock.resume(wall);
    const l2Open = stage ? stage.beginFrame(t) : true;
    const detections = scene === "playfield"
      ? frame.assists.map((detection) => ({
        label: detection.label,
        score: detection.score,
        x: domain.normX(detection.x),
        y: domain.normY(detection.y),
        w: detection.w,
        h: detection.h,
      }))
      : [];
    const tick = machine.tick({
      now,
      scene,
      detections,
      slots: scene === "playfield" ? frame.enemy.slots : null,
      frame: domain.frameSize(frame.markers.width, frame.markers.height),
    });
    if (stage && l2Open && frame.assistEvaluated) stage.noteEvaluated();
    stage?.observeDeaths(t, tick.deaths);
    for (const death of tick.deaths) {
      enemyDeaths++;
      events.push({
        type: "enemy_death",
        t: clock.toWall(death.t),
        emittedAt: t,
        key: `enemy_death:${death.slot ?? "count"}:${death.id}`,
      });
    }
    for (const hit of tick.assists) {
      assists++;
      events.push({
        type: "assist",
        t: clock.toWall(hit.startP),
        emittedAt: t,
        key: `assist:${hit.startP.toFixed(3)}:${hit.x.toFixed(3)}:${
          hit.y.toFixed(3)
        }`,
      });
    }
    if (index % trackStride === 0 || index === inputFrames.length - 1) {
      track.push({
        t: Math.round(t * 1e6) / 1e6,
        screen,
        scene,
        playfield: Math.round(Number(now) * 1e6) / 1e6,
        session: fusion.sessionOpen,
      });
    }
  }
  const tail = fusion.finalize() as StepLike[];
  for (const event of tail) {
    const key = keyOf(event);
    if (!key) continue;
    events.push({
      type: event.type === "kill_feed" ? "kill" : event.type,
      t: event.t,
      emittedAt: lastT,
      key,
    });
  }
  const ms = performance.now() - started;
  const count = Math.max(1, inputFrames.length);
  return {
    trace: scenarioId,
    frames: inputFrames.length,
    events,
    track,
    final: {
      screen,
      scene: "playfield",
      playfield: Number(clock.now),
      assist_pending: machine.stats.pending,
    },
    counters: { sessions, kills, deaths, assists, enemy_deaths: enemyDeaths },
    timing: {
      ms: Math.round(ms * 1000) / 1000,
      msPerFrame: Math.round((ms / count) * 1_000_000) / 1_000_000,
      framesPerSecond: ms > 0 ? Math.round((count / ms) * 1000 * 100) / 100 : 0,
    },
    legacy: true,
  };
}

interface ClockLike {
  reset(): void;
  at(value: number): number;
  toPlayfield(value: number): number;
  toWall(value: number): number;
  pause(value: number): void;
  resume(value: number): void;
  now: number;
}

interface FusionLike {
  step(input: unknown): { frame: { state: string }; events: unknown[] };
  sessionOpen: boolean;
  finalize(): unknown[];
}

interface StageLike {
  beginFrame(t: number): boolean;
  noteEvaluated(): void;
  observeKill(t: number): void;
  observeDeaths(t: number, deaths: unknown[]): void;
  reset(): void;
}

async function main(): Promise<void> {
  const args = parseArgs(Deno.args);
  const root = resolve(args.root);
  const graph = await loadGraph(root);
  const scenarios: unknown[] = [];
  if (args.frames) {
    const payload = JSON.parse(
      await Deno.readTextFile(resolve(args.frames)),
    ) as FramesFile;
    for (const scenario of payload.scenarios) {
      const result = await kernelReplay(root, scenario.id, scenario.frames) ??
        await legacyReplay(root, scenario.id, scenario.frames);
      if (result) scenarios.push(result);
    }
  }
  const output = {
    kind: "live-next-baseline",
    root,
    graph,
    scenarios,
  };
  if (args.json) console.log(JSON.stringify(output));
  else console.log(JSON.stringify(output, null, 2));
}

if (import.meta.main) {
  await main();
}
