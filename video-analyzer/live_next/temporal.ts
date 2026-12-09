/**
 * Deno port of temporal/hmm.py + temporal/fusion.py for the live path.
 *
 * The offline Python model is the reference.  This module deliberately keeps
 * the same feature quantisation, transition/emission tables, causal filter,
 * session/death episode rules and feed-row tracker.  It does not use Python.
 */

import { editDistance, normalizeName } from "./text.ts";

export const STATES = [
  "idle",
  "live",
  "dead",
  "map",
  "dead_map",
  "finish",
  "result",
] as const;
export type State = (typeof STATES)[number];
export const DEAD_STATES = new Set<State>(["dead", "dead_map"]);

export const FEATURE_ORDER = [
  "timer",
  "map",
  "death_banner",
  "respawn",
  "finish",
  "result",
  "hud",
  "menu",
  "feed",
  "overlay",
] as const;

const FEATURE_VALUES: Record<string, string[]> = {
  timer: ["absent", "high", "mid", "low", "zero", "unknown"],
  map: ["closed", "open", "unknown"],
  death_banner: ["none", "visible", "unknown"],
  respawn: ["none", "high", "low", "unknown"],
  finish: ["no", "yes", "unknown"],
  result: ["no", "yes", "unknown"],
  hud: ["yes", "no", "unknown"],
  menu: ["yes", "no", "unknown"],
  feed: ["none", "kill", "assist", "death", "unknown"],
  overlay: ["hidden", "steady", "increase", "reset", "unknown"],
};

type Signal = { visible?: boolean; seconds?: number | null } | null;
export type FeedObservation = {
  marker?: string | null;
  victim?: string | null;
  /** Raw row identity; suppresses duplicates when roster matching flips. */
  key?: string | null;
  /** Recognizer confidence for this row, 0..1. */
  confidence?: number;
  /** Vertical position of the row inside the feed crop; disambiguates cards. */
  y?: number;
};
export type Observation = {
  t: number;
  map?: boolean | Signal;
  hud?: boolean | Signal;
  menu?: boolean | Signal;
  finish_banner?: boolean | Signal;
  result_screen?: boolean | Signal;
  timer?: Signal;
  death_banner?: boolean | Signal;
  respawn?: Signal;
  /** Newest decoded row: the HMM's feed feature. */
  feed?: FeedObservation | null;
  /**
   * Every decoded row in this frame, oldest first.  A double kill can put two
   * rows on screen between two OCR ticks; reading only the bottom row loses
   * the older one, so the tracker sees all of them.
   */
  feedRows?: FeedObservation[];
  overlay?: {
    visible?: boolean;
    kills?: number | null;
    deaths?: number | null;
  } | null;
};

type HmmJson = {
  states: string[];
  start: number[];
  trans: number[][];
  emissions: Record<string, number[][]>;
  feature_values: Record<string, string[]>;
  frame_rate_hz: number;
};

export type FrameState = {
  t: number;
  state: State;
  posterior: number;
  session_id: number | null;
  dead_posterior: number;
};

export type SessionInfo = { id: number; start: number; end: number };
export type EpisodeInfo = {
  id: number;
  session_id: number | null;
  start: number;
  end: number;
  confidence: number;
};
export type KillInfo = {
  t: number;
  marker: string;
  victim: string | null;
  /** Recognizer confidence, used when clustering identity. */
  confidence: number;
  session_id: number | null;
};
export type StepEvent = {
  type:
    | "session_start"
    | "session_end"
    | "death_start"
    | "death_end"
    | "kill_feed";
  t: number;
  session_id?: number | null;
  episode_id?: number;
  marker?: string;
  victim?: string | null;
  confidence?: number;
  posterior?: number;
  duration?: number;
};
export type StepResult = { frame: FrameState; events: StepEvent[] };

const FEED_GAP_SECONDS = 5.0;
/**
 * A new feed row must be seen for this long before it counts.  The opening
 * frames of a slide-in can decode a truncated name; the real row stays up.
 */
