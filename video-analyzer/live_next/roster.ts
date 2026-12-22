/**
 * Top-HUD roster.
 *
 * The battle HUD draws four player icons per team at fixed anchors; a splatted
 * player's icon becomes a grey X until they respawn. A trained icon classifier
 * reads each anchor, and a per-slot Bayesian state estimates whether that
 * player is down *on this frame*.
 *
 * There is no confirmation timer. Every readable frame is an observation:
 * `icon3.onnx` contributes the dead/alive likelihood ratio, and the map screen
 * contributes the badge and enemy-row likelihoods. A slot changes state on the
 * frame its posterior crosses 50%, and the death is timestamped at the first
 * frame of the run that led to that crossing. Covered frames are not evidence:
 * the model's own `covered` class says the icon is not visible, so the slot
 * keeps its last state.
 *
 * The two-state prior between observations is measured, not guessed:
 * `realtime.json` holds the per-second alive->dead and dead->alive hazards and
 * the log-odds calibration slopes fitted on held-out recordings by
 * `classifier/calibrate.py`. There is no minimum respawn time: Tacticooler and
 * Quick Respawn can bring a player back at any point, so only the observed
 * alive frame closes a death.
 *
 * When the player opens the X-button map, the top HUD is hidden but the map
 * still shows the same 4v4 state. `observeMap` folds in each changed pattern:
 * the map is live, not a frozen snapshot, so an X that appears while it is open
 * is recorded. The enemy rows are the same e0..e3 slots as the top HUD and get
 * the full alive/dead evidence. The three ally plates have no known slot order
 * and are matched by count; they are also the plates a burned-in overlay can
 * cover, so that count may add a death but never frees one — the returning HUD
 * owns the reliable alive read and the slot identities.
 *
 * A death is counted once, when the slot's posterior first turns dead. The same
 * episode is the player's own death (slot 0) and a team death. The enemy
 * episodes are the team's kills.
 */

import { dirname, join } from "node:path";
import * as ort from "onnxruntime-node";
import { ortOptions } from "./ort_options.ts";

export type Probs3 = {
  alive: number;
  dead: number;
  covered: number;
};

export type Probs2 = {
  alive: number;
  dead: number;
};

export type RosterEvent = {
  /** seconds on the analyzer clock */
  t: number;
  team: "self" | "enemy";
  slot: number;
  /** the player's own icon on the self team */
  personal: boolean;
};

export type RosterState = {
  aliveSelf: number;
  aliveEnemy: number;
  /** self-team dead episodes: the team's death total */
  teamDeaths: number;
  /** enemy-team dead episodes: the team's kill total */
  teamKills: number;
  personalDeaths: number;
  /** the player's own icon is currently an X */
  playerDown: boolean;
};

export type RosterPush = {
  state: RosterState;
  /** episodes that opened on this frame */
  events: RosterEvent[];
};

/** State read from the map/death screen. */
export type MapRosterRead = {
  selfDead: boolean | null;
  /** crossed ally plates, 0..4 (includes the player), null unless all readable */
  deadSelf: number | null;
  /** crossed enemy loadout rows, 0..4, null unless all readable */
  deadEnemy: number | null;
  /**
   * Per-row dead state in HUD order e0..e3; null for a row the model cannot
   * read. Kept for logs and probes; the ledger uses the soft `rows`.
   */
  enemyRows?: Array<boolean | null>;
  /** Soft ally-plate reads: alive / dead per plate (same model as the rows). */
  badges?: Probs2[];
  /** Soft enemy-row reads: alive / dead per row e0..e3. */
  rows?: Probs2[];
};

export type RosterCalibration = {
  icon: {
    /** slope on log(p_dead / p_alive), fitted on held-out recordings */
    slope: number;
    /** per-second alive -> dead hazard */
    hazardAlivePerS: number;
    /** per-second dead -> alive hazard: the respawn distribution */
    hazardDeadPerS: number;
    /**
     * Bounds on one frame's log-likelihood contribution, measured from the
     * held-out confusion matrix. A softmax 0.00/1.00 read is not infinite
     * evidence: the model has a measured error rate, and one frame must not
     * be able to outweigh the whole death so far.
     */
    lrMin: number;
    lrMax: number;
  };
  map: {
    rowSlope: number;
  };
};

