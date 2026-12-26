/**
 * Fixed-position special-weapon HUD events.
 *
 * The battle HUD draws one tile per player at eight fixed anchors (four allies
 * left of the battle timer, four enemies right of it).  The same native
 * 1120x120 strip that `camera.ts` feeds the icon ledger is read here at native
 * resolution, because the ready marker is a thin pastel bloom around the
 * weapon sticker and a 2x downscale smooths it into the tile art.
 *
 * What is measured, per tile, on the native strip:
 *
 *   glow     fraction of bright, low-saturation ("pastel") pixels.  A charging
 *            tile is the team's saturated ink colour; a ready tile blooms into
 *            a pale halo around the weapon sticker.  Scenery bleeding through
 *            the semi-transparent tile is not pastel for long, which is why the
 *            tracker also requires the state to persist across frames.
 *   dark     fraction of near-black pixels.  A splatted player's tile becomes
 *            a dark plate with a grey X, so a dark tile is never "ready".
 *
 * Nothing here is a template or a frame matcher: these are colour and luma
 * statistics of the tile window, thresholded by the state machine below.  The
 * consumer owns the map/death/alive context; this module only turns the strip
 * into slot state plus discrete events.
 *
 * Events:
 *   special_ready       slot false -> true (confirmed over several frames)
 *   special_used        slot true -> false while alive for >= 0.4 s
 *   death_with_special  the slot was ready and then its player was splatted
 *   wipeout             all four slots of one team down in the same wave
 */

import { TOP_HI_H, TOP_HI_W, TOP_TILE_H, TOP_TILE_W } from "./camera.ts";
import type { UiLang } from "./ocr.ts";

/**
 * Native top-HUD tiles as `camera.ts` packs them: four per row, allies on the
 * first row and enemies on the second, each `TOP_TILE_W x TOP_TILE_H` at native
 * scale.  Read the geometry from `camera.ts` instead of duplicating it.
 */
export const SPECIAL_TOP_W = TOP_HI_W;
export const SPECIAL_TOP_H = TOP_HI_H;

/** Tile window inside the packed strip. */
const TILE_W = TOP_TILE_W;
const TILE_H = TOP_TILE_H;

export type SpecialTileRead = {
  /** Pastel (bright, low-saturation) fraction of the tile window. */
  glow: number;
  /** Near-black fraction of the tile window (splatted tile). */
  dark: number;
  /**
   * Saturated ink fraction.  The plate and the weapon sticker are always drawn
   * in the team colour, so this is how a drawn tile is told apart from a
   * white-out flash or a hidden HUD, where every tile reads pale.
   */
  plate: number;
};

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * Read the eight tiles of one native top strip.
 *
 * Returns `null` when the buffer is not the native strip size (for example a
 * caller that disabled the native crop), so the caller can skip the frame
 * instead of reading out of bounds.  Every second pixel is sampled: the tile
 * windows are 140 px wide and the halo is tens of pixels across, so the
 * half-resolution grid saves ~4x CPU without changing the decision.
 */
export function readSpecialTiles(
  top: Uint8Array,
): SpecialTileRead[] | null {
  if (top.byteLength < SPECIAL_TOP_W * SPECIAL_TOP_H * 3) return null;
  const out: SpecialTileRead[] = [];
  for (let index = 0; index < 8; index++) {
    const x0 = (index % 4) * TILE_W;
    const y0 = Math.floor(index / 4) * TILE_H;
    let pastel = 0;
    let dark = 0;
    let n = 0;
    let plate = 0;
    for (let y = y0; y < y0 + TILE_H; y += 2) {
      const row = y * SPECIAL_TOP_W;
      for (let x = x0; x < x0 + TILE_W; x += 2) {
        const i = (row + x) * 3;
        const r = top[i];
        const g = top[i + 1];
        const b = top[i + 2];
        const max = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const min = r < g ? (r < b ? r : b) : (g < b ? g : b);
        const luma = (r + g + b) / 3;
        n++;
        if (luma >= 185 && max > 0 && (max - min) / max <= 0.4) pastel++;
        if (luma < 60) dark++;
        if (max > 0 && luma >= 30 && luma <= 205 && (max - min) / max >= 0.45) {
          plate++;
        }
      }
    }
    out.push({
      glow: clamp01(pastel / Math.max(1, n)),
      dark: clamp01(dark / Math.max(1, n)),
      plate: clamp01(plate / Math.max(1, n)),
    });
  }
  return out;
}