const MIN_FEED_ROW_SECONDS = 0.25;
const DEATH_GAP_SECONDS = 1.0;
/**
 * The HMM can leave `dead` for more than DEATH_GAP_SECONDS while one death
 * screen blinks, then re-enter and emit a second `death_start`.  A normal
 * personal respawn is ~5 s, so suppressing starts inside this window removes
 * the duplicate without touching separate deaths.
 */
export const MIN_DEATH_START_INTERVAL_SECONDS = 3.5;

export function isDuplicateDeathStart(lastStart: number, t: number): boolean {
  return t - lastStart < MIN_DEATH_START_INTERVAL_SECONDS;
}

function compact(value: string): string {
  return normalizeName(value);
}

function similarity(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  if (!left.length || !right.length) return 0;
  if (left.length > 40 || right.length > 40) return 0;
  return 1 - editDistance(a, b) / Math.max(left.length, right.length);
}

function logsumexp(values: number[]): number {
  let max = -Infinity;
  for (const value of values) if (value > max) max = value;
  if (!Number.isFinite(max)) return max;
  let sum = 0;
  for (const value of values) sum += Math.exp(value - max);
  return max + Math.log(sum);
}

function argmax(values: number[]): number {
  let best = 0;
  for (let i = 1; i < values.length; i++) {
    if (values[i] > values[best]) best = i;
  }
  return best;
}

function matmul(a: number[][], b: number[][]): number[][] {
  const n = a.length;
  const out = Array.from({ length: n }, () => Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < n; k++) {
      const value = a[i][k];
      if (value === 0) continue;
      for (let j = 0; j < n; j++) out[i][j] += value * b[k][j];
    }
  }
  return out;
}

function identity(n: number): number[][] {
  return Array.from(
    { length: n },
    (_, i) => Array.from({ length: n }, (_, j) => i === j ? 1 : 0),
  );
}

function matrixPower(matrix: number[][], exponent: number): number[][] {
  const n = matrix.length;
  if (exponent <= 0) return identity(n);
  let result = identity(n);
  let base = matrix;
  let power = Math.max(0, Math.round(exponent));
  while (power > 0) {
    if (power & 1) result = matmul(result, base);
    base = matmul(base, base);
    power >>= 1;
  }
  return result;
}

function boolValue(value: boolean | Signal | undefined): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  return value.visible ?? null;
}

export class FeatureEncoder {
  #lastOverlay: [number, number] | null = null;

