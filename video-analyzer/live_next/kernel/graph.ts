/**
 * The recognition state chart, as data.
 *
 * `KERNEL_STATE_GRAPH` is not a diagram someone drew and then forgot: every
 * node and edge below is generated from the constants the state machines
 * actually use (`SESSION_LOSS_SECONDS`, `EPISODE_MAX_GAP_SECONDS`, ...).  If a
 * threshold changes, the graph changes in the same commit, and the R2
 * state-chart diff can show the reviewer `old -> new` without trusting a
 * hand-written table.
 *
 * `MatchKernel` is a composition of four machines, and the graph names all of
 * them so a PR that only touches, say, the enemy-death pairing still shows up:
 *
 *   screen   idle / live / map / dead / dead_map / finish / result
 *   session  closed -> open -> closed (a battle, not a screen)
 *   assist   gate -> episode -> pending -> emitted / filtered / deduped
 *   clock    running <-> paused (the playfield clock)
 *   l2       closed <-> open (the expensive-detector window)
 *
 * `buildStateGraphFromThresholds()` exists for the baseline probe: it reads the
 * old branch's numeric constants and feeds them through the *same* edge table,
 * so a stacked PR can be diffed against its base even before the base had a
 * `kernel/` directory.
 */

import {
  CARD_CAPSULE_SIMILARITY,
  CARD_MAX_LIFETIME_SECONDS,
  CARD_MIN_FRAMES,
  CARD_RELEASE_SECONDS,
  CARD_REPLACE_CONFIRM,
  CARD_REPLACE_MIN_AGE_SECONDS,
  CARD_SLOT_CONTINUITY_SECONDS,
} from "../kill_feed.ts";
import {
  DEATH_CONFIRM_FRAMES,
  DEATH_MAX_SECONDS,
  DEATH_NEW_BANNER_FRAMES,
  DEATH_RELEASE_FRAMES,
  DEATH_RESPAWN_GONE_FRAMES,
  MIN_DEATH_START_INTERVAL_SECONDS,
  SESSION_CONFIRM_FRAMES,
  SESSION_LOSS_SECONDS,
  SESSION_RELEASE_FRAMES,
} from "../temporal.ts";
import {
  EPISODE_DEDUPE_RADIUS_PCT,
  EPISODE_DEDUPE_SECONDS,
  EPISODE_LINK_DISTANCE_PCT,
  EPISODE_MAX_GAP_SECONDS,
  EPISODE_STATIC_HUD_SECONDS,
} from "../assist_episodes.ts";
import {
  ENEMY_DEATH_FLICKER_SECONDS,
  ENEMY_DEATH_PAIR_SECONDS,
  ENEMY_DEATH_RETAIN_SECONDS,
} from "../enemy_death_gate.ts";
import {
  L2_DEFAULT_MAX_WINDOWS,
  L2_DEFAULT_WINDOW_SECONDS,
} from "../two_stage_gate.ts";

/** Every numeric knob a state-chart edge can cite. */
export type KernelThresholds = {
  sessionConfirmFrames: number;
  sessionReleaseFrames: number;
  sessionLossSeconds: number;
  deathConfirmFrames: number;
  deathReleaseFrames: number;
  deathRespawnGoneFrames: number;
  deathNewBannerFrames: number;
  deathMaxSeconds: number;
  minDeathStartIntervalSeconds: number;
  cardMinFrames: number;
  cardReleaseSeconds: number;
  cardSlotContinuitySeconds: number;
  cardMaxLifetimeSeconds: number;
  cardCapsuleSimilarity: number;
  cardReplaceMinAgeSeconds: number;
  cardReplaceConfirm: number;
  episodeMaxGapSeconds: number;
  episodeStaticHudSeconds: number;
  episodeDedupeSeconds: number;
  episodeDedupeRadiusPct: number;
  episodeLinkDistancePct: number;
  enemyDeathRetainSeconds: number;
  enemyDeathPairSeconds: number;
  enemyDeathFlickerSeconds: number;
  l2WindowSeconds: number;
  l2MaxWindows: number;
};

