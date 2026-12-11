/**
 * Causal gate for assist markers.
 *
 * A visual assist marker is only believable if an enemy actually died around
 * it.  Splatoon 3 shows the same round badge for a checkpoint, the localised
 * "Nice!" prompt and a teammate's death, so the shape alone is not enough:
 * the top HUD's four enemy icons are the ground truth that an enemy left the
 * field.
 *
 * The gate keeps a sliding window of enemy deaths and pairs them with events:
 *
 *   feed kill at t          -> consumes the nearest enemy death in t ± 1.5 s
 *   assist marker [a, b]    -> consumes an *unconsumed* enemy death in
 *                              [a - 1.5 s, b + 1.5 s], otherwise the marker is
 *                              rejected
 *
 * That makes the arithmetic explicit: one enemy death can back one event, so
 * "1 death + 1 kill" yields 0 assists and "2 deaths + 1 kill + 1 marker"
 * yields exactly 1.
 */

export type EnemyDeath = {
  id: number;
  /** Analyzer-clock time of the alive -> dead transition. */
  t: number;
  /** Enemy slot 0..3, or null when only the aggregate count was available. */
  slot: number | null;
  /** Which event paired with this death, if any. */
  consumedBy: "kill" | "assist" | null;
};

export type EnemyDeathGateOptions = {
  /** How long a death stays in the window. */
  retainSeconds?: number;
  /** Kill pairing window, ± this value. */
  killWindowSeconds?: number;
  /** Assist pairing window, ± this value around the episode. */
  assistWindowSeconds?: number;
  /** A slot must stay dead this long before a provisional death sticks. */
  flickerSeconds?: number;
};

export const ENEMY_DEATH_RETAIN_SECONDS = 6;
export const ENEMY_DEATH_PAIR_SECONDS = 1.5;
export const ENEMY_DEATH_FLICKER_SECONDS = 0.3;

type SlotTrack = {
  /** Last observed alive state, null until the first sample. */
  alive: boolean | null;
  /** When this slot was first seen dead in the current run. */
  deadSince: number | null;
};