  encode(frame: Observation): Record<string, string> {
    const timer = frame.timer;
    let timerValue = "unknown";
    if (timer === null || timer === undefined) {
      timerValue = "unknown";
    } else if (timer.visible === false) {
      timerValue = "absent";
    } else if (timer.seconds === null || timer.seconds === undefined) {
      timerValue = "unknown";
    } else if (timer.seconds > 60) {
      timerValue = "high";
    } else if (timer.seconds > 15) {
      timerValue = "mid";
    } else if (timer.seconds > 0) {
      timerValue = "low";
    } else {
      timerValue = "zero";
    }

    const map = boolValue(frame.map);
    const death = boolValue(frame.death_banner);
    const respawn = frame.respawn;
    let respawnValue = "unknown";
    if (respawn === null || respawn === undefined) {
      respawnValue = "unknown";
    } else if (respawn.visible === false) {
      respawnValue = "none";
    } else if (respawn.seconds === null || respawn.seconds === undefined) {
      respawnValue = "unknown";
    } else {
      respawnValue = respawn.seconds >= 3 ? "high" : "low";
    }

    const feed = frame.feed;
    let feedValue = "unknown";
    if (feed === null || feed === undefined) {
      feedValue = "unknown";
    } else if (!feed.marker) {
      feedValue = "none";
    } else if (["kill", "assist", "death"].includes(feed.marker)) {
      feedValue = feed.marker;
    } else {
      feedValue = "none";
    }

    let overlayValue = "unknown";
    const overlay = frame.overlay;
    if (overlay !== null && overlay !== undefined) {
      if (overlay.visible === false) {
        overlayValue = "hidden";
      } else if (
        overlay.kills === null || overlay.kills === undefined ||
        overlay.deaths === null || overlay.deaths === undefined
      ) {
        overlayValue = "unknown";
      } else {
        const current: [number, number] = [overlay.kills, overlay.deaths];
        if (this.#lastOverlay === null) {
          overlayValue = "steady";
        } else {
          const before = this.#lastOverlay[0] + this.#lastOverlay[1];
          const after = current[0] + current[1];
          overlayValue = after < before
            ? "reset"
            : after > before
            ? "increase"
            : "steady";
        }
        this.#lastOverlay = current;
      }
    }

    return {
      timer: timerValue,
      map: map === null ? "unknown" : map ? "open" : "closed",
      death_banner: death === null ? "unknown" : death ? "visible" : "none",
      respawn: respawnValue,
      finish: boolValue(frame.finish_banner) === null
        ? "unknown"
        : boolValue(frame.finish_banner)
        ? "yes"
        : "no",
      result: boolValue(frame.result_screen) === null
        ? "unknown"
        : boolValue(frame.result_screen)
        ? "yes"
        : "no",
      hud: boolValue(frame.hud) === null
        ? "unknown"
        : boolValue(frame.hud)
        ? "yes"
        : "no",
      menu: boolValue(frame.menu) === null
        ? "unknown"
        : boolValue(frame.menu)
        ? "yes"
        : "no",
      feed: feedValue,
      overlay: overlayValue,
    };
  }
}

export class HMMParams {
  readonly states: string[];
  readonly start: number[];
  readonly trans: number[][];
  readonly emissions: Record<string, number[][]>;
  readonly featureValues: Record<string, string[]>;
  readonly frameRateHz: number;
  #index: Record<string, Record<string, number>> = {};

  constructor(raw: HmmJson) {
    this.states = raw.states;
    this.start = raw.start;
    this.trans = raw.trans;
    this.emissions = raw.emissions;
    this.featureValues = raw.feature_values;
    this.frameRateHz = raw.frame_rate_hz;
    for (const name of FEATURE_ORDER) {
      const values = this.featureValues[name] ?? FEATURE_VALUES[name];
      this.#index[name] = Object.fromEntries(
        values.map((value, i) => [value, i]),
      );
    }
  }

  static async load(path: string): Promise<HMMParams> {
    return new HMMParams(JSON.parse(await Deno.readTextFile(path)) as HmmJson);
  }

  emissionLogProbs(features: Record<string, string>): number[] {
    const out = Array(this.states.length).fill(0);
    for (const name of FEATURE_ORDER) {
      const table = this.emissions[name];
      const index = this.#index[name][features[name]];
      for (let state = 0; state < this.states.length; state++) {
        out[state] += Math.log(Math.max(table[state][index], 1e-12));
      }
    }
    return out;
  }

  initialLogProbs(): number[] {
    return this.start.map((value) => Math.log(Math.max(value, 1e-300)));
  }

  advance(dt: number): number[][] {
    // The live/test grids are 5 or 10 Hz, so dt * frame_rate_hz is an integer.
    // The Python reference uses a fractional matrix power for other rates.
    return matrixPower(this.trans, dt * this.frameRateHz);
  }

  filterStep(
    logAlpha: number[],
    features: Record<string, string>,
    dt: number,
  ): number[] {
    const trans = this.advance(dt);
    const predicted: number[] = [];
    for (let to = 0; to < this.states.length; to++) {
      const terms: number[] = [];
      for (let from = 0; from < this.states.length; from++) {
        terms.push(
          logAlpha[from] + Math.log(Math.max(trans[from][to], 1e-300)),
        );
      }
      predicted.push(logsumexp(terms));
    }
    const emissions = this.emissionLogProbs(features);
    const updated = predicted.map((value, i) => value + emissions[i]);
    const norm = logsumexp(updated);
    return updated.map((value) => value - norm);
  }
}