/** The live constants, imported rather than copied. */
export const CURRENT_THRESHOLDS: KernelThresholds = {
  sessionConfirmFrames: SESSION_CONFIRM_FRAMES,
  sessionReleaseFrames: SESSION_RELEASE_FRAMES,
  sessionLossSeconds: SESSION_LOSS_SECONDS,
  deathConfirmFrames: DEATH_CONFIRM_FRAMES,
  deathReleaseFrames: DEATH_RELEASE_FRAMES,
  deathRespawnGoneFrames: DEATH_RESPAWN_GONE_FRAMES,
  deathNewBannerFrames: DEATH_NEW_BANNER_FRAMES,
  deathMaxSeconds: DEATH_MAX_SECONDS,
  minDeathStartIntervalSeconds: MIN_DEATH_START_INTERVAL_SECONDS,
  cardMinFrames: CARD_MIN_FRAMES,
  cardReleaseSeconds: CARD_RELEASE_SECONDS,
  cardSlotContinuitySeconds: CARD_SLOT_CONTINUITY_SECONDS,
  cardMaxLifetimeSeconds: CARD_MAX_LIFETIME_SECONDS,
  cardCapsuleSimilarity: CARD_CAPSULE_SIMILARITY,
  cardReplaceMinAgeSeconds: CARD_REPLACE_MIN_AGE_SECONDS,
  cardReplaceConfirm: CARD_REPLACE_CONFIRM,
  episodeMaxGapSeconds: EPISODE_MAX_GAP_SECONDS,
  episodeStaticHudSeconds: EPISODE_STATIC_HUD_SECONDS,
  episodeDedupeSeconds: EPISODE_DEDUPE_SECONDS,
  episodeDedupeRadiusPct: EPISODE_DEDUPE_RADIUS_PCT,
  episodeLinkDistancePct: EPISODE_LINK_DISTANCE_PCT,
  enemyDeathRetainSeconds: ENEMY_DEATH_RETAIN_SECONDS,
  enemyDeathPairSeconds: ENEMY_DEATH_PAIR_SECONDS,
  enemyDeathFlickerSeconds: ENEMY_DEATH_FLICKER_SECONDS,
  l2WindowSeconds: L2_DEFAULT_WINDOW_SECONDS,
  l2MaxWindows: L2_DEFAULT_MAX_WINDOWS,
};

export type KernelMachine =
  | "screen"
  | "session"
  | "assist"
  | "feed"
  | "clock"
  | "l2";

export type KernelStateNode = {
  id: string;
  machine: KernelMachine;
  label: string;
  /** True for a terminal/release state; drawn with a thicker border. */
  terminal?: boolean;
};

export type KernelThresholdRef = {
  /** Key in {@link KernelThresholds}. */
  name: keyof KernelThresholds;
  value: number;
  unit: "frames" | "s" | "ratio" | "count";
};

export type KernelStateEdge = {
  /** Stable identity across baseline/current so a rename is visible as ±. */
  id: string;
  machine: KernelMachine;
  from: string;
  to: string;
  /** Human-readable condition; the "why" the reviewer sees on hover. */
  condition: string;
  threshold?: KernelThresholdRef;
};

export type KernelStateGraph = {
  version: 1;
  generatedFrom: string;
  thresholds: KernelThresholds;
  nodes: KernelStateNode[];
  edges: KernelStateEdge[];
};

function threshold(
  name: keyof KernelThresholds,
  value: number,
  unit: KernelThresholdRef["unit"],
): KernelThresholdRef {
  return { name, value, unit };
}

/**
 * Render the graph for an arbitrary set of thresholds.
 *
 * The *topology* is code (this table); the *numbers* are arguments.  That split
 * is what lets the baseline probe replay the base branch's constants through
 * the same topology while the diff still highlights a real threshold change.
 */
