/**
 * Marker episodes: collapse per-frame YOLO hits into one event per badge.
 *
 * Pure state machine, deliberately free of ONNX and pixels: it is fed the
 * playfield clock plus one detection list per frame, and returns the badges
 * that just closed.  That makes it replayable from a JSON trace on CI without
 * a model, a GPU or a video.
 *
 * Association uses a velocity prediction plus a still-position fallback; a
 * badge that stays visible longer than `staticHudSeconds` is fixed HUD and is
 * dropped.  A badge that flickers across `maxGapSeconds` starts a second episode
 * at the same place, so every emitted episode is kept as a dedupe anchor and a
 * new episode inside `dedupeWindowSeconds` / `dedupeRadiusPct` of it is folded
 * into the same cluster instead of spending a second enemy death.
 *
 * Every episode that opens ends in exactly one counter (`stats`), which is what
 * the trace replay asserts: no episode can be silently swallowed.
 */

import {
  distancePx,
  type FrameSize,
  type NormPoint,
  type NormX,
  normX,
  type NormY,
  normY,
  pctOfHeight,
  type PlayfieldTimeSec,
  secondsBetween,
} from "./domain_types.ts";

/** One decoded marker box in normalised frame coordinates. */
export type MarkerDetection = {
  label: "kill" | "assist";
  score: number;
  x: NormX;
  y: NormY;
  /** Box width as a fraction of the frame width. */
  w: number;
  /** Box height as a fraction of the frame height. */
  h: number;
};

/** One marker badge, timed on the playfield clock. */
export type AssistEpisode = {
  /** Playfield instant of the badge's first hit. */
  startP: PlayfieldTimeSec;
  /** Playfield instant of the badge's last hit. */
  endP: PlayfieldTimeSec;
  x: NormX;
  y: NormY;
  /** Hits that voted for this marker. */
  votes: number;
  /** Mean confidence of those hits. */
  confidence: number;
};

export type EpisodeTrackerOptions = {
  /** A gap longer than this closes the badge. */
  maxGapSeconds?: number;
  /** A badge continuously visible this long is fixed HUD, not a splat. */
  staticHudSeconds?: number;
  /**
   * Association radius as a fraction of *each* normalised axis.
   *
   * Calibrated on the AB recordings as an isotropic normalised radius, so it is
   * compared without any pixel scaling (see `#linkRadius`).
   */
  linkDistancePct?: number;
  /** Minimum hits before a badge may be reported. */
  minVotes?: number;
  /** Same-badge dedupe window from the previous emit; `0` disables it. */
  dedupeWindowSeconds?: number;
  /** Same-badge radius as a fraction of the frame height. */
  dedupeRadiusPct?: number;
};

/**
 * Where every opened episode ended up.
 *
 * `opened === proposed + deduped + staticHud + weak + suppressed` holds at all
 * times: an episode that is tracked is either still open, or accounted for.
 */
export type EpisodeTrackerStats = {
  /** Episodes created from a hit that did not match an open badge. */
  opened: number;
  /** Episodes reported as a marker. */
  proposed: number;
  /** Episodes folded into a recently emitted badge. */
  deduped: number;
  /** Episodes dropped as fixed HUD (visible longer than `staticHudSeconds`). */
  staticHud: number;
  /** Episodes dropped for too few hits (`minVotes` / two frames). */
  weak: number;
  /** Open episodes dropped by `suppress()` at a scene boundary. */
  suppressed: number;
};

/** Default same-badge window: one badge life plus one analyzer frame. */
export const EPISODE_DEDUPE_SECONDS = 1.5;
/** Default same-badge radius as a fraction of the frame height (~18 px @360p). */
export const EPISODE_DEDUPE_RADIUS_PCT = 0.05;
/** Default association gap: a badge hit less often than this is closed. */
export const EPISODE_MAX_GAP_SECONDS = 1.0;
/**
 * Default fixed-HUD threshold.
 *
 * An assist badge lives ~1.5–2 s.  The previous `maxAgeSeconds` of 3 s was
 * evaluated from "now" *and* required `!aged` to emit, so every badge older than
 * `maxAge - maxGap` (2.0 s) was dead on arrival (D3).  Six seconds is longer
 * than any real badge and still catches the round HUD plate that never leaves.
 */
export const EPISODE_STATIC_HUD_SECONDS = 6.0;
/**
 * Default association radius, as a fraction of each normalised axis.
 *
 * The calibration is isotropic in normalised coordinates (0.09 of the width in
 * x, 0.09 of the height in y), which is why the tracker compares it without
 * pixel scaling at all.
 */