type OpenFeedRow = {
  marker: string;
  /** Every OCR variant seen for this on-screen row, not just the latest. */
  victims: Set<string>;
  keys: Set<string>;
  /** First frame this row was seen; the kill keeps this timestamp. */
  firstT: number;
  lastT: number;
  /** Readings that matched this row. */
  hits: number;
  /** The kill event has been emitted for this row. */
  emitted: boolean;
  /** Latest vertical position seen for the card, if the caller supplies it. */
  lastY: number | null;
};

class FeedTracker {
  #open: OpenFeedRow[] = [];
  events: KillInfo[] = [];
  #maxEvents: number;

  constructor(maxEvents = Infinity) {
    this.#maxEvents = maxEvents;
  }

  update(feed: FeedObservation, t: number): KillInfo[] {
    return this.updateFrame([feed], t);
  }

  /**
   * Match every row decoded from one frame against the open cards.
   *
   * Matching is one-to-one within the frame: an open card claimed by one
   * incoming row cannot also absorb another row from the same frame.  Without
   * that, a double kill whose names overlap ("ken" + "kenji") or are very
   * short ("あ" + "あいう") collapsed into the first card and only one kill
   * was counted.
   */
  updateFrame(feeds: FeedObservation[], t: number): KillInfo[] {
    this.#closeStale(t);
    const rows = feeds.filter((feed) => feed.marker);
    if (!rows.length) return [];

    const incoming = rows.map((feed) => ({
      feed,
      marker: feed.marker!,
      victim: feed.victim ? compact(feed.victim) : "",
      key: feed.key ? compact(feed.key) : "",
    }));

    type Candidate = {
      incoming: number;
      open: number;
      score: number;
      dy: number;
    };
    const candidates: Candidate[] = [];
    for (let i = 0; i < incoming.length; i++) {
      const row = incoming[i];
      for (let j = 0; j < this.#open.length; j++) {
        const open = this.#open[j];
        if (open.marker !== row.marker) continue;
        const hasY = row.feed.y !== undefined && open.lastY !== null;
        const dy = hasY ? Math.abs(row.feed.y! - open.lastY!) : 0;
        let text = this.#textScore(row.victim, row.key, open);
        // Physical slot continuity: cards sit ~66 px apart and stay at the same
        // vertical slot until they fade or shift up for a new card underneath.
        // Two readings within 0.7 s whose vertical centres are within 26 px
        // (< half a card pitch) with the same marker are the same on-screen
        // card even when bright background merges into the box edge or OCR
        // drops glyphs ("おTV" -> "おれてキャリーてTV").
        if (text < 0.35 && hasY && dy <= 26 && t - open.lastT <= 0.7) {
          text = 0.36;
        }
        if (text < 0.35) continue;
        // A tiny proximity bonus only breaks ties between already-eligible
        // pairs.  Cards may stay put or shift up when a newer card arrives
        // beneath them, so vertical distance never rejects a match.
        const bonus = hasY ? 0.05 * (1 - Math.min(dy, 120) / 120) : 0;
        candidates.push({ incoming: i, open: j, score: text + bonus, dy });
      }
    }
    candidates.sort((a, b) =>
      b.score - a.score || a.dy - b.dy ||
      a.incoming - b.incoming || a.open - b.open
    );
    const claimedOpen = new Set<number>();
    const claimedIncoming = new Set<number>();
    const assignment = new Map<number, number>();
    for (const candidate of candidates) {
      if (
        claimedIncoming.has(candidate.incoming) ||
        claimedOpen.has(candidate.open)
      ) {
        continue;
      }
      claimedIncoming.add(candidate.incoming);
      claimedOpen.add(candidate.open);
      assignment.set(candidate.incoming, candidate.open);
    }

    const events: KillInfo[] = [];
    for (let i = 0; i < incoming.length; i++) {
      const row = incoming[i];
      const openIndex = assignment.get(i);
      if (openIndex === undefined) {
        this.#open.push({
          marker: row.marker,
          victims: new Set(row.victim ? [row.victim] : []),
          keys: new Set(row.key ? [row.key] : []),
          firstT: t,
          lastT: t,
          hits: 1,
          emitted: false,
          lastY: row.feed.y ?? null,
        });
        continue;
      }
      const match = this.#open[openIndex];
      match.lastT = t;
      if (row.feed.y !== undefined) match.lastY = row.feed.y;
      if (row.victim) match.victims.add(row.victim);
      if (row.key) match.keys.add(row.key);
      match.hits++;
      // Two readings plus a quarter second of the same row on screen.  The
      // first frames of a slide-in can decode the same truncated name twice
      // ("ずだ"); a real row persists for seconds.
      if (
        match.emitted || match.hits < 2 ||
        t - match.firstT < MIN_FEED_ROW_SECONDS
      ) continue;
      match.emitted = true;
      events.push(
        this.#emit(match, row.feed.victim ?? null, row.feed.confidence ?? 1),
      );
    }
    return events;
  }

  /** Best text agreement between one incoming row and one open card. */
  #textScore(victim: string, key: string, open: OpenFeedRow): number {
    let best = 0;
    if (victim) {
      for (const other of open.victims) {
        best = Math.max(best, similarity(victim, other));
      }
    }
    if (key) {
      for (const other of open.keys) {
        best = Math.max(best, similarity(key, other));
      }
    }
    if (best < 0.35 && key) {
      for (const other of open.keys) {
        // A one/two-glyph name ("あ", "ki") appears inside almost every longer
        // name, so includes() is only evidence once the shorter side has at
        // least three glyphs.
        const shorter = key.length <= other.length ? key : other;
        if ([...shorter].length < 3) continue;
        if (key.includes(other) || other.includes(key)) {
          best = Math.max(best, 0.40);
        }
      }
    }
    return best;
  }

  /**
   * A row must be read twice before it counts.  The first frame of a card
   * slide-in can OCR as a truncated name that is not a real row; a real row
   * stays on screen for seconds and is re-read.  The event keeps the time of
   * the first sighting.
   */
  #emit(row: OpenFeedRow, victim: string | null, confidence: number): KillInfo {
    const event: KillInfo = {
      t: row.firstT,
      marker: row.marker,
      victim,
      confidence,
      session_id: null,
    };
    this.events.push(event);
    if (
      Number.isFinite(this.#maxEvents) && this.events.length > this.#maxEvents
    ) {
      this.events.splice(0, this.events.length - this.#maxEvents);
    }
    return event;
  }

  #closeStale(t: number): void {
    this.#open = this.#open.filter((row) => t - row.lastT <= FEED_GAP_SECONDS);
  }

  finalize(): void {
    this.#open = [];
  }
}