export function buildStateGraphFromThresholds(
  t: KernelThresholds,
  generatedFrom =
    "video-analyzer/live_next/{temporal,kill_feed,assist_episodes,enemy_death_gate,two_stage_gate}.ts",
): KernelStateGraph {
  const nodes: KernelStateNode[] = [
    { id: "idle", machine: "screen", label: "Idle", terminal: true },
    { id: "live", machine: "screen", label: "Live" },
    { id: "map", machine: "screen", label: "Map" },
    { id: "dead", machine: "screen", label: "Dead" },
    { id: "dead_map", machine: "screen", label: "Dead + map" },
    { id: "finish", machine: "screen", label: "Finish" },
    { id: "result", machine: "screen", label: "Result" },
    { id: "session_closed", machine: "session", label: "No session" },
    { id: "session_open", machine: "session", label: "Battle open" },
    { id: "gate_inactive", machine: "assist", label: "Gate off" },
    { id: "gate_active", machine: "assist", label: "Gate on" },
    { id: "episode_open", machine: "assist", label: "Badge open" },
    { id: "episode_pending", machine: "assist", label: "Awaiting death" },
    { id: "assist_emitted", machine: "assist", label: "Assist" },
    { id: "assist_filtered", machine: "assist", label: "Rejected" },
    { id: "assist_deduped", machine: "assist", label: "Deduped" },
    { id: "assist_static_hud", machine: "assist", label: "Static HUD" },
    { id: "assist_weak", machine: "assist", label: "Weak" },
    { id: "enemy_death", machine: "assist", label: "Enemy death" },
    { id: "feed_empty", machine: "feed", label: "No capsule" },
    { id: "feed_track", machine: "feed", label: "Capsule tracking" },
    { id: "feed_confirmed", machine: "feed", label: "Kill counted" },
    { id: "clock_running", machine: "clock", label: "Clock running" },
    { id: "clock_paused", machine: "clock", label: "Clock paused" },
    { id: "l2_closed", machine: "l2", label: "L2 closed" },
    { id: "l2_open", machine: "l2", label: "L2 open" },
  ];

  const screen = (
    id: string,
    from: string,
    to: string,
    condition: string,
    ref?: KernelThresholdRef,
  ): KernelStateEdge => ({
    id,
    machine: "screen",
    from,
    to,
    condition,
    threshold: ref,
  });

  const edges: KernelStateEdge[] = [
    screen(
      "screen.battle-confirmed",
      "idle",
      "live",
      "battle evidence persists for session_confirm frames",
      threshold("sessionConfirmFrames", t.sessionConfirmFrames, "frames"),
    ),
    screen(
      "screen.menu-release",
      "live",
      "idle",
      "explicit menu frames reach session_release",
      threshold("sessionReleaseFrames", t.sessionReleaseFrames, "frames"),
    ),
    screen(
      "screen.hud-loss-release",
      "live",
      "idle",
      "HUD/timer lost for session_loss seconds (not a death, not a menu)",
      threshold("sessionLossSeconds", t.sessionLossSeconds, "s"),
    ),
    screen("screen.map-open", "live", "map", "map_open signal is true"),
    screen(
      "screen.map-close",
      "map",
      "live",
      "map closed and HUD/timer is live",
    ),
    screen(
      "screen.death-confirmed",
      "live",
      "dead",
      "death_banner persists for death_confirm frames",
      threshold("deathConfirmFrames", t.deathConfirmFrames, "frames"),
    ),
    screen(
      "screen.death-while-map",
      "map",
      "dead_map",
      "death_banner confirms while the map is open",
    ),
    screen(
      "screen.death-release",
      "dead",
      "live",
      "positive live evidence for death_release frames",
      threshold("deathReleaseFrames", t.deathReleaseFrames, "frames"),
    ),
    screen(
      "screen.death-release-map",
      "dead",
      "map",
      "live evidence returns while the map is still open",
      threshold("deathReleaseFrames", t.deathReleaseFrames, "frames"),
    ),
    screen(
      "screen.dead-map-open",
      "dead",
      "dead_map",
      "map opens during a death",
    ),
    screen(
      "screen.dead-map-close",
      "dead_map",
      "dead",
      "map closes during a death",
    ),
    screen(
      "screen.dead-map-release",
      "dead_map",
      "map",
      "live evidence with the map still open",
      threshold("deathReleaseFrames", t.deathReleaseFrames, "frames"),
    ),
    screen(
      "screen.dead-map-live",
      "dead_map",
      "live",
      "live evidence and map closed",
    ),
    screen(
      "screen.respawn-gone",
      "dead",
      "live",
      "respawn countdown gone for respawn_gone frames",
      threshold("deathRespawnGoneFrames", t.deathRespawnGoneFrames, "frames"),
    ),
    screen(
      "screen.death-max",
      "dead",
      "live",
      "death card never clears; capped at death_max seconds",
      threshold("deathMaxSeconds", t.deathMaxSeconds, "s"),
    ),
    screen(
      "screen.new-banner",
      "dead",
      "dead",
      "a new banner persists for new_banner frames and splits the episode",
      threshold("deathNewBannerFrames", t.deathNewBannerFrames, "frames"),
    ),
    screen(
      "screen.duplicate-death",
      "dead",
      "dead",
      "banner re-enters inside min_death_start_interval; same physical death",
      threshold(
        "minDeathStartIntervalSeconds",
        t.minDeathStartIntervalSeconds,
        "s",
      ),
    ),
    screen("screen.finish", "*", "finish", "finish_banner is true"),
    screen("screen.result", "*", "result", "result_screen is true"),
    screen(
      "screen.finish-release",
      "finish",
      "idle",
      "menu frames reach session_release after finish",
      threshold("sessionReleaseFrames", t.sessionReleaseFrames, "frames"),
    ),
    screen(
      "screen.result-release",
      "result",
      "idle",
      "menu frames reach session_release after result",
      threshold("sessionReleaseFrames", t.sessionReleaseFrames, "frames"),
    ),
    screen(
      "screen.finish-to-live",
      "finish",
      "live",
      "battle evidence resumes",
    ),
    screen(
      "screen.result-to-live",
      "result",
      "live",
      "battle evidence resumes",
    ),
    {
      id: "session.open",
      machine: "session",
      from: "session_closed",
      to: "session_open",
      condition: "battle evidence confirms a start",
      threshold: threshold(
        "sessionConfirmFrames",
        t.sessionConfirmFrames,
        "frames",
      ),
    },
    {
      id: "session.close",
      machine: "session",
      from: "session_open",
      to: "session_closed",
      condition: "menu / HUD loss releases the session",
      threshold: threshold(
        "sessionReleaseFrames",
        t.sessionReleaseFrames,
        "frames",
      ),
    },
    {
      id: "assist.gate-active",
      machine: "assist",
      from: "gate_inactive",
      to: "gate_active",
      condition: "first usable top-HUD enemy reading",
    },
    {
      id: "assist.badge-open",
      machine: "assist",
      from: "gate_active",
      to: "episode_open",
      condition: "a new badge hit has no open episode",
    },
    {
      id: "assist.badge-continue",
      machine: "assist",
      from: "episode_open",
      to: "episode_open",
      condition: "next hit within max_gap and link radius",
      threshold: threshold("episodeMaxGapSeconds", t.episodeMaxGapSeconds, "s"),
    },
    {
      id: "assist.badge-static-hud",
      machine: "assist",
      from: "episode_open",
      to: "assist_static_hud",
      condition: "badge continuously visible longer than static_hud",
      threshold: threshold(
        "episodeStaticHudSeconds",
        t.episodeStaticHudSeconds,
        "s",
      ),
    },
    {
      id: "assist.badge-weak",
      machine: "assist",
      from: "episode_open",
      to: "assist_weak",
      condition: "badge closes with fewer than min_votes frames",
      threshold: threshold("episodeMaxGapSeconds", t.episodeMaxGapSeconds, "s"),
    },
    {
      id: "assist.badge-pending",
      machine: "assist",
      from: "episode_open",
      to: "episode_pending",
      condition: "badge disappeared for longer than max_gap",
      threshold: threshold("episodeMaxGapSeconds", t.episodeMaxGapSeconds, "s"),
    },
    {
      id: "assist.emit",
      machine: "assist",
      from: "episode_pending",
      to: "assist_emitted",
      condition: "an unconsumed enemy death falls inside the ±pair window",
      threshold: threshold(
        "enemyDeathPairSeconds",
        t.enemyDeathPairSeconds,
        "s",
      ),
    },
    {
      id: "assist.filter",
      machine: "assist",
      from: "episode_pending",
      to: "assist_filtered",
      condition: "no unconsumed enemy death inside the ±pair window",
      threshold: threshold(
        "enemyDeathPairSeconds",
        t.enemyDeathPairSeconds,
        "s",
      ),
    },
    {
      id: "assist.dedupe",
      machine: "assist",
      from: "assist_emitted",
      to: "assist_deduped",
      condition: "same badge re-detected inside the dedupe window/radius",
      threshold: threshold("episodeDedupeSeconds", t.episodeDedupeSeconds, "s"),
    },
    {
      id: "assist.reset",
      machine: "assist",
      from: "*",
      to: "gate_inactive",
      condition: "session start / explicit reset",
    },
    {
      id: "clock.pause",
      machine: "clock",
      from: "clock_running",
      to: "clock_paused",
      condition: "map / death cam / menu hides the playfield",
    },
    {
      id: "clock.resume",
      machine: "clock",
      from: "clock_paused",
      to: "clock_running",
      condition: "playfield is visible again",
    },
    {
      id: "l2.open",
      machine: "l2",
      from: "l2_closed",
      to: "l2_open",
      condition: "enemy death or kill-feed row opens a window",
      threshold: threshold("l2WindowSeconds", t.l2WindowSeconds, "s"),
    },
    {
      id: "l2.extend",
      machine: "l2",
      from: "l2_open",
      to: "l2_open",
      condition: "another trigger extends the open window",
      threshold: threshold("l2WindowSeconds", t.l2WindowSeconds, "s"),
    },
    {
      id: "l2.close",
      machine: "l2",
      from: "l2_open",
      to: "l2_closed",
      condition: "window expires",
      threshold: threshold("l2WindowSeconds", t.l2WindowSeconds, "s"),
    },
    {
      id: "feed.card-track",
      machine: "feed",
      from: "feed_empty",
      to: "feed_track",
      condition: "a physical capsule is detected",
    },
    {
      id: "feed.card-confirmed",
      machine: "feed",
      from: "feed_track",
      to: "feed_confirmed",
      condition: "capsule persists for card_min frames and reads as a kill",
      threshold: threshold("cardMinFrames", t.cardMinFrames, "frames"),
    },
    {
      id: "feed.card-release",
      machine: "feed",
      from: "feed_track",
      to: "feed_empty",
      condition: "capsule absent for card_release seconds",
      threshold: threshold("cardReleaseSeconds", t.cardReleaseSeconds, "s"),
    },
    {
      id: "feed.card-shift",
      machine: "feed",
      from: "feed_track",
      to: "feed_track",
      condition: "capsule pushed one pitch by a newer row/shift",
    },
    {
      id: "feed.card-replace",
      machine: "feed",
      from: "feed_track",
      to: "feed_track",
      condition: "different ink patch confirms a replacement capsule",
      threshold: threshold(
        "cardReplaceMinAgeSeconds",
        t.cardReplaceMinAgeSeconds,
        "s",
      ),
    },
  ];

  return {
    version: 1,
    generatedFrom,
    thresholds: t,
    nodes,
    edges,
  };
}