export const EPISODE_LINK_DISTANCE_PCT = 0.09;
/** Prediction floor: a tiny crop must not collapse association to zero radius. */
export const EPISODE_LINK_FLOOR_PX = 10;
/** Still-position floor, kept from the pre-refactor calibration. */
export const EPISODE_LINK_STILL_FLOOR_PX = 16;
/** The still-position fallback is this much more forgiving than the prediction. */
export const EPISODE_LINK_STILL_FACTOR = 1.8;

/**
 * Distance between two normalised points, in normalised units.
 *
 * No frame dimension is involved: association is calibrated isotropically in
 * `0..1` space, and keeping it pixel-free is what makes `NormX * frameHeight`
 * impossible to write here.
 */
function normalisedDistance(a: NormPoint, b: NormPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

type OpenEpisode = {
  startP: PlayfieldTimeSec;
  lastP: PlayfieldTimeSec;
  x: NormX;
  y: NormY;
  /** Normalised units per second. */
  vx: number;
  vy: number;
  frames: number;
  votes: number;
  score: number;
};

/** Anchor of a badge that was just emitted: one per marker. */
type EmittedCluster = {
  x: NormX;
  y: NormY;
  /** Playfield instant of the marker's last hit. */
  endP: PlayfieldTimeSec;
};

export class AssistEpisodeTracker {
  #open: OpenEpisode[] = [];
  /** Recently emitted badges; a re-detection near one is not a new assist. */
  #recentEmits: EmittedCluster[] = [];
  #stats: EpisodeTrackerStats = {
    opened: 0,
    proposed: 0,
    deduped: 0,
    staticHud: 0,
    weak: 0,
    suppressed: 0,
  };
  #maxGap: number;
  #staticHud: number;
  #linkPct: number;
  #minVotes: number;
  #dedupeWindow: number;
  #dedupePct: number;

  constructor(options: EpisodeTrackerOptions = {}) {
    this.#maxGap = options.maxGapSeconds ?? EPISODE_MAX_GAP_SECONDS;
    this.#staticHud = options.staticHudSeconds ?? EPISODE_STATIC_HUD_SECONDS;
    this.#linkPct = options.linkDistancePct ?? EPISODE_LINK_DISTANCE_PCT;
    this.#minVotes = options.minVotes ?? 2;
    this.#dedupeWindow = options.dedupeWindowSeconds ??
      EPISODE_DEDUPE_SECONDS;
    this.#dedupePct = options.dedupeRadiusPct ?? EPISODE_DEDUPE_RADIUS_PCT;
  }

  get stats(): EpisodeTrackerStats {
    return { ...this.#stats };
  }

  /** Episodes folded into a recent marker instead of being reported. */
  get deduped(): number {
    return this.#stats.deduped;
  }

  get openCount(): number {
    return this.#open.length;
  }

  reset(): void {
    this.#open = [];
    this.#recentEmits = [];
    this.#stats = {
      opened: 0,
      proposed: 0,
      deduped: 0,
      staticHud: 0,
      weak: 0,
      suppressed: 0,
    };
  }

  /**
   * Drop every open episode (menu, result screen, session boundary).
   *
   * Returns how many were dropped so the caller's conservation ledger still
   * balances.
   */
  suppress(): number {
    const dropped = this.#open.length;
    this.#stats.suppressed += dropped;
    this.#open = [];
    this.#recentEmits = [];
    return dropped;
  }

  /**
   * Advance the tracker by one frame.
   *
   * Must be called on *every* frame, including frames without a detection: a
   * marker only becomes an event once it goes stale.  `now` is the playfield
   * clock, which freezes while the playfield is hidden, so a badge that is
   * behind an open map does not age.
   */
  tick(
    now: PlayfieldTimeSec,
    detections: readonly MarkerDetection[],
    frame: FrameSize,
  ): AssistEpisode[] {
    this.#pruneEmits(now);
    // Both radii are calibrated in normalised units; the pixel floors are
    // converted at the current crop height so they mean the same thing on any
    // frame size.
    const predictedRadius = Math.max(
      EPISODE_LINK_FLOOR_PX / frame.height,
      this.#linkPct,
    );
    const stillRadius = Math.max(
      EPISODE_LINK_STILL_FLOOR_PX / frame.height,
      this.#linkPct * EPISODE_LINK_STILL_FACTOR,
    );

    for (const detection of detections) {
      if (detection.label !== "assist") continue;
      let best: OpenEpisode | null = null;
      let bestDist = Infinity;
      for (const episode of this.#open) {
        const dt = secondsBetween(now, episode.lastP);
        if (dt > this.#maxGap) continue;
        // Both the predicted and the still distance stay in normalised units:
        // the association radius is calibrated that way, so no axis is scaled
        // and the PR #167 class of bug (`dx * frameHeight`) cannot recur here.
        const predictedX = normX(episode.x + episode.vx * dt);
        const predictedY = normY(episode.y + episode.vy * dt);
        const predictedDist = normalisedDistance(
          { x: detection.x, y: detection.y },
          { x: predictedX, y: predictedY },
        );
        const stillDist = normalisedDistance(
          { x: detection.x, y: detection.y },
          { x: episode.x, y: episode.y },
        );
        if (predictedDist > predictedRadius && stillDist > stillRadius) {
          continue;
        }
        const dist = Math.min(predictedDist, stillDist);
        if (dist >= bestDist) continue;
        best = episode;
        bestDist = dist;
      }
      if (!best) {
        best = {
          startP: now,
          lastP: now,
          x: detection.x,
          y: detection.y,
          vx: 0,
          vy: 0,
          // The creating frame already counts; `frames` gates the emit.
          frames: 1,
          votes: 0,
          score: 0,
        };
        this.#open.push(best);
        this.#stats.opened++;
      } else {
        const dt = Math.max(1e-3, secondsBetween(now, best.lastP));
        best.vx = best.vx * 0.5 +
          ((detection.x - best.x) / dt) * 0.5;
        best.vy = best.vy * 0.5 +
          ((detection.y - best.y) / dt) * 0.5;
      }
      if (now !== best.lastP) best.frames++;
      best.lastP = now;
      best.x = detection.x;
      best.y = detection.y;
      best.votes++;
      best.score += detection.score;
    }

    const out: AssistEpisode[] = [];
    const keep: OpenEpisode[] = [];
    for (const episode of this.#open) {
      // Lifetime is measured on the marker's own hits, never from "now": the
      // emit happens one `maxGap` after it disappears, so including that grace
      // would drop every badge that lived just under the threshold.
      const lifetime = secondsBetween(episode.lastP, episode.startP);
      if (lifetime > this.#staticHud) {
        // Continuously visible for `staticHudSeconds`: a HUD plate, not a splat.
        this.#stats.staticHud++;
        continue;
      }
      if (secondsBetween(now, episode.lastP) <= this.#maxGap) {
        keep.push(episode);
        continue;
      }
      // The badge is gone: this is its one chance to become an event.
      if (episode.frames < 2 || episode.votes < this.#minVotes) {
        this.#stats.weak++;
        continue;
      }
      const anchor = this.#matchRecentEmit(episode, frame);
      if (anchor) {
        this.#stats.deduped++;
        // Slide the cluster so a long flicker stays one event.
        anchor.endP = episode.lastP;
        anchor.x = episode.x;
        anchor.y = episode.y;
        continue;
      }
      this.#stats.proposed++;
      out.push({
        startP: episode.startP,
        endP: episode.lastP,
        x: episode.x,
        y: episode.y,
        votes: episode.votes,
        confidence: episode.votes > 0 ? episode.score / episode.votes : 0,
      });
      this.#recentEmits.push({
        x: episode.x,
        y: episode.y,
        endP: episode.lastP,
      });
    }
    this.#open = keep;
    return out;
  }

  /**
   * Drop dedupe anchors past the window (`0` disables the fold).
   *
   * The horizon exceeds the window because the fold is decided when the
   * successor goes stale, up to `maxGap` after its last hit, and the successor
   * may itself have lived for `staticHudSeconds`.
   */
  #pruneEmits(now: PlayfieldTimeSec): void {
    if (this.#dedupeWindow <= 0) {
      this.#recentEmits = [];
      return;
    }
    const horizon = this.#dedupeWindow + this.#staticHud + this.#maxGap;
    this.#recentEmits = this.#recentEmits.filter((cluster) =>
      secondsBetween(now, cluster.endP) <= horizon
    );
  }

  /**
   * Nearest recently emitted badge this episode continues, if any.
   *
   * Anchors are per-marker, so an interleaved second badge keeps its own window
   * instead of overwriting the latest emit (the single `#lastEmit` bug).
   */
  #matchRecentEmit(
    episode: OpenEpisode,
    frame: FrameSize,
  ): EmittedCluster | null {
    if (this.#dedupeWindow <= 0) return null;
    const radius = Math.max(12, pctOfHeight(this.#dedupePct, frame));
    let best: EmittedCluster | null = null;
    let bestDist = Infinity;
    for (const cluster of this.#recentEmits) {
      const gap = secondsBetween(episode.startP, cluster.endP);
      if (gap < 0 || gap > this.#dedupeWindow) continue;
      const dist = distancePx(
        { x: episode.x, y: episode.y },
        { x: cluster.x, y: cluster.y },
        frame,
      );
      if (dist > radius || dist >= bestDist) continue;
      best = cluster;
      bestDist = dist;
    }
    return best;
  }
}
