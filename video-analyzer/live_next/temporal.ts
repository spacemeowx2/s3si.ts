/**
 * Deterministic temporal fusion for the live path.
 *
 * The screen FSM and the kill counter are separate by design:
 *   - `kill_feed.ts` counts physical cards and enriches their OCR labels;
 *   - this module decides what screen the game is on.
 *
 * A kill never depends on OCR text, and a screen state never depends on a
 * probability table.  Every transition below is an explicit condition with a
 * small, physical hysteresis (confirm/release frames).
 */

import {
  type EventInput,
  type FeedObservation,
  KillFeedCounter,
  type KillInfo,
  type PhysicalCard,
} from "./kill_feed.ts";

export type {
  EventInput,
  FeedObservation,
  KillInfo,
  PhysicalCard,
} from "./kill_feed.ts";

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

type Signal = { visible?: boolean; seconds?: number | null } | null;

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
  feed?: FeedObservation | null;
  feedRows?: FeedObservation[];
  /** Physical capsules detected this frame; these drive kill tracks. */
  feedCards?: PhysicalCard[];
  /** True when the feed crop was actually inspected this frame. */
  feedObserved?: boolean;
  /** First-class YOLO / causal inputs; cards may use `feedRows`. */
  events?: EventInput[];
  overlay?: {
    visible?: boolean;
    kills?: number | null;
    deaths?: number | null;
  } | null;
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

/**
 * Two battle frames open a session; three explicit menu frames close it.
 *
 * Exported because `kernel/graph.ts` renders the state chart from these exact
 * constants: the graph is the code, so a threshold change updates the chart in
 * the same commit and the R2 diff can show `old -> new`.
 */
export const SESSION_CONFIRM_FRAMES = 2;
export const SESSION_RELEASE_FRAMES = 3;
/**
 * HUD/timer loss is not a battle end.  Ink explosions, specials and cutscenes
 * hide the HUD for well over 0.3 s; only a sustained loss this long closes it.
 */
export const SESSION_LOSS_SECONDS = 3.0;
const TIME_EPSILON = 1e-6;
/** A death screen must persist, and only positive live evidence ends it. */
export const DEATH_CONFIRM_FRAMES = 2;
export const DEATH_RELEASE_FRAMES = 5;
/** A respawn countdown that disappears ends the episode even if the banner lags. */
export const DEATH_RESPAWN_GONE_FRAMES = 3;
/** A new banner after live evidence must persist before it splits an episode. */
export const DEATH_NEW_BANNER_FRAMES = 3;
/** Safety cap for a banner that never clears (jp2 merged 163 s into 168.5 s). */
export const DEATH_MAX_SECONDS = 7.0;
/**
 * One death screen can blink and re-enter.  Starts closer than this are the
 * same physical death (jp1 107.7/111.2 s, 217.2/217.9 s).
 */
export const MIN_DEATH_START_INTERVAL_SECONDS = 4.0;

function boolValue(value: boolean | Signal | undefined): boolean | null {
  if (value === null || value === undefined) return null;
  return typeof value === "boolean" ? value : value.visible ?? null;
}

type Reading = {
  battle: boolean;
  /** Explicit lobby/menu screen; safe to close quickly. */
  menu: boolean;
  /** HUD/timer signals disappeared without any end-screen evidence. */
  lost: boolean;
  live: boolean;
  map: boolean;
  death: boolean;
  /** Respawn countdown is visible (death cam still up). */
  respawn: boolean;
  finish: boolean;
  result: boolean;
};

function readFrame(frame: Observation): Reading {
  const hud = boolValue(frame.hud);
  const map = boolValue(frame.map);
  const menu = boolValue(frame.menu);
  const finish = boolValue(frame.finish_banner);
  const result = boolValue(frame.result_screen);
  const death = boolValue(frame.death_banner);
  const timer = frame.timer;
  const live = hud === true ||
    (timer?.visible !== false && (timer?.seconds ?? 0) > 0);
  const mapOpen = map === true;
  const respawnUp = frame.respawn?.visible === true;
  const deathScreen = death === true || respawnUp;
  const finishScreen = finish === true;
  const resultScreen = result === true;
  const menuScreen = menu === true;
  const known = hud !== null || map !== null || menu !== null ||
    finish !== null || result !== null || death !== null || timer != null;
  return {
    battle: live || mapOpen || deathScreen,
    menu: menuScreen,
    lost: known && !live && !mapOpen && !deathScreen && !menuScreen &&
      !finishScreen && !resultScreen,
    live,
    map: mapOpen,
    death: deathScreen,
    respawn: respawnUp,
    finish: finishScreen,
    result: resultScreen,
  };
}