export type OnlineFusionOptions = {
  /**
   * Keep only the most recent frame diagnostics.  Live streams run for hours;
   * `frames` is a debug/overlay tail, not an archive.  Default 64.
   */
  maxFrames?: number;
  /**
   * Keep only the most recent sessions, deaths and feed events.  Default
   * Infinity so offline replay and the equivalence checks see every event.
   */
  maxHistory?: number;
};

export class OnlineFusion {
  readonly params: HMMParams;
  #encoder = new FeatureEncoder();
  #feed: FeedTracker;
  #logAlpha: number[] | null = null;
  #previousT: number | null = null;
  #frames: FrameState[] = [];
  sessions: SessionInfo[] = [];
  deaths: EpisodeInfo[] = [];
  #session: SessionInfo | null = null;
  #nextSessionId = 0;
  #nextDeathId = 0;
  #pendingSessionStart: number | null = null;
  #pendingDeathStart: number | null = null;
  #death: EpisodeInfo | null = null;
  #deathConfidences: number[] = [];
  #deathGapStart: number | null = null;
  #maxFrames: number;
  #maxHistory: number;

  constructor(params: HMMParams, options: OnlineFusionOptions = {}) {
    this.params = params;
    this.#maxFrames = Math.max(1, Math.floor(options.maxFrames ?? 64));
    this.#maxHistory = options.maxHistory ?? Infinity;
    this.#feed = new FeedTracker(this.#maxHistory);
  }