export type SpecialSide = "self" | "enemy";

export type SpecialEvent =
  | {
    type: "special_ready";
    t: number;
    side: SpecialSide;
    /** 0..3 within the side, matching the top-HUD slot order. */
    slot: number;
  }
  | {
    type: "special_used";
    t: number;
    side: SpecialSide;
    slot: number;
  }
  | {
    type: "death_with_special";
    t: number;
    side: SpecialSide;
    slot: number;
    /**
     * The player's own tile, when the roster ledger has identified it.  `false`
     * also covers an unidentified player slot: a team death is still a team
     * death, it just cannot be attributed to the broadcaster.
     */
    personal: boolean;
  };

export type SpecialHudState = {
  /** Ally slots 0..3, top-HUD order (weapon range). */
  self: boolean[];
  /** Enemy slots 0..3, top-HUD order. */
  enemy: boolean[];
  selfCount: number;
  enemyCount: number;
};

export type SpecialHudOptions = {
  /** Absolute pastel glow that marks a ready tile even when its row is dim. */
  glowThreshold?: number;
  /** Glow above the quietest tile of the same row that marks a ready tile. */
  bloomThreshold?: number;
  /** Consecutive ready-leaning frames before a slot turns ready. */
  readyFrames?: number;
  /** A tile must look dark for this many frames to count as splatted. */
  darkFrames?: number;
  /** `true -> false` must persist this long, while alive, to be a use. */
  usedHoldSeconds?: number;
  /**
   * After a cast the gauge is empty, so a still-blooming tile must not re-arm.
   * A special cannot be ready again inside this window (the cheapest gauge in
   * the game needs far longer than this to fill).
   */
  usedRefractorySeconds?: number;
  /**
   * An icon ledger can blink A->D->A for one episode; keep a reported death
   * latched until the slot has been continuously alive for this long.
   */
  deathRearmSeconds?: number;
  /**
   * Ready evidence is kept for this long after the last confirming frame, so a
   * one-frame blink of the glow (a kill-cam flash, a screen wipe) neither mints
   * a ready nor a "used" event.
   */
  readyHoldSeconds?: number;
  /** Samples further apart than this are treated as a gap, not evidence. */
  maxStepSeconds?: number;
};

const DEFAULTS = {
  glowThreshold: 0.55,
  bloomThreshold: 0.16,
  readyFrames: 5,
  darkFrames: 2,
  usedHoldSeconds: 0.5,
  usedRefractorySeconds: 4,
  deathRearmSeconds: 1.5,
  readyHoldSeconds: 0.8,
  maxStepSeconds: 1.5,
};

type SlotTrack = {
  ready: boolean;
  /** Consecutive frames leaning ready. */
  up: number;
  /** Last frame the tile still looked ready. */
  lastReadyAt: number;
  /** First frame the tile stopped looking ready while the slot was ready. */
  downSince: number | null;
  /** Consecutive frames the tile looked dark. */
  dark: number;
  alive: boolean;
  /** First frame of the current alive run. */
  aliveSince: number;
  /** This death episode was already reported. */
  deathReported: boolean;
  /** Ready evidence is ignored until this timestamp (after a cast). */
  blockedUntil: number;
};