/** The live graph. `KERNEL_STATE_GRAPH` is the code path, not a copy. */
export const KERNEL_STATE_GRAPH: KernelStateGraph =
  buildStateGraphFromThresholds(CURRENT_THRESHOLDS);

export type KernelGraphEdgeChange = {
  id: string;
  kind: "added" | "removed" | "threshold-changed" | "condition-changed";
  edge: KernelStateEdge;
  baselineEdge?: KernelStateEdge;
  /** `old -> new`, only for threshold changes. */
  oldValue?: number;
  newValue?: number;
};

export type KernelGraphNodeChange = {
  id: string;
  kind: "added" | "removed";
  node: KernelStateNode;
};

export type KernelGraphDiff = {
  baseline: KernelStateGraph | null;
  current: KernelStateGraph;
  addedEdges: KernelGraphEdgeChange[];
  removedEdges: KernelGraphEdgeChange[];
  changedEdges: KernelGraphEdgeChange[];
  addedNodes: KernelGraphNodeChange[];
  removedNodes: KernelGraphNodeChange[];
  identical: boolean;
  summary: {
    added: number;
    removed: number;
    changed: number;
    unchanged: number;
  };
};

/** Compare two graphs by stable edge id; never by array order. */
export function diffKernelStateGraphs(
  baseline: KernelStateGraph | null,
  current: KernelStateGraph,
): KernelGraphDiff {
  if (!baseline) {
    return {
      baseline: null,
      current,
      addedEdges: [],
      removedEdges: [],
      changedEdges: [],
      addedNodes: [],
      removedNodes: [],
      identical: false,
      summary: {
        added: 0,
        removed: 0,
        changed: 0,
        unchanged: current.edges.length,
      },
    };
  }
  const before = new Map(baseline.edges.map((edge) => [edge.id, edge]));
  const after = new Map(current.edges.map((edge) => [edge.id, edge]));
  const addedEdges: KernelGraphEdgeChange[] = [];
  const removedEdges: KernelGraphEdgeChange[] = [];
  const changedEdges: KernelGraphEdgeChange[] = [];
  let unchanged = 0;
  for (const [id, edge] of after) {
    const old = before.get(id);
    if (!old) {
      addedEdges.push({ id, kind: "added", edge });
      continue;
    }
    const oldValue = old.threshold?.value;
    const newValue = edge.threshold?.value;
    if (oldValue !== newValue) {
      changedEdges.push({
        id,
        kind: "threshold-changed",
        edge,
        baselineEdge: old,
        oldValue,
        newValue,
      });
      continue;
    }
    if (
      old.condition !== edge.condition || old.from !== edge.from ||
      old.to !== edge.to
    ) {
      changedEdges.push({
        id,
        kind: "condition-changed",
        edge,
        baselineEdge: old,
      });
      continue;
    }
    unchanged++;
  }
  for (const [id, edge] of before) {
    if (!after.has(id)) removedEdges.push({ id, kind: "removed", edge });
  }
  const beforeNodes = new Map(baseline.nodes.map((node) => [node.id, node]));
  const afterNodes = new Map(current.nodes.map((node) => [node.id, node]));
  const addedNodes = [...afterNodes.values()]
    .filter((node) => !beforeNodes.has(node.id))
    .map((node) => ({ id: node.id, kind: "added" as const, node }));
  const removedNodes = [...beforeNodes.values()]
    .filter((node) => !afterNodes.has(node.id))
    .map((node) => ({ id: node.id, kind: "removed" as const, node }));
  return {
    baseline,
    current,
    addedEdges,
    removedEdges,
    changedEdges,
    addedNodes,
    removedNodes,
    identical: addedEdges.length === 0 && removedEdges.length === 0 &&
      changedEdges.length === 0 && addedNodes.length === 0 &&
      removedNodes.length === 0,
    summary: {
      added: addedEdges.length + addedNodes.length,
      removed: removedEdges.length + removedNodes.length,
      changed: changedEdges.length,
      unchanged,
    },
  };
}