  step(frame: Observation): StepResult {
    const features = this.#encoder.encode(frame);
    if (this.#logAlpha === null) {
      let alpha = this.params.initialLogProbs().map((value, i) =>
        value + this.params.emissionLogProbs(features)[i]
      );
      const norm = logsumexp(alpha);
      alpha = alpha.map((value) => value - norm);
      this.#logAlpha = alpha;
    } else {
      const dt = this.#previousT === null ? 0 : frame.t - this.#previousT;
      this.#logAlpha = this.params.filterStep(
        this.#logAlpha,
        features,
        Math.max(dt, 0),
      );
    }
    const posterior = this.#logAlpha.map((value) => Math.exp(value));
    const stateIndex = argmax(posterior);
    const state = STATES[stateIndex];
    const deadIndices = STATES.map((name, i) => DEAD_STATES.has(name) ? i : -1)
      .filter((i) => i >= 0);
    const deadPosterior = deadIndices.reduce((sum, i) => sum + posterior[i], 0);
    const events: StepEvent[] = [];

    if (this.#session === null) {
      if (state === "idle") {
        this.#pendingSessionStart = null;
      } else if (this.#pendingSessionStart === null) {
        this.#pendingSessionStart = frame.t;
      } else {
        const start = this.#pendingSessionStart;
        this.#pendingSessionStart = null;
        const session: SessionInfo = {
          id: this.#nextSessionId++,
          start,
          end: frame.t,
        };
        this.#session = session;
        this.sessions.push(session);
        events.push({
          type: "session_start",
          t: start,
          session_id: session.id,
        });
        this.#trimSessions();
      }
    }
    if (this.#session !== null) {
      if (state !== "idle") {
        this.#session.end = frame.t;
      } else {
        events.push({
          type: "session_end",
          t: frame.t,
          session_id: this.#session.id,
        });
        this.#closeDeath(frame.t, events);
        this.#session = null;
      }
    }