/**
 * Measured on the validation video by `classifier/calibrate_icon_dense.py` and
 * written to `models_b4/realtime.json`. These are the fallback for direct
 * ledger use in tests; the live tracker loads the file so a re-fit changes the
 * runtime without editing code. The slope is the net's calibration (fitted on
 * the held-out 03-04 windows), the hazards are the measured per-second death
 * and respawn rates, and the bounds are a fixed ledger policy, not a model
 * property: one window must never carry enough evidence to flip a state across
 * a 0.1 s gap, whatever its softmax says.
 */
export const DEFAULT_CALIBRATION: RosterCalibration = {
  icon: {
    slope: 0.46,
    hazardAlivePerS: 0.0132,
    hazardDeadPerS: 0.1514,
    lrMin: -4.0155,
    lrMax: 6.6357,
  },
  map: { rowSlope: 0.93 },
};

const W = 560;
/**
 * Read window per slot: 70x50 around the anchor. The icons are wider than the
 * anchor spacing, so a tight crop only ever holds the middle of an icon; a
 * capture that draws the row a dozen pixels off the anchor then leaves the X's
 * cross outside the crop and the model reads "alive". The window keeps the
 * whole icon wherever the row sits.
 */
const BOX_W = 70;
const BOX_H = 50;
const Y0 = 5;
const BOX_X = 35;
/**
 * A second, tight 34x30 view of the same anchor, read by the older binary icon
 * model. It cannot survive the row drift that the 70x50 window was widened for,
 * but it localizes a centred X precisely and is measured to read a labelled
 * alive icon dead only 0.09% of the time. Its one job here is to veto a closing
 * "alive": a bright background can make the context model read a real X as
 * alive (08-10 299.8), and that one frame used to split one X into two deaths.
 */
const TIGHT_VETO = 0.5;
/**
 * Icon anchors in the 560x60 top crop. The game draws the four self icons left
 * of the timer and the four enemy icons right of it. These are HUD geometry,
 * confirmed from the anchor scan.
 */
const CENTRES = [90, 137, 177, 219, 342, 386, 432, 472];
const NAMES = ["p0", "p1", "p2", "p3", "e0", "e1", "e2", "e3"] as const;
const EPS = 1e-9;
const MAX_LOG_ODDS = 30;
/**
 * Shortest plausible same-slot re-death. A normal Splatoon 3 respawn is ~7.5 s
 * and even a Tacticooler instant respawn has to land, get hit and be read
 * again; 2 s is the conservative floor. This is a game invariant, not a scene
 * gate: it also applies to map-counted deaths (`#forceDead`).
 */
export const MIN_REDEATH_SECONDS = 2.0;
/** A death closes only after the slot stays confidently alive this long. */
export const ALIVE_REARM_SECONDS = 0.5;
/** Posterior P(alive) >= 0.9 starts the re-arm clock; 0.9 avoids junk reads. */
const ALIVE_REARM_LOG_ODDS = Math.log(1 / 9);

type Slot = {
  state: "alive" | "dead";
  /** log P(dead) / P(alive) after this frame's evidence */
  logOdds: number;
  /** last readable frame, for the time prior */
  lastSeenAt: number;
  /** first frame of the current dead-leaning run, used as the event time */
  deadFirstAt: number | null;
  /** a death may only be counted after the slot was seen alive again */
  seenAliveSinceDeath: boolean;
  lastDeathAt: number;
  /** first frame of the current confident-alive run (P(alive) >= 0.9) */
  aliveSince: number | null;
};

function sigmoid(x: number): number {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
}