/**
 * Anti-flicker special-ready state machine for the eight top-HUD slots.
 *
 * The tracker never invents alive/dead: the icon ledger (or the caller's own
 * detector) supplies it.  When the X-map is open the strip is hidden, so the
 * caller pauses the tracker; a pause freezes every slot and never counts as
 * evidence, exactly like the roster ledger's "covered" frames.
 */
export class SpecialHudTracker {
  #opts: Required<SpecialHudOptions>;
  #slots: SlotTrack[];
  #lastT = -Infinity;

  constructor(opts: SpecialHudOptions = {}) {
    this.#opts = { ...DEFAULTS, ...opts };
    this.#slots = Array.from({ length: 8 }, () => this.#blank());
  }

  #blank(): SlotTrack {
    return {
      ready: false,
      up: 0,
      lastReadyAt: -Infinity,
      downSince: null,
      dark: 0,
      alive: true,
      aliveSince: -Infinity,
      deathReported: false,
      blockedUntil: -Infinity,
    };
  }

  reset(): void {
    this.#slots = Array.from({ length: 8 }, () => this.#blank());
    this.#lastT = -Infinity;
  }

  /** Current ready flags; the arrays are copies, safe to broadcast. */
  state(): SpecialHudState {
    const self = this.#slots.slice(0, 4).map((slot) => slot.ready);
    const enemy = this.#slots.slice(4, 8).map((slot) => slot.ready);
    return {
      self,
      enemy,
      selfCount: self.filter(Boolean).length,
      enemyCount: enemy.filter(Boolean).length,
    };
  }

  /**
   * One HUD frame.
   *
   * `alive` is the top-HUD slot state (`A`/`D`) from the icon ledger; omit it
   * to let the tile's own darkness decide.  `paused` freezes the machine (the
   * X-map, the result screen, a menu) and returns no events.
   */
  observe(
    t: number,
    reads: readonly SpecialTileRead[] | null,
    opts: {
      alive?: readonly string[] | null;
      paused?: boolean;
      personalSlot?: number | null;
    } = {},
  ): SpecialEvent[] {
    if (opts.paused || !reads || reads.length !== 8) {
      for (const track of this.#slots) {
        track.dark = 0;
        track.downSince = null;
      }
      return [];
    }
    const gap = t - this.#lastT;
    this.#lastT = t;
    const events: SpecialEvent[] = [];
    if (gap > this.#opts.maxStepSeconds) {
      // A long gap (paused map, a reconnect, a dropped frame) is not a
      // sustained drop: restart every slot's evidence window instead of
      // turning the first resumed frame into a `special_used`.
      for (const track of this.#slots) {
        track.up = 0;
        track.dark = 0;
        track.downSince = null;
        track.lastReadyAt = t;
      }
    }
    const personalSlot = opts.personalSlot ?? null;

    // The tiles sit on the world and are semi-transparent, so an absolute pale
    // threshold fires when a bright wall passes behind the HUD.  The four tiles
    // of one team share that background, so the least-glowing readable tile of
    // the row is the scenery reference: a ready tile blooms above it.
    const down = reads.map((read, i) => this.#darkNow(i, read, opts.alive));
    const reference = [0, 4].map((first) => {
      let min = Infinity;
      for (let index = first; index < first + 4; index++) {
        if (down[index]) continue;
        min = Math.min(min, reads[index].glow);
      }
      return Number.isFinite(min) ? min : 0;
    });

    for (let index = 0; index < 8; index++) {
      const track = this.#slots[index];
      const read = reads[index];
      const side: SpecialSide = index < 4 ? "self" : "enemy";
      const slot = index < 4 ? index : index - 4;
      const aliveNow = !down[index];
      const wasAlive = track.alive;
      if (!aliveNow) {
        // A splatted tile hides the gauge, so it is not evidence either way.
        if (wasAlive && track.ready && !track.deathReported) {
          track.deathReported = true;
          events.push({
            type: "death_with_special",
            t,
            side,
            slot,
            personal: personalSlot === index,
          });
        }
        track.alive = false;
        track.up = 0;
        continue;
      }
      if (!wasAlive) {
        track.alive = true;
        track.aliveSince = t;
        // Dying does not empty a full special gauge, so the ready state
        // survives the respawn and the hold window restarts at the respawn
        // frame instead of expiring during the death screen.
        track.downSince = null;
        track.up = 0;
        track.lastReadyAt = t;
      } else if (
        track.deathReported &&
        t - track.aliveSince >= this.#opts.deathRearmSeconds
      ) {
        // Alive long enough that the next X is a genuinely new death.
        track.deathReported = false;
      }
      if (t < track.blockedUntil) {
        track.up = 0;
        continue;
      }

      const bloom = read.glow - reference[index < 4 ? 0 : 1];
      const drawn = read.plate >= 0.06;
      const evidence = drawn && read.dark < 0.35 &&
        (bloom >= this.#opts.bloomThreshold ||
          read.glow >= this.#opts.glowThreshold);
      if (evidence) {
        track.up++;
        track.lastReadyAt = t;
        track.downSince = null;
        if (!track.ready && track.up >= this.#opts.readyFrames) {
          track.ready = true;
          events.push({ type: "special_ready", t, side, slot });
        }
        continue;
      }

      track.up = 0;
      if (!track.ready) continue;
      if (!drawn || read.dark >= 0.35) {
        // A covered tile cannot establish that the gauge was spent.
        track.downSince = null;
        continue;
      }
      // A short blink keeps the slot ready; a sustained drop while alive is
      // the special being used.
      if (t - track.lastReadyAt < this.#opts.readyHoldSeconds) continue;
      if (track.downSince === null) {
        track.downSince = t;
        continue;
      }
      const held = t - track.downSince;
      if (held >= this.#opts.usedHoldSeconds) {
        track.ready = false;
        track.downSince = null;
        track.blockedUntil = t + this.#opts.usedRefractorySeconds;
        events.push({ type: "special_used", t, side, slot });
      }
    }
    return events;
  }

  /** True when the slot's tile looks splatted for this frame. */
  #darkNow(
    index: number,
    read: SpecialTileRead,
    alive: readonly string[] | null | undefined,
  ): boolean {
    const track = this.#slots[index];
    const code = alive?.[index]?.toUpperCase();
    if (code === "D") track.dark = this.#opts.darkFrames;
    else if (code === "A" || read.dark < 0.35) track.dark = 0;
    else track.dark++;
    return track.dark >= this.#opts.darkFrames;
  }
}

export type WipeoutEvent = {
  type: "wipeout";
  t: number;
  side: SpecialSide;
};

export type WipeoutOptions = {
  /** A zero count must persist this long before it counts (debounce). */
  confirmSeconds?: number;
  /** Minimum time between two wipeouts of the same team (per wave). */
  cooldownSeconds?: number;
};

type WaveTrack = {
  zeroSince: number | null;
  fired: boolean;
  lastWipeoutAt: number;
  /** The side has been observed alive at least once in this battle. */
  seenPositive: boolean;
};

/**
 * Team wipeout latch.
 *
 * A wipeout is the alive count of one side reaching zero and staying there,
 * after having been observed above zero in this battle.  The debounce keeps a
 * one-frame icon misread from firing, and the per-side cooldown keeps the same
 * wave from firing again when a respawned player is immediately read dead.
 * The `seenPositive` latch is what makes the pre-battle frames safe: while the
 * top HUD fades in, every slot can read dead for well over the debounce window,
 * and that zero must never mint a "wipeout" before the battle starts.
 */
export class WipeoutLatch {
  #opts: Required<WipeoutOptions>;
  #self: WaveTrack = {
    zeroSince: null,
    fired: false,
    lastWipeoutAt: -Infinity,
    seenPositive: false,
  };
  #enemy: WaveTrack = {
    zeroSince: null,
    fired: false,
    lastWipeoutAt: -Infinity,
    seenPositive: false,
  };

  constructor(opts: WipeoutOptions = {}) {
    this.#opts = {
      confirmSeconds: opts.confirmSeconds ?? 0.3,
      cooldownSeconds: opts.cooldownSeconds ?? 10,
    };
  }

  reset(): void {
    this.#self = {
      zeroSince: null,
      fired: false,
      lastWipeoutAt: -Infinity,
      seenPositive: false,
    };
    this.#enemy = {
      zeroSince: null,
      fired: false,
      lastWipeoutAt: -Infinity,
      seenPositive: false,
    };
  }

  /** One alive-count frame; returns the wipeout events that became final. */
  update(
    t: number,
    alive: { self: number; enemy: number },
    active = true,
  ): WipeoutEvent[] {
    const events: WipeoutEvent[] = [];
    if (!active) {
      this.#self.zeroSince = null;
      this.#enemy.zeroSince = null;
      return events;
    }
    for (
      const [side, track, count] of [
        ["self", this.#self, alive.self],
        ["enemy", this.#enemy, alive.enemy],
      ] as const
    ) {
      if (count > 0) {
        track.zeroSince = null;
        track.fired = false;
        track.seenPositive = true;
        continue;
      }
      // A zero before this side was ever seen alive (HUD fade-in, loading
      // screen, a reconnect mid-respawn) is not a wipeout.
      if (!track.seenPositive) continue;
      if (track.fired) continue;
      if (track.zeroSince === null) {
        track.zeroSince = t;
        continue;
      }
      if (t - track.zeroSince < this.#opts.confirmSeconds) continue;
      if (t - track.lastWipeoutAt < this.#opts.cooldownSeconds) {
        track.fired = true;
        continue;
      }
      track.fired = true;
      track.lastWipeoutAt = t;
      events.push({ type: "wipeout", t, side });
    }
    return events;
  }
}

/**
 * Clean one death-banner killer segment.
 *
 * The deaths are read as the sentence the game drew, so the segment still
 * carries the language's frame: `被 <name> 击倒`, `<name> にやられた`,
 * `Splatted by <name>!`.  Only the frame is stripped; the name itself is kept
 * verbatim (arbitrary script, spaces, digits).  A segment that is only a
 * weapon/verb or only punctuation becomes `null` so the caller can leave the
 * optional field out instead of eventing `"击倒"` as a player.
 */
export function cleanKiller(
  raw: string | null | undefined,
  lang: UiLang = "zh-Hans",
): string | null {
  if (!raw) return null;
  let text = raw.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!text) return null;
  text = text.replace(/^[「『"'“”‘’(\[]+/, "").replace(/[」』"'“”‘’)\]]+$/, "");

  if (lang === "ja") {
    text = text
      .replace(
        /(?:に|が)?(?:やられた|やられました|倒された|撃たれた|殺された).*$/u,
        "",
      )
      .replace(/^(?:やられた|やられました)[:：]?/u, "");
  } else if (lang === "en") {
    text = text
      .replace(/^.*?platted\s*by\s+/i, "")
      .replace(/^by\s+/i, "")
      .replace(/[!,.\s]+$/u, "");
  } else {
    text = text
      .replace(/^被|^遭|^因\s*/u, "")
      .replace(
        /(?:\s*而)?(?:击倒|擊倒|击败|擊敗|击飞|擊飛|打飞|打飛|阵亡|陣亡)(?:了你|了你|你|了)?/gu,
        "",
      )
      .replace(/^[的地得了]+/u, "");
  }

  text = text
    .replace(/[\p{P}\p{S}]+$/gu, "")
    .replace(/^[\p{P}\p{S}]+/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  // Only the sentence frame was left (`Splatted by`, `やられた`): no killer.
  if (/^(?:splatted\s*by|by|killed\s*by)$/i.test(text)) return null;
  // A lone verb/particle (or the whole sentence) is not a name.
  if ([...text].length > 32) return null;
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  return text;
}