export type OnlineFusionOptions = {
  /** Keep only the most recent frame diagnostics.  Default 64. */
  maxFrames?: number;
  /** Keep only the most recent sessions, deaths and feed events. */
  maxHistory?: number;
};

export class OnlineFusion {
  #feed: KillFeedCounter;
  #frames: FrameState[] = [];
  sessions: SessionInfo[] = [];
  deaths: EpisodeInfo[] = [];
  #session: SessionInfo | null = null;
  #nextSessionId = 0;
  #nextDeathId = 0;
  #state: State = "idle";
  #pendingStart: number | null = null;
  #battleRun = 0;
  #idleRun = 0;
  #lostSince: number | null = null;
  #pendingDeath: number | null = null;
  #deathRun = 0;
  #lastDeathStart: number | null = null;
  #deathBlocked = false;
  #sawRespawn = false;
  #respawnGoneRun = 0;
  #respawnGoneAt: number | null = null;
  #newBannerRun = 0;
  #newBannerAt: number | null = null;
  #liveRun = 0;
  #liveStart: number | null = null;
  #death: EpisodeInfo | null = null;
  #maxFrames: number;
  #maxHistory: number;

  constructor(options: OnlineFusionOptions = {}) {
    this.#maxFrames = Math.max(1, Math.floor(options.maxFrames ?? 64));
    this.#maxHistory = options.maxHistory ?? Infinity;
    this.#feed = new KillFeedCounter(this.#maxHistory);
  }