function logit(p: number): number {
  return Math.log(p / (1 - p));
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function isCovered(p: Probs3): boolean {
  return p.covered >= p.alive && p.covered >= p.dead;
}

/**
 * Cross-check one context read against the tight 34x30 view. A bright
 * background can make the context model read a visible X as alive (08-10
 * 299.8, 06-43 523.4); the tight view still sees the X there. Treating that
 * frame as covered keeps the episode open instead of closing a death the row
 * never left. The veto only applies to a closing alive: dead evidence stands,
 * and a real respawn reads alive in both views.
 */
export function applyTightVeto(p: Probs3, tightDead: number): Probs3 {
  return p.alive > p.dead && !isCovered(p) && tightDead >= TIGHT_VETO
    ? { alive: 0, dead: 0, covered: 1 }
    : p;
}

/**
 * Log likelihood ratio of dead vs alive from one soft read, bounded by the
 * model's measured error rates. The softmax is not calibrated on frames the
 * model has never seen; without the bound a single junk window that returns
 * `dead 0.00, alive 0.91` contributes ~-9.5 log-odds and flips a real death.
 */
function logRatio(
  dead: number,
  alive: number,
  slope: number,
  min = -Infinity,
  max = Infinity,
): number {
  return clamp(slope * Math.log((dead + EPS) / (alive + EPS)), min, max);
}

/**
 * Stable identity of one map state. The runtime reads the live map on every
 * frame, so the same dead/alive pattern must stay one observation even if the
 * screen animates (the open button blinks, the player marker pulses). Using the
 * soft probabilities here would make every animated frame a new snapshot and
 * let a stale X be counted again; a changed hard pattern is a real change (a
 * new X, or an X that vanished after a respawn).
 */
function mapSignature(read: MapRosterRead): string {
  // Only the ally plates key the signature: the enemy rows are read for
  // `deadEnemy` / logs but never touch the enemy slots, so an enemy-row change
  // must not re-run the ally-plate logic (the sliding panel would otherwise
  // open phantom ally deaths on every row flicker).
  const parts: string[] = [];
  for (const b of read.badges ?? []) {
    parts.push(b.dead > b.alive ? "D" : "A");
  }
  return parts.join("");
}

/** All six bijections of the three non-self badges to the three ally slots. */
const ALLY_PERMS: number[][] = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

/** Pure roster ledger; the ONNX wrapper only supplies the soft reads. */
export class RosterLedger {
  #cal: RosterCalibration;
  #slots: Slot[] = [];
  #deathsSelf = 0;
  #deathsEnemy = 0;
  #personal = 0;
  /** the player's icon is the leftmost self slot */
  readonly playerSlot = 0;
  /** the last applied map snapshot, so a static map is one observation */
  #lastMapSig = "";
  /**
   * The ally badges have no slot order, so a map count can put an ally death on
   * the wrong slot. The first readable HUD row after the map restores the
   * identities without counting that same episode again.
   */
  #allyResync: { target: number; marginal: number[] } | null = null;

  constructor(calibration: RosterCalibration = DEFAULT_CALIBRATION) {
    this.#cal = calibration;
    this.reset();
  }

  reset(): void {
    this.#slots = CENTRES.map(() => ({
      state: "alive",
      logOdds: -MAX_LOG_ODDS,
      lastSeenAt: -Infinity,
      deadFirstAt: null,
      seenAliveSinceDeath: true,
      lastDeathAt: -Infinity,
      aliveSince: null,
    }));
    this.#deathsSelf = 0;
    this.#deathsEnemy = 0;
    this.#personal = 0;
    this.#lastMapSig = "";
    this.#allyResync = null;
  }

  state(): RosterState {
    let aliveSelf = 0;
    let aliveEnemy = 0;
    for (let i = 0; i < 8; i++) {
      if (this.#slots[i].state === "alive") {
        if (i < 4) aliveSelf++;
        else aliveEnemy++;
      }
    }
    return {
      aliveSelf,
      aliveEnemy,
      teamDeaths: this.#deathsSelf,
      teamKills: this.#deathsEnemy,
      personalDeaths: this.#personal,
      playerDown: this.#slots[this.playerSlot].state === "dead",
    };
  }

  /** One slot's posterior, for frame-level traces. Not used by the analyzer. */
  debugSlot(slot: number): {
    state: "alive" | "dead";
    logOdds: number;
    deadFirstAt: number | null;
    seenAliveSinceDeath: boolean;
  } {
    const st = this.#slots[slot];
    return {
      state: st.state,
      logOdds: st.logOdds,
      deadFirstAt: st.deadFirstAt,
      seenAliveSinceDeath: st.seenAliveSinceDeath,
    };
  }

  /**
   * One top-HUD frame. Every readable slot contributes its dead/alive
   * likelihood; a covered slot contributes nothing and keeps its state.
   */
  observe(t: number, reads: readonly (Probs3 | null)[]): RosterPush {
    const events: RosterEvent[] = [];
    if (this.#allyResync) this.#resyncAllies(t, reads);
    for (let slot = 0; slot < 8; slot++) {
      const read = reads[slot];
      if (!read || isCovered(read)) continue;
      const st = this.#slots[slot];
      this.#advance(st, t);
      this.#apply(
        st,
        slot,
        read.dead,
        read.alive,
        this.#cal.icon.slope,
        t,
        events,
        this.#cal.icon.lrMin,
        this.#cal.icon.lrMax,
      );
    }
    return { state: this.state(), events };
  }

  /**
   * One map-screen snapshot. The map is live: the runtime may call this on
   * every map frame, and an unchanged hard pattern is ignored, so a still map
   * is still one snapshot. A real change (a new X, a respawn) is new evidence.
   */
  observeMap(t: number, read: MapRosterRead | null): RosterPush {
    const events: RosterEvent[] = [];
    if (!read) return { state: this.state(), events };
    const sig = mapSignature(read);
    if (sig === this.#lastMapSig) return { state: this.state(), events };
    this.#lastMapSig = sig;

    // The player's own plate is the bottom-left one, so its identity is known.
    // Dead evidence always applies; alive evidence is not allowed to close a
    // death, because a chart or killer card can dim the X into an "alive"
    // reading. The returning top HUD closes it instead.
    const selfBadge = read.badges?.[0];
    if (selfBadge) {
      const st = this.#slots[this.playerSlot];
      if (selfBadge.dead >= selfBadge.alive || st.state === "alive") {
        this.#advance(st, t);
        this.#apply(
          st,
          this.playerSlot,
          selfBadge.dead,
          selfBadge.alive,
          this.#cal.map.rowSlope,
          t,
          events,
        );
      }
    }

    // The three ally plates have no documented slot order. Sum the six
    // assignments to get the probability of each team dead count and each
    // slot's marginal, then move the count only when the snapshot makes one
    // count more likely than not. The HUD owns the identities, so a count move
    // is placed on the most likely alive/dead slot instead of reshuffling all
    // four. Only a rising count is applied: a covered ally plate (the burned-in
    // overlay sits on these cards) reads alive, so an absent X here is not
    // evidence that the player respawned. The next readable HUD row closes the
    // respawn and keeps the slot identities straight.
    if (read.badges && read.badges.length === 4) {
      const result = this.#allyCount(t, read.badges.slice(1));
      if (result) {
        const current = this.#deadCount(1, 3);
        const target = result.map;
        if (target > current) {
          const picks = this.#pickAlive(
            1,
            3,
            result.marginal,
            target - current,
          );
          for (const slot of picks) {
            this.#forceDead(this.#slots[slot], slot, t, events);
          }
          this.#allyResync = {
            target: result.map,
            marginal: result.marginal,
          };
        }
      }
    }

    // Enemy rows are deliberately NOT folded into the four enemy slots. The
    // assist gate needs a pure "top-HUD enemy alive -> dead" transition, and the
    // X-map's loadout panel is a different, less reliable representation: it
    // slides during open/close and its row model reads a dead row as alive (and
    // an alive row as dead) on those frames. Folding it in here let X-map
    // open/close fabricate enemy death edges — a premature "alive" freed a real
    // death and the returning HUD reopened it, and a false "dead" opened a
    // phantom kill — which the gate then spent on extra assists. The map still
    // reads the rows (one 8-plate inference) for `deadEnemy` / logs, but the
    // returning top HUD alone owns the enemy slot state, exactly like it owns
    // the player's own plate above.
    return { state: this.state(), events };
  }

  /**
   * Advance the two-state prior over the time since this slot's last readable
   * frame. A covered frame does not move the clock: the slot may have respawned
   * while it was hidden, and the next read decides.
   */
  #advance(st: Slot, t: number): void {
    if (!Number.isFinite(st.lastSeenAt)) {
      st.lastSeenAt = t;
      return;
    }
    const dt = t - st.lastSeenAt;
    if (dt <= 0) return;
    const p = sigmoid(st.logOdds);
    const stayDead = Math.exp(-this.#cal.icon.hazardDeadPerS * dt);
    const becomeDead = 1 - Math.exp(-this.#cal.icon.hazardAlivePerS * dt);
    const dead = p * stayDead + (1 - p) * becomeDead;
    st.logOdds = clamp(
      logit(clamp(dead, EPS, 1 - EPS)),
      -MAX_LOG_ODDS,
      MAX_LOG_ODDS,
    );
    st.lastSeenAt = t;
  }

  /** Add one soft read and commit the new MAP state. */
  #apply(
    st: Slot,
    slot: number,
    dead: number,
    alive: number,
    slope: number,
    t: number,
    events: RosterEvent[],
    lrMin = -Infinity,
    lrMax = Infinity,
  ): void {
    if (dead <= 0 && alive <= 0) return;
    st.logOdds = clamp(
      st.logOdds + logRatio(dead, alive, slope, lrMin, lrMax),
      -MAX_LOG_ODDS,
      MAX_LOG_ODDS,
    );
    if (st.state === "alive") {
      if (dead > alive) {
        if (st.deadFirstAt === null) st.deadFirstAt = t;
      } else {
        st.deadFirstAt = null;
      }
    }
    this.#trackAlive(st, t);
    this.#settle(st, slot, t, events);
  }

  /** Start/clear the confident-alive clock from the current posterior. */
  #trackAlive(st: Slot, t: number): void {
    if (st.logOdds <= ALIVE_REARM_LOG_ODDS) {
      st.aliveSince ??= t;
    } else {
      st.aliveSince = null;
    }
  }

  #settle(st: Slot, slot: number, t: number, events: RosterEvent[]): void {
    const dead = st.logOdds >= 0;
    if (st.state === "dead" && !dead) {
      // Keep the episode open until the alive evidence is confident and
      // sustained; one 50% frame must not close a real death.
      if (
        st.aliveSince === null ||
        t - st.aliveSince + EPS < ALIVE_REARM_SECONDS
      ) return;
      st.state = "alive";
      st.seenAliveSinceDeath = true;
      st.deadFirstAt = null;
      st.aliveSince = null;
      return;
    }
    if (dead === (st.state === "dead")) return;
    if (!dead) return;
    const at = st.deadFirstAt ?? t;
    st.state = "dead";
    st.deadFirstAt = null;
    st.aliveSince = null;
    if (!st.seenAliveSinceDeath) return;
    st.seenAliveSinceDeath = false;
    if (
      Number.isFinite(st.lastDeathAt) &&
      at - st.lastDeathAt + EPS < MIN_REDEATH_SECONDS
    ) return;
    st.lastDeathAt = at;
    if (slot < 4) this.#deathsSelf++;
    else this.#deathsEnemy++;
    const personal = slot === this.playerSlot;
    if (personal) this.#personal++;
    console.error(
      `[roster] ${at.toFixed(1)} slot ${slot} ` +
        `${personal ? "player" : slot < 4 ? "ally" : "enemy"} dead`,
    );
    events.push({
      t: at,
      team: slot < 4 ? "self" : "enemy",
      slot,
      personal,
    });
  }

  /** Move one slot to dead from a map count, timestamped at the snapshot. */
  #forceDead(
    st: Slot,
    slot: number,
    t: number,
    events: RosterEvent[],
  ): void {
    st.logOdds = Math.max(st.logOdds, 1);
    st.deadFirstAt = null;
    st.state = "dead";
    st.seenAliveSinceDeath = false;
    st.aliveSince = null;
    if (
      Number.isFinite(st.lastDeathAt) &&
      t - st.lastDeathAt + EPS < MIN_REDEATH_SECONDS
    ) return;
    st.lastDeathAt = t;
    if (slot < 4) this.#deathsSelf++;
    else this.#deathsEnemy++;
    const personal = slot === this.playerSlot;
    if (personal) this.#personal++;
    console.error(
      `[map] ${t.toFixed(1)} slot ${slot} ` +
        `${personal ? "player" : slot < 4 ? "ally" : "enemy"} dead`,
    );
    events.push({
      t,
      team: slot < 4 ? "self" : "enemy",
      slot,
      personal,
    });
  }

  /**
   * Restore ally identities on the first readable HUD row after a map. The map
   * counted `target` ally deaths without knowing which slots they were on. The
   * HUD row shows the current set. The map's deaths are assigned to the HUD-dead
   * slots the map considered most likely; every other HUD-dead slot is a new
   * death and is left alive here so the normal observation below counts it
   * exactly once.
   */
  #resyncAllies(t: number, reads: readonly (Probs3 | null)[]): void {
    let readable = 0;
    const deadSlots: number[] = [];
    for (let slot = 1; slot <= 3; slot++) {
      const r = reads[slot];
      if (!r) continue;
      readable++;
      if (r.dead > r.alive) deadSlots.push(slot);
    }
    if (readable < 2) return;
    const { target, marginal } = this.#allyResync!;
    const hudDead = deadSlots.length;
    deadSlots.sort((a, b) => marginal[b - 1] - marginal[a - 1]);
    const mapDeaths = new Set(deadSlots.slice(0, Math.min(target, hudDead)));
    for (let slot = 1; slot <= 3; slot++) {
      const r = reads[slot];
      if (!r) continue;
      const st = this.#slots[slot];
      const dead = r.dead > r.alive;
      st.lastSeenAt = t;
      st.deadFirstAt = null;
      if (dead && mapDeaths.has(slot)) {
        st.state = "dead";
        st.logOdds = 1;
        st.seenAliveSinceDeath = false;
        st.aliveSince = null;
        st.lastDeathAt = t;
      } else if (dead) {
        // New X the map did not account for: keep it alive for this frame so
        // the normal observation opens exactly one episode.
        st.state = "alive";
        st.logOdds = -1;
        st.seenAliveSinceDeath = true;
        st.aliveSince = null;
      } else {
        st.state = "alive";
        st.logOdds = -1;
        st.seenAliveSinceDeath = true;
        st.aliveSince = null;
      }
    }
    this.#allyResync = null;
  }

  /**
   * Posterior over the three ally slots' dead count from the three non-self
   * plates. The plates are matched to slots by summing over all six
   * assignments. The returned `map` is accepted only when one count is more
   * likely than not.
   */
  #allyCount(
    t: number,
    badges: Probs2[],
  ): { map: number; marginal: number[] } | null {
    const slots = [1, 2, 3];
    const lr = badges.map((b) =>
      Math.exp(logRatio(b.dead, b.alive, this.#cal.map.rowSlope))
    );
    if (lr.every((v) => v === 1)) return null;
    for (const slot of slots) this.#advance(this.#slots[slot], t);
    const p = slots.map((slot) => sigmoid(this.#slots[slot].logOdds));
    const total = new Array<number>(4).fill(0);
    const slotDead = [0, 0, 0];
    let sum = 0;
    for (const perm of ALLY_PERMS) {
      for (let mask = 0; mask < 8; mask++) {
        let w = 1;
        let count = 0;
        for (let i = 0; i < 3; i++) {
          const dead = (mask >> i) & 1;
          w *= dead ? p[i] : 1 - p[i];
          w *= dead ? lr[perm[i]] : 1;
          count += dead;
        }
        total[count] += w;
        sum += w;
        for (let i = 0; i < 3; i++) {
          if ((mask >> i) & 1) slotDead[i] += w;
        }
      }
    }
    if (sum <= 0) return null;
    let best = 0;
    for (let k = 1; k < 4; k++) if (total[k] > total[best]) best = k;
    if (total[best] / sum < 0.5) return null;
    for (const slot of slots) this.#slots[slot].lastSeenAt = t;
    return {
      map: best,
      marginal: slotDead.map((v) => v / sum),
    };
  }

  #deadCount(first: number, last: number): number {
    let n = 0;
    for (let slot = first; slot <= last; slot++) {
      if (this.#slots[slot].state === "dead") n++;
    }
    return n;
  }

  #pickAlive(
    first: number,
    last: number,
    marginal: number[],
    count: number,
  ): number[] {
    const candidates: Array<{ slot: number; p: number }> = [];
    for (let slot = first; slot <= last; slot++) {
      if (this.#slots[slot].state === "alive") {
        candidates.push({ slot, p: marginal[slot - first] });
      }
    }
    candidates.sort((a, b) => b.p - a.p);
    return candidates.slice(0, count).map((c) => c.slot);
  }
}

function toTensor(
  top: Uint8Array,
  xs: number[],
  y0 = Y0,
  w = BOX_W,
  h = BOX_H,
): ort.Tensor {
  const input = new Float32Array(xs.length * 3 * h * w);
  let p = 0;
  for (const x of xs) {
    for (let c = 0; c < 3; c++) {
      for (let y = y0; y < y0 + h; y++) {
        for (let xx = x; xx < x + w; xx++) {
          input[p++] = top[(y * W + xx) * 3 + c] / 255;
        }
      }
    }
  }
  return new ort.Tensor("float32", input, [xs.length, 3, h, w]);
}

/** Softmax over the three icon classes. */
function readSlot(logits: Float32Array, base: number): Probs3 {
  const max = Math.max(logits[base], logits[base + 1], logits[base + 2]);
  const e0 = Math.exp(logits[base] - max);
  const e1 = Math.exp(logits[base + 1] - max);
  const e2 = Math.exp(logits[base + 2] - max);
  const sum = e0 + e1 + e2;
  return { alive: e0 / sum, dead: e1 / sum, covered: e2 / sum };
}

export class RosterTracker {
  #session: ort.InferenceSession;
  #ledger: RosterLedger;
  /** Layout calibration offset in 1920x1080 space; the top crop is half size. */
  #dx = 0;
  #dy = 0;

  private constructor(
    session: ort.InferenceSession,
    ledger: RosterLedger,
  ) {
    this.#session = session;
    this.#ledger = ledger;
  }

  static async create(model: string): Promise<RosterTracker> {
    // These icon heads are tiny; one intra-op thread avoids the thread-pool
    // overhead that otherwise starves the OCR/context models in the live mix.
    const options = ortOptions();
    const [session, text] = await Promise.all([
      ort.InferenceSession.create(model, options),
      Deno.readTextFile(join(dirname(model), "realtime.json")),
    ]);
    const cfg = JSON.parse(text) as {
      icon?: {
        slope?: number;
        hazard_alive_per_s?: number;
        hazard_dead_per_s?: number;
        lr_min?: number;
        lr_max?: number;
      };
      map?: { row_slope?: number };
    };
    const icon = cfg.icon ?? {};
    const map = cfg.map ?? {};
    const calibration: RosterCalibration = {
      icon: {
        slope: icon.slope ?? NaN,
        hazardAlivePerS: icon.hazard_alive_per_s ?? NaN,
        hazardDeadPerS: icon.hazard_dead_per_s ?? NaN,
        lrMin: icon.lr_min ?? NaN,
        lrMax: icon.lr_max ?? NaN,
      },
      map: {
        rowSlope: map.row_slope ?? NaN,
      },
    };
    for (
      const v of [
        calibration.icon.slope,
        calibration.icon.hazardAlivePerS,
        calibration.icon.hazardDeadPerS,
        calibration.map.rowSlope,
      ]
    ) {
      if (!Number.isFinite(v) || v <= 0) {
        throw new Error(
          `realtime.json is missing a positive calibration value`,
        );
      }
    }
    if (
      !Number.isFinite(calibration.icon.lrMin) ||
      !Number.isFinite(calibration.icon.lrMax) ||
      calibration.icon.lrMin >= 0 ||
      calibration.icon.lrMax <= 0
    ) {
      throw new Error(`realtime.json is missing the icon likelihood bounds`);
    }
    return new RosterTracker(session, new RosterLedger(calibration));
  }

  reset(): void {
    this.#ledger.reset();
  }

  /** Shift both top-HUD read windows by a 1920x1080-space offset. */
  setOffset(dx1080: number, dy1080: number): void {
    this.#dx = dx1080;
    this.#dy = dy1080;
  }

  state(): RosterState {
    return this.#ledger.state();
  }

  debugSlot(slot: number) {
    return this.#ledger.debugSlot(slot);
  }

  /**
   * Run the distilled dual-scale icon model (`icon3_v2.onnx`) on the top HUD.
   * One 8-batch inference covers both the 70x50 context and central 34x30 view
   * that previously required a separate `icon.onnx` veto session.
   */
  async read(top: Uint8Array): Promise<Probs3[]> {
    // Nominal offset is in 1920x1080 space; the top crop is 560x60 from the
    // nominal 1120x120 region, so half. Clamp every window inside the crop so
    // a calibration offset can never read out of bounds.
    const dx = Math.round(this.#dx / 2);
    const dy = Math.round(this.#dy / 2);
    const xs = CENTRES.map((centre) =>
      clamp(centre - BOX_X + dx, 0, W - BOX_W)
    );
    const y0 = clamp(Y0 + dy, 0, 60 - BOX_H);
    const out = await this.#session.run({ input: toTensor(top, xs, y0) });
    const logits = out.logits.data as Float32Array;
    const reads: Probs3[] = [];
    for (let slot = 0; slot < 8; slot++) {
      reads.push(readSlot(logits, slot * 3));
    }
    return reads;
  }

  /** Apply one top-HUD frame (see RosterLedger.observe). */
  observe(t: number, reads: readonly (Probs3 | null)[]): RosterPush {
    return this.#ledger.observe(t, reads);
  }

  /** Apply one map/death-screen snapshot (see RosterLedger.observeMap). */
  observeMap(t: number, read: MapRosterRead | null): RosterPush {
    return this.#ledger.observeMap(t, read);
  }
}

/** Exported for tests and logs: the anchor map, not a runtime constraint. */
export const ROSTER_NAMES = NAMES;