    const isDead = DEAD_STATES.has(state) && this.#session !== null;
    if (isDead) {
      this.#deathGapStart = null;
    } else {
      this.#pendingDeathStart = null;
    }
    if (isDead && this.#death === null) {
      if (this.#pendingDeathStart === null) {
        this.#pendingDeathStart = frame.t;
      } else {
        const start = this.#pendingDeathStart;
        this.#pendingDeathStart = null;
        this.#death = {
          id: this.#nextDeathId++,
          session_id: this.#currentSessionId(),
          start,
          end: frame.t,
          confidence: deadPosterior,
        };
        this.#deathConfidences = [deadPosterior];
        events.push({
          type: "death_start",
          t: start,
          session_id: this.#currentSessionId(),
          episode_id: this.#death.id,
          posterior: Math.round(deadPosterior * 10000) / 10000,
        });
      }
    } else if (isDead && this.#death !== null) {
      this.#death.end = frame.t;
      this.#deathConfidences.push(deadPosterior);
    } else if (!isDead && this.#death !== null) {
      if (this.#deathGapStart === null) {
        this.#deathGapStart = frame.t;
      } else if (frame.t - this.#deathGapStart >= DEATH_GAP_SECONDS) {
        this.#closeDeath(this.#deathGapStart, events);
        this.#deathGapStart = null;
      }
    }

    const feedRows = frame.feedRows ?? (frame.feed ? [frame.feed] : []);
    for (const event of this.#feed.updateFrame(feedRows, frame.t)) {
      event.session_id = this.#currentSessionId();
      events.push({
        type: "kill_feed",
        t: event.t,
        marker: event.marker,
        victim: event.victim,
        confidence: event.confidence,
        session_id: event.session_id,
      });
    }

    const frameState: FrameState = {
      t: frame.t,
      state,
      posterior: posterior[stateIndex],
      session_id: this.#currentSessionId(),
      dead_posterior: deadPosterior,
    };
    this.#frames.push(frameState);
    if (this.#frames.length > this.#maxFrames) {
      this.#frames.splice(0, this.#frames.length - this.#maxFrames);
    }
    this.#previousT = frame.t;
    return { frame: frameState, events };
  }

  /** Stable session id for the open session, independent of history trimming. */
  #currentSessionId(): number | null {
    return this.#session?.id ?? null;
  }

  /** Drop the oldest sessions past maxHistory. */
  #trimSessions(): void {
    if (
      !Number.isFinite(this.#maxHistory) ||
      this.sessions.length <= this.#maxHistory
    ) {
      return;
    }
    const drop = this.sessions.length - this.#maxHistory;
    this.sessions.splice(0, drop);
  }

  #closeDeath(t: number, events: StepEvent[]): void {
    if (this.#death === null) return;
    const death = this.#death;
    death.end = t;
    death.confidence = this.#deathConfidences.length
      ? this.#deathConfidences.reduce((sum, v) => sum + v, 0) /
        this.#deathConfidences.length
      : 0;
    this.deaths.push(death);
    if (
      Number.isFinite(this.#maxHistory) && this.deaths.length > this.#maxHistory
    ) {
      this.deaths.splice(0, this.deaths.length - this.#maxHistory);
    }
    events.push({
      type: "death_end",
      t,
      session_id: death.session_id,
      episode_id: death.id,
      duration: Math.round((death.end - death.start) * 1000) / 1000,
    });
    this.#death = null;
    this.#deathConfidences = [];
    this.#deathGapStart = null;
  }

  /** True while a battle session is open. */
  get sessionOpen(): boolean {
    return this.#session !== null;
  }

  /**
   * Close the current session from an authoritative menu/result signal.
   * The next observation re-enters the pre-battle gate until HUD evidence
   * returns, so a lobby screen cannot keep the old battle counts alive.
   */
  forceSessionEnd(t: number): StepEvent[] {
    const events: StepEvent[] = [];
    if (this.#session !== null) {
      this.#session.end = t;
      events.push({
        type: "session_end",
        t,
        session_id: this.#session.id,
      });
      this.#session = null;
    }
    // Close any open death even if the session index was already cleared.
    this.#closeDeath(t, events);
    this.#pendingSessionStart = null;
    this.#pendingDeathStart = null;
    this.#deathGapStart = null;
    // The forced close is an authoritative idle observation.  Leaving the old
    // battle posterior in the filter would carry dead/live mass into the next
    // battle's first frames and open a phantom death.
    const idleIndex = STATES.indexOf("idle");
    const reset = STATES.map((_, index) => index === idleIndex ? 0 : -30);
    const norm = logsumexp(reset);
    this.#logAlpha = reset.map((value) => value - norm);
    // Open feed rows belong to the battle that just ended; a row re-read after
    // the reset must be counted from scratch, not merged with the old card.
    this.#feed.finalize();
    return events;
  }

  finalize(): StepEvent[] {
    const events: StepEvent[] = [];
    if (this.#frames.length) {
      const last = this.#frames[this.#frames.length - 1].t;
      this.#closeDeath(last, events);
      if (this.#session !== null) {
        this.#session.end = last;
        events.push({
          type: "session_end",
          t: last,
          session_id: this.#session.id,
        });
        this.#session = null;
      }
    }
    this.#feed.finalize();
    return events;
  }

  get frames(): FrameState[] {
    return this.#frames;
  }

  /** Newest retained frame, or null before the first step. */
  get lastFrame(): FrameState | null {
    return this.#frames.length ? this.#frames[this.#frames.length - 1] : null;
  }

  get kills(): KillInfo[] {
    return this.#feed.events;
  }
}