  step(frame: Observation): StepResult {
    const t = frame.t;
    const reading = readFrame(frame);
    const events: StepEvent[] = [];

    if (this.#session === null && reading.battle) {
      this.#pendingStart ??= t;
      if (++this.#battleRun >= SESSION_CONFIRM_FRAMES) {
        this.#session = {
          id: this.#nextSessionId++,
          start: this.#pendingStart,
          end: t,
        };
        this.sessions.push(this.#session);
        events.push({
          type: "session_start",
          t: this.#session.start,
          session_id: this.#session.id,
        });
        this.#pendingStart = null;
        this.#battleRun = 0;
        this.#lastDeathStart = null;
        this.#trimSessions();
      }
    } else if (this.#session === null) {
      this.#pendingStart = null;
      this.#battleRun = 0;
    }

    this.#advance(reading, t);
    if (this.#session && reading.battle) this.#session.end = t;
    if (
      this.#session && this.#state === "idle" &&
      this.#idleRun >= SESSION_RELEASE_FRAMES
    ) {
      events.push({ type: "session_end", t, session_id: this.#session.id });
      this.#closeDeath(t, events);
      this.#session = null;
      this.#resetDeath();
    }
    if (reading.finish || reading.result) {
      // The battle ended while the death card was still up: close the episode
      // at the end-screen timestamp instead of extending it through results.
      if (this.#death) this.#closeDeath(t, events);
      this.#resetDeath();
    }
    this.#trackDeath(reading, t, events);

    const rows = frame.feedRows ?? (frame.feed ? [frame.feed] : []);
    for (
      const event of this.#feed.update(
        frame.feedCards ?? [],
        rows,
        frame.events ?? [],
        t,
        this.#session?.id ?? null,
        frame.feedObserved ?? true,
      )
    ) {
      events.push({
        type: "kill_feed",
        t: event.t,
        marker: event.marker,
        victim: event.victim,
        confidence: event.confidence,
        session_id: event.session_id,
      });
    }

    const dead = DEAD_STATES.has(this.#state);
    const frameState: FrameState = {
      t,
      state: this.#state,
      posterior: 1,
      session_id: this.#session?.id ?? null,
      dead_posterior: dead ? 1 : 0,
    };
    this.#frames.push(frameState);
    if (this.#frames.length > this.#maxFrames) {
      this.#frames.splice(0, this.#frames.length - this.#maxFrames);
    }
    return { frame: frameState, events };
  }

  /**
   * Result/finish are explicit end screens.  Death latches until positive live
   * evidence, so a blinking death card cannot split one episode.  Everything
   * else follows HUD/timer/map/menu with a short idle release.
   */
  #advance(reading: Reading, t: number): void {
    if (reading.result || reading.finish) {
      this.#state = reading.result ? "result" : "finish";
      this.#idleRun = 0;
      this.#lostSince = null;
      this.#liveRun = 0;
      this.#liveStart = null;
      return;
    }
    if (DEAD_STATES.has(this.#state)) {
      this.#lostSince = null;
      if (!this.#recovered(reading)) {
        // Keep any live frame already seen after the banner: a new banner
        // onset will close the old episode at that live start (jp2).
        this.#state = reading.map && this.#session ? "dead_map" : "dead";
        return;
      }
      this.#liveStart ??= t;
      if (++this.#liveRun >= DEATH_RELEASE_FRAMES) {
        this.#state = reading.map ? "map" : "live";
      }
      return;
    }
    if (reading.death && !this.#deathBlocked) {
      this.#idleRun = 0;
      this.#lostSince = null;
      this.#liveRun = 0;
      this.#liveStart = null;
      this.#state = this.#session === null
        ? "idle"
        : reading.map
        ? "dead_map"
        : "dead";
      return;
    }
    if (reading.menu) {
      this.#lostSince = null;
      this.#idleRun++;
      if (this.#session === null || this.#idleRun >= SESSION_RELEASE_FRAMES) {
        this.#state = "idle";
      }
      return;
    }
    if (reading.lost) {
      this.#idleRun = 0;
      this.#lostSince ??= t;
      if (t - this.#lostSince + TIME_EPSILON >= SESSION_LOSS_SECONDS) {
        this.#idleRun = SESSION_RELEASE_FRAMES;
        this.#state = "idle";
      }
      return;
    }
    this.#idleRun = 0;
    this.#lostSince = null;
    if (reading.map) this.#state = "map";
    else if (reading.live) this.#state = "live";
  }

  /** Positive live evidence: the death banner is gone and HUD/timer is back. */
  #recovered(reading: Reading): boolean {
    return !reading.death && reading.live;
  }

  #trackDeath(reading: Reading, t: number, events: StepEvent[]): void {
    if (this.#session === null || reading.finish || reading.result) return;
    if (this.#death) {
      if (!reading.death) {
        this.#newBannerRun = 0;
        this.#newBannerAt = null;
      }
      if (reading.death && this.#liveRun > 0) {
        // A live frame was seen after the banner dropped; only a new banner
        // that persists is a new death.  A 2-frame blink (jp1 250.2) stays in
        // the old episode, while jp2 168.4 persists and splits cleanly.
        this.#newBannerAt ??= t;
        if (++this.#newBannerRun < DEATH_NEW_BANNER_FRAMES) {
          this.#death.end = t;
          return;
        }
        const start = this.#newBannerAt;
        this.#closeDeath(this.#liveStart ?? t, events);
        this.#resetDeath();
        this.#state = reading.map ? "dead_map" : "dead";
        if (
          this.#lastDeathStart !== null &&
          start - this.#lastDeathStart <= MIN_DEATH_START_INTERVAL_SECONDS
        ) {
          this.#deathBlocked = true;
          return;
        }
        this.#death = {
          id: this.#nextDeathId++,
          session_id: this.#session.id,
          start,
          end: t,
          confidence: 1,
        };
        this.#lastDeathStart = start;
        this.#sawRespawn = reading.respawn;
        events.push({
          type: "death_start",
          t: start,
          session_id: this.#death.session_id,
          episode_id: this.#death.id,
          posterior: 1,
        });
        return;
      }
      if (this.#recovered(reading)) {
        if (this.#liveRun >= DEATH_RELEASE_FRAMES) {
          this.#closeDeath(this.#liveStart ?? t, events);
          this.#resetDeath();
        }
        return;
      }
      if (reading.respawn) {
        this.#sawRespawn = true;
        this.#respawnGoneRun = 0;
        this.#respawnGoneAt = null;
      } else if (this.#sawRespawn && !reading.map) {
        this.#respawnGoneAt ??= t;
        if (++this.#respawnGoneRun >= DEATH_RESPAWN_GONE_FRAMES) {
          // The respawn countdown disappeared while a cached banner lingers:
          // this episode is over (jp2 163 s -> 168.5 s).
          this.#closeDeath(this.#respawnGoneAt, events);
          this.#resetDeath();
          this.#state = reading.map ? "map" : "live";
          this.#deathBlocked = true;
          return;
        }
      } else {
        this.#respawnGoneRun = 0;
        this.#respawnGoneAt = null;
      }
      if (t - this.#death.start + TIME_EPSILON >= DEATH_MAX_SECONDS) {
        this.#closeDeath(this.#death.start + DEATH_MAX_SECONDS, events);
        this.#resetDeath();
        this.#state = reading.map ? "map" : "live";
        this.#deathBlocked = true;
        return;
      }
      if (reading.death) this.#death.end = t;
      return;
    }
    if (!reading.death) {
      this.#pendingDeath = null;
      this.#deathRun = 0;
      this.#deathBlocked = false;
      return;
    }
    if (this.#deathBlocked) return;
    this.#pendingDeath ??= t;
    if (++this.#deathRun < DEATH_CONFIRM_FRAMES) return;
    if (
      this.#lastDeathStart !== null &&
      this.#pendingDeath - this.#lastDeathStart <=
        MIN_DEATH_START_INTERVAL_SECONDS
    ) {
      // Same death screen re-entered after a blink; wait for the banner to
      // clear before another death can start.
      this.#deathBlocked = true;
      this.#pendingDeath = null;
      this.#deathRun = 0;
      return;
    }
    this.#death = {
      id: this.#nextDeathId++,
      session_id: this.#session.id,
      start: this.#pendingDeath,
      end: t,
      confidence: 1,
    };
    this.#lastDeathStart = this.#death.start;
    this.#pendingDeath = null;
    this.#sawRespawn = reading.respawn;
    this.#respawnGoneRun = 0;
    this.#respawnGoneAt = null;
    this.#newBannerRun = 0;
    this.#newBannerAt = null;
    events.push({
      type: "death_start",
      t: this.#death.start,
      session_id: this.#death.session_id,
      episode_id: this.#death.id,
      posterior: 1,
    });
  }

  #resetDeath(): void {
    this.#pendingDeath = null;
    this.#deathRun = 0;
    this.#deathBlocked = false;
    this.#sawRespawn = false;
    this.#respawnGoneRun = 0;
    this.#respawnGoneAt = null;
    this.#newBannerRun = 0;
    this.#newBannerAt = null;
    this.#liveRun = 0;
    this.#liveStart = null;
  }

  #trimSessions(): void {
    if (
      !Number.isFinite(this.#maxHistory) ||
      this.sessions.length <= this.#maxHistory
    ) return;
    this.sessions.splice(0, this.sessions.length - this.#maxHistory);
  }

  #closeDeath(t: number, events: StepEvent[]): void {
    if (!this.#death) return;
    const death = this.#death;
    death.end = Math.max(t, death.start);
    this.deaths.push(death);
    if (
      Number.isFinite(this.#maxHistory) && this.deaths.length > this.#maxHistory
    ) {
      this.deaths.splice(0, this.deaths.length - this.#maxHistory);
    }
    events.push({
      type: "death_end",
      t: death.end,
      session_id: death.session_id,
      episode_id: death.id,
      duration: Math.max(
        0,
        Math.round((death.end - death.start) * 1000) / 1000,
      ),
    });
    this.#death = null;
  }

  get sessionOpen(): boolean {
    return this.#session !== null;
  }

  get state(): State {
    return this.#state;
  }

  /**
   * Authoritative menu/result close.  Feed tracks survive: the same physical
   * card must not be counted again when the next battle opens.
   */
  forceSessionEnd(t: number): StepEvent[] {
    const events: StepEvent[] = [];
    if (this.#session) {
      this.#session.end = t;
      events.push({ type: "session_end", t, session_id: this.#session.id });
      this.#session = null;
    }
    this.#closeDeath(t, events);
    this.#feed.resetSession();
    this.#state = "idle";
    this.#idleRun = SESSION_RELEASE_FRAMES;
    this.#lostSince = null;
    this.#pendingStart = null;
    this.#battleRun = 0;
    this.#lastDeathStart = null;
    this.#resetDeath();
    return events;
  }

  finalize(): StepEvent[] {
    const events: StepEvent[] = [];
    if (this.#frames.length) {
      const last = this.#frames[this.#frames.length - 1].t;
      this.#closeDeath(last, events);
      if (this.#session) {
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
    this.#state = "idle";
    this.#lastDeathStart = null;
    this.#resetDeath();
    return events;
  }

  get frames(): FrameState[] {
    return this.#frames;
  }

  get lastFrame(): FrameState | null {
    return this.#frames.length ? this.#frames[this.#frames.length - 1] : null;
  }

  get kills(): KillInfo[] {
    return this.#feed.events;
  }
}