export class EnemyDeathGate {
  #deaths: EnemyDeath[] = [];
  #slots: SlotTrack[] = [
    { alive: null, deadSince: null },
    { alive: null, deadSince: null },
    { alive: null, deadSince: null },
    { alive: null, deadSince: null },
  ];
  #lastCount: number | null = null;
  /**
   * Kills whose enemy death has not appeared on the HUD yet.  The feed reader
   * is fast and the icon lags by up to a second, so a kill usually arrives
   * first; without this queue every such kill would leave its death free for
   * a later assist.
   */
  #pendingKills: number[] = [];
  #nextId = 1;
  #sawData = false;
  #retain: number;
  #killWindow: number;
  #assistWindow: number;
  #flicker: number;

  constructor(options: EnemyDeathGateOptions = {}) {
    this.#retain = options.retainSeconds ?? ENEMY_DEATH_RETAIN_SECONDS;
    this.#killWindow = options.killWindowSeconds ?? ENEMY_DEATH_PAIR_SECONDS;
    this.#assistWindow = options.assistWindowSeconds ??
      ENEMY_DEATH_PAIR_SECONDS;
    this.#flicker = options.flickerSeconds ?? ENEMY_DEATH_FLICKER_SECONDS;
  }

  reset(): void {
    this.#deaths = [];
    this.#slots = this.#slots.map(() => ({ alive: null, deadSince: null }));
    this.#lastCount = null;
    this.#pendingKills = [];
    this.#sawData = false;
    this.#nextId = 1;
  }

  /**
   * True once the gate has seen at least one usable enemy reading.  Until
   * then no assist may be emitted: an offline / no-HUD run must fail closed
   * instead of counting every round badge.
   */
  get active(): boolean {
    return this.#sawData;
  }

  /** Enemy deaths still inside the retention window, oldest first. */
  recent(t: number): EnemyDeath[] {
    this.#prune(t);
    return this.#deaths.map((death) => ({ ...death }));
  }

  /**
   * Feed the four enemy slot states from the top HUD (true = alive).
   *
   * Returns the deaths that opened on this sample.  `null` means the ledger
   * has no reading for this frame and is ignored.
   */
  updateSlots(t: number, alive: readonly boolean[] | null): EnemyDeath[] {
    if (!alive || alive.length < this.#slots.length) return [];
    this.#sawData = true;
    const opened: EnemyDeath[] = [];
    for (let slot = 0; slot < this.#slots.length; slot++) {
      const state = this.#slots[slot];
      const now = alive[slot] === true;
      if (state.alive === null) {
        // First reading: initialise, never emit.  A battle that starts with
        // an enemy already dead is not a death we witnessed.
        state.alive = now;
        state.deadSince = now ? null : t;
        continue;
      }
      if (now) {
        // Back alive: a provisional death inside the flicker window was a
        // one-frame misread, and an unconsumed death can be retracted.
        if (state.deadSince !== null) {
          // Find this slot's most recent unconsumed death, not simply the
          // newest one: another slot may have died between the flicker and
          // this frame.
          for (let i = this.#deaths.length - 1; i >= 0; i--) {
            const death = this.#deaths[i];
            if (t - death.t > this.#flicker) break;
            if (death.slot !== slot || death.consumedBy !== null) continue;
            this.#deaths.splice(i, 1);
            break;
          }
        }
        state.alive = true;
        state.deadSince = null;
        continue;
      }
      if (state.alive && state.deadSince === null) {
        state.deadSince = t;
        const death: EnemyDeath = {
          id: this.#nextId++,
          t,
          slot,
          consumedBy: null,
        };
        this.#deaths.push(death);
        this.#pairPendingKill(death);
        opened.push({ ...death });
      }
      state.alive = false;
    }
    this.#prune(t);
    return opened;
  }

  /**
   * Fallback for runs without per-slot state: feed the aggregate alive count.
   * A drop opens `previous - current` deaths with `slot: null`.
   */
  updateCount(t: number, enemyAlive: number | null): EnemyDeath[] {
    if (enemyAlive === null || !Number.isFinite(enemyAlive)) return [];
    this.#sawData = true;
    const count = Math.max(0, Math.min(4, Math.round(enemyAlive)));
    const previous = this.#lastCount;
    this.#lastCount = count;
    if (previous === null || count >= previous) {
      this.#prune(t);
      return [];
    }
    const opened: EnemyDeath[] = [];
    for (let i = 0; i < previous - count; i++) {
      const death: EnemyDeath = {
        id: this.#nextId++,
        t,
        slot: null,
        consumedBy: null,
      };
      this.#deaths.push(death);
      this.#pairPendingKill(death);
      opened.push({ ...death });
    }
    this.#prune(t);
    return opened;
  }

  /**
   * Pair a feed kill with the nearest unconsumed death inside ±window.
   *
   * When the icon has not flipped yet the kill is queued and matched as soon
   * as the death appears, so a fast OCR row cannot free the death up for an
   * assist.
   */
  consumeKill(t: number): EnemyDeath | null {
    this.#prune(t);
    let best: EnemyDeath | null = null;
    let bestDist = Infinity;
    for (const death of this.#deaths) {
      if (death.consumedBy !== null) continue;
      const dist = Math.abs(death.t - t);
      if (dist > this.#killWindow || dist >= bestDist) continue;
      best = death;
      bestDist = dist;
    }
    if (best) {
      best.consumedBy = "kill";
      return { ...best };
    }
    this.#pendingKills.push(t);
    const horizon = t - this.#retain;
    this.#pendingKills = this.#pendingKills.filter((time) => time >= horizon);
    return null;
  }

  #pairPendingKill(death: EnemyDeath): void {
    let index = -1;
    let bestDist = Infinity;
    for (let i = 0; i < this.#pendingKills.length; i++) {
      const dist = Math.abs(this.#pendingKills[i] - death.t);
      if (dist > this.#killWindow || dist >= bestDist) continue;
      index = i;
      bestDist = dist;
    }
    if (index < 0) return;
    this.#pendingKills.splice(index, 1);
    death.consumedBy = "kill";
  }

  /**
   * Pair an assist marker episode with an unconsumed death inside
   * `[start - window, end + window]`.  Returns null when the marker has no
   * death to explain it, which is the whole point of the gate.
   */
  consumeAssist(startT: number, endT: number): EnemyDeath | null {
    const lo = startT - this.#assistWindow;
    const hi = endT + this.#assistWindow;
    this.#prune(Math.max(startT, endT));
    let best: EnemyDeath | null = null;
    let bestDist = Infinity;
    const middle = (startT + endT) / 2;
    for (const death of this.#deaths) {
      if (death.consumedBy !== null) continue;
      if (death.t < lo || death.t > hi) continue;
      const dist = Math.abs(death.t - middle);
      if (dist >= bestDist) continue;
      best = death;
      bestDist = dist;
    }
    if (best) best.consumedBy = "assist";
    return best ? { ...best } : null;
  }

  #prune(t: number): void {
    this.#deaths = this.#deaths.filter((death) => t - death.t <= this.#retain);
  }
}
