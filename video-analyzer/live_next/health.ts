/**
 * Live pipeline health verdict.
 *
 * The Live page used to paint a green "running smoothly" pill whenever the
 * queue was short and no frame had been counted as dropped.  A saturated CPU
 * does neither: ffmpeg stalls because the JavaScript thread is busy with ONNX
 * inference, so the queue stays empty and nothing is "dropped" while the
 * analysis falls seconds behind the game.  This module derives the verdict from
 * what the streamer actually experiences: how old the analysed picture is, how
 * long a frame takes against its budget, and how many frames per second really
 * reach the models.
 *
 * The logic is pure and lives here (not in `server.ts` or `gui/live.go`) so the
 * server, the GUI and the tests agree on one definition of "lagging".
 */

/** No backlog, frames keep up with the requested rate. */
export const LIVE_HEALTH_SMOOTH = "smooth";
/** Server is up but not one frame has been analysed yet. */
export const LIVE_HEALTH_WAITING = "waiting";
/** Analysis trails the game or cannot keep up with the frame budget. */
export const LIVE_HEALTH_LAGGING = "lagging";
/** Frames are being discarded (upstream capture or the pipeline itself). */
export const LIVE_HEALTH_DROPPING = "dropping";

export type LiveHealthStatus =
  | typeof LIVE_HEALTH_SMOOTH
  | typeof LIVE_HEALTH_WAITING
  | typeof LIVE_HEALTH_LAGGING
  | typeof LIVE_HEALTH_DROPPING;

export type LiveHealthReason =
  | "capture"
  | "capture_blocked"
  | "stall"
  | "lag"
  | "processing"
  | "throughput"
  | "queue"
  | "dropped";

/** An analysed frame that is a full second old is already unwatchable. */
export const HEALTH_LAG_MS = 1000;
/** No frame reached the pipeline for this long: the picture is frozen. */
export const HEALTH_STALL_MS = 2000;
/**
 * A single frame read/arrival that blocks this long (or one currently blocked
 * read) is a capture-link stall, not normal CPU jitter. At 10 fps it already
 * skips several frames and can silently lose a death/kill event.
 */
export const HEALTH_CAPTURE_READ_MS = 500;
/** How long a capture-block warning stays active after the last slow read. */
export const HEALTH_CAPTURE_WINDOW_MS = 10_000;
/** More than this much video time queued means the backlog cannot drain. */
export const HEALTH_QUEUE_MS = 600;
/** Below this share of the requested rate the overlay visibly stutters. */
export const HEALTH_FPS_RATIO = 0.7;
/** Fallback when the configured rate is missing, matching `--fps 10`. */
export const HEALTH_DEFAULT_TARGET_FPS = 10;
/**
 * Frames that must have been processed before the verdict is trusted. Model
 * warm-up and the first decode are not representative, so a fresh pipeline
 * reports smooth instead of flashing a lag warning on startup.
 */
export const HEALTH_MIN_FRAMES = 4;

/** The slice of `PipelineState` the verdict reads. */
export type PipelineHealthSample = {
  /** Configured analysis rate (`--fps`). */
  fps?: number;
  /** Seconds of wall clock between the analysed frame and now. */
  lag_ms?: number;
  /** Wall time a frame spends in `process()`, smoothed. */
  process_ms?: number;
  /** Frames actually processed per wall-clock second. */
  effective_fps?: number;
  /** Video time still queued behind the current frame. */
  queue_ms?: number;
  /** Raw frames discarded inside this process (mailbox/buffer). */
  dropped_frames?: number;
  /**
   * Frames ffmpeg/dshow dropped upstream and never delivered here. Those never
   * touch the mailbox, so they must be judged separately.
   */
  capture_dropped_frames?: number;
  /** Upstream drops inside the trailing 5 s window. */
  capture_drops_recent?: number;
  /** Duration of the most recent frame read/wait, in ms. */
  capture_read_ms?: number;
  /** Largest observed frame read/wait, in ms. */
  capture_max_read_ms?: number;
  /** Reads at or above the block threshold since startup. */
  capture_blocked_reads?: number;
  /** Slow reads still inside the trailing warning window. */
  capture_blocked_recent?: number;
  /** Consecutive slow reads ending at the latest frame. */
  capture_blocked_consecutive?: number;
  /** Cumulative time spent in slow reads, in ms. */
  capture_blocked_total_ms?: number;
  /** Current in-flight read/wait duration, in ms (0 when not waiting). */
  capture_current_block_ms?: number;
  /** Frames processed since the pipeline started. */
  frames?: number;
  /** Milliseconds since the last frame finished; -1 when none arrived yet. */
  last_frame_age_ms?: number;
};

export type LiveHealthReport = {
  status: LiveHealthStatus;
  reason: LiveHealthReason | null;
  lag_ms: number;
  process_ms: number;
  frame_budget_ms: number;
  target_fps: number;
  /** Measured processing rate (0 until it can be measured). */
  fps_actual: number;
  /** Frames processed since the pipeline started. */
  frames_total: number;
  /** Milliseconds since the last frame finished; -1 when none arrived yet. */
  last_frame_age_ms: number;
  /** Upstream (ffmpeg/dshow) drops: session total and trailing 5 s window. */
  capture_dropped_frames: number;
  capture_drops_recent: number;
  /** Frame read/wait latency and capture-link blockage health. */
  capture_read_ms: number;
  capture_max_read_ms: number;
  capture_blocked_reads: number;
  capture_blocked_recent: number;
  capture_blocked_consecutive: number;
  capture_blocked_total_ms: number;
  capture_current_block_ms: number;
  capture_warning: boolean;
  queue_ms: number;
  dropped_frames: number;
};

function nonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

/**
 * Decides the pill colour and the number shown next to it.
 *
 * `wallClock: false` is offline replay (`--no-realtime`): there is no live
 * picture to trail, so a slow frame is expected and must not warn. The measured
 * numbers are still reported for the diagnostics panel.
 */
export function evaluateLiveHealth(
  sample: PipelineHealthSample,
  opts: { wallClock?: boolean } = {},
): LiveHealthReport {
  const targetFps = positive(sample.fps, HEALTH_DEFAULT_TARGET_FPS);
  const lagMs = Math.round(nonNegative(sample.lag_ms));
  const processMs = Math.round(nonNegative(sample.process_ms));
  const fpsActual = Math.round(nonNegative(sample.effective_fps) * 10) / 10;
  const queueMs = Math.round(nonNegative(sample.queue_ms));
  const droppedFrames = Math.round(nonNegative(sample.dropped_frames));
  const framesTotal = Math.round(nonNegative(sample.frames));
  const captureDrops = Math.round(nonNegative(sample.capture_dropped_frames));
  const captureRecent = Math.round(nonNegative(sample.capture_drops_recent));
  const captureRead = Math.round(nonNegative(sample.capture_read_ms));
  const captureMaxRead = Math.round(nonNegative(sample.capture_max_read_ms));
  const captureBlockedReads = Math.round(
    nonNegative(sample.capture_blocked_reads),
  );
  const captureBlockedRecent = Math.round(
    nonNegative(sample.capture_blocked_recent),
  );
  const captureBlockedConsecutive = Math.round(
    nonNegative(sample.capture_blocked_consecutive),
  );
  const captureBlockedTotal = Math.round(
    nonNegative(sample.capture_blocked_total_ms),
  );
  const captureCurrentBlock = Math.round(
    nonNegative(sample.capture_current_block_ms),
  );
  const hasCaptureMonitor = sample.capture_blocked_reads !== undefined ||
    sample.capture_blocked_recent !== undefined ||
    sample.capture_blocked_consecutive !== undefined;
  const captureBlocked = captureCurrentBlock >= HEALTH_CAPTURE_READ_MS ||
    captureBlockedRecent > 0 ||
    captureBlockedConsecutive >= 2 ||
    (!hasCaptureMonitor && captureRead >= HEALTH_CAPTURE_READ_MS);
  const lastFrameAge = typeof sample.last_frame_age_ms === "number" &&
      sample.last_frame_age_ms >= 0
    ? Math.round(sample.last_frame_age_ms)
    : framesTotal > 0
    ? 0
    : -1;
  const report: LiveHealthReport = {
    status: LIVE_HEALTH_SMOOTH,
    reason: null,
    lag_ms: lagMs,
    process_ms: processMs,
    frame_budget_ms: Math.round(1000 / targetFps),
    target_fps: targetFps,
    fps_actual: fpsActual,
    frames_total: framesTotal,
    last_frame_age_ms: lastFrameAge,
    capture_dropped_frames: captureDrops,
    capture_drops_recent: captureRecent,
    capture_read_ms: captureRead,
    capture_max_read_ms: captureMaxRead,
    capture_blocked_reads: captureBlockedReads,
    capture_blocked_recent: captureBlockedRecent,
    capture_blocked_consecutive: captureBlockedConsecutive,
    capture_blocked_total_ms: captureBlockedTotal,
    capture_current_block_ms: captureCurrentBlock,
    capture_warning: opts.wallClock === false ? false : captureBlocked,
    queue_ms: queueMs,
    dropped_frames: droppedFrames,
  };
  // Before the first frame there is nothing to call smooth. The GUI shows
  // "waiting for picture" instead of a green pill while models warm up.
  if (typeof sample.frames === "number" && framesTotal === 0) {
    return { ...report, status: LIVE_HEALTH_WAITING };
  }
  if (opts.wallClock === false) return report;
  // A blocked frame read is the OBS GPU / capture-link failure mode (Windows
  // video adapter error 43 can freeze OBS Virtual Camera for seconds). It can
  // lose a death/kill completely without producing a single dropped line, so
  // warn explicitly and outrank the warm-up exemption.
  if (captureBlocked) {
    return {
      ...report,
      status: LIVE_HEALTH_DROPPING,
      reason: "capture_blocked",
      capture_warning: true,
    };
  }
  // Frames ffmpeg already threw away are the root cause when the CPU starves:
  // they never reach the mailbox, so every counter inside this process is 0.
  // This is evidence, not warm-up noise, so it outranks the warm-up exemption
  // even on frames 1-3 (a capture that starts dropping immediately must warn).
  if (captureRecent > 0) {
    return { ...report, status: LIVE_HEALTH_DROPPING, reason: "capture" };
  }
  // No new frame for two seconds means the picture is frozen, not "a bit slow".
  // A frame that arrived and then stalled is also real evidence during warm-up.
  if (lastFrameAge >= HEALTH_STALL_MS) {
    return { ...report, status: LIVE_HEALTH_LAGGING, reason: "stall" };
  }
  // Startup is not evidence: model warm-up makes the first frames slow, so it
  // only exempts the per-frame numbers below (lag, process time, measured fps).
  if (typeof sample.frames === "number" && framesTotal < HEALTH_MIN_FRAMES) {
    return report;
  }
  // A growing picture age is the symptom the streamer sees first, so it wins
  // over the cause (slow inference, short throughput) when both are present.
  if (lagMs >= HEALTH_LAG_MS) {
    return { ...report, status: LIVE_HEALTH_LAGGING, reason: "lag" };
  }
  if (processMs > report.frame_budget_ms) {
    return { ...report, status: LIVE_HEALTH_LAGGING, reason: "processing" };
  }
  // `fps_actual === 0` means "not measured yet", never "zero fps".
  if (fpsActual > 0 && fpsActual < targetFps * HEALTH_FPS_RATIO) {
    return { ...report, status: LIVE_HEALTH_LAGGING, reason: "throughput" };
  }
  if (queueMs > HEALTH_QUEUE_MS) {
    return { ...report, status: LIVE_HEALTH_LAGGING, reason: "queue" };
  }
  if (droppedFrames > 0) {
    return { ...report, status: LIVE_HEALTH_DROPPING, reason: "dropped" };
  }
  return report;
}

export type CaptureReadReport = {
  /** Duration of the latest frame read/wait, in ms. */
  last_read_ms: number;
  /** Largest observed frame read/wait, in ms. */
  max_read_ms: number;
  /** Slow reads (>= threshold) since startup. */
  blocked_reads: number;
  /** Slow reads still inside the trailing warning window. */
  blocked_recent: number;
  /** Consecutive slow reads ending at the latest frame. */
  consecutive_blocked: number;
  /** Cumulative ms spent in slow reads. */
  blocked_total_ms: number;
  /** Current in-flight read/wait duration, in ms (0 if not waiting). */
  current_block_ms: number;
  /** True while a slow read is recent or currently blocked. */
  warning: boolean;
};

/**
 * Tracks frame read/arrival latency and consecutive stalls from the capture
 * loop. A normal 10 fps read is ~100 ms (well under the 500 ms threshold);
 * a blocked OBS/GPU read shows up immediately while it is still in flight
 * (`beginWait` + `snapshot`) and stays visible for the trailing window after
 * the frame finally arrives, then recovers without a restart.
 */
export class CaptureReadMonitor {
  #thresholdMs: number;
  #windowMs: number;
  #blockedTimes: number[] = [];
  #lastReadMs = 0;
  #maxReadMs = 0;
  #blockedReads = 0;
  #blockedTotalMs = 0;
  #consecutiveBlocked = 0;
  #waitStartedAt: number | null = null;

  constructor(
    thresholdMs = HEALTH_CAPTURE_READ_MS,
    windowMs = HEALTH_CAPTURE_WINDOW_MS,
  ) {
    this.#thresholdMs = Number.isFinite(thresholdMs) && thresholdMs > 0
      ? thresholdMs
      : HEALTH_CAPTURE_READ_MS;
    this.#windowMs = Number.isFinite(windowMs) && windowMs >= 500
      ? windowMs
      : HEALTH_CAPTURE_WINDOW_MS;
  }

  get thresholdMs(): number {
    return this.#thresholdMs;
  }

  get windowMs(): number {
    return this.#windowMs;
  }

  /** Mark the capture loop as currently waiting for the next frame. */
  beginWait(now = performance.now()): void {
    if (!Number.isFinite(now)) return;
    if (this.#waitStartedAt === null) this.#waitStartedAt = now;
  }

  /** Observe one completed frame read/wait and return the updated report. */
  observe(readMs: number, now = performance.now()): CaptureReadReport {
    this.#waitStartedAt = null;
    if (!Number.isFinite(readMs)) return this.snapshot(now);
    const value = Math.max(0, readMs);
    this.#lastReadMs = value;
    if (value > this.#maxReadMs) this.#maxReadMs = value;
    if (value >= this.#thresholdMs) {
      this.#blockedReads++;
      this.#blockedTotalMs += value;
      this.#consecutiveBlocked++;
      if (Number.isFinite(now)) {
        this.#blockedTimes.push(now);
        this.#prune(now);
      }
    } else {
      this.#consecutiveBlocked = 0;
    }
    return this.snapshot(now);
  }

  /** Snapshot at `now`, including an in-flight blocked wait. */
  snapshot(now = performance.now()): CaptureReadReport {
    if (Number.isFinite(now)) this.#prune(now);
    const currentBlock = this.#waitStartedAt !== null && Number.isFinite(now)
      ? Math.max(0, now - this.#waitStartedAt)
      : 0;
    const recent = this.#blockedTimes.length;
    const warning = currentBlock >= this.#thresholdMs || recent > 0;
    return {
      last_read_ms: Math.round(this.#lastReadMs),
      max_read_ms: Math.round(this.#maxReadMs),
      blocked_reads: this.#blockedReads,
      blocked_recent: recent,
      consecutive_blocked: this.#consecutiveBlocked,
      blocked_total_ms: Math.round(this.#blockedTotalMs),
      current_block_ms: Math.round(currentBlock),
      warning,
    };
  }

  reset(): void {
    this.#blockedTimes = [];
    this.#lastReadMs = 0;
    this.#maxReadMs = 0;
    this.#blockedReads = 0;
    this.#blockedTotalMs = 0;
    this.#consecutiveBlocked = 0;
    this.#waitStartedAt = null;
  }

  #prune(now: number): void {
    const cutoff = now - this.#windowMs;
    while (this.#blockedTimes.length > 0 && this.#blockedTimes[0] < cutoff) {
      this.#blockedTimes.shift();
    }
  }
}

/**
 * Trailing-window frame rate.
 *
 * Counting frames since start would average a startup stall into the rest of
 * the session; a slow CPU has to show up within a few seconds.
 */
export class FrameRateMeter {
  #times: number[] = [];
  #windowMs: number;
  #minSamples: number;

  constructor(windowMs = 3000, minSamples = 4) {
    this.#windowMs = Math.max(500, windowMs);
    this.#minSamples = Math.max(2, minSamples);
  }

  /** Records one processed frame and returns the current rate. */
  tick(now: number): number {
    if (!Number.isFinite(now)) return this.current(now);
    this.#times.push(now);
    this.#prune(now);
    return this.current(now);
  }

  /** Rate over the samples still inside the window; 0 until measurable. */
  current(now: number): number {
    this.#prune(now);
    if (this.#times.length < this.#minSamples) return 0;
    const first = this.#times[0];
    const span = now - first;
    if (!(span > 0)) return 0;
    return ((this.#times.length - 1) * 1000) / span;
  }

  reset(): void {
    this.#times = [];
  }

  #prune(now: number): void {
    const cutoff = now - this.#windowMs;
    while (this.#times.length > 0 && this.#times[0] < cutoff) {
      this.#times.shift();
    }
  }
}

/**
 * Exponential moving average for per-frame wall time.
 *
 * One 400 ms ONNX stall must not turn the pill yellow forever, but a CPU that
 * is consistently over budget must not be hidden by the fast frames either.
 */
export class Ewma {
  #alpha: number;
  #value: number | null = null;

  constructor(alpha = 0.25) {
    this.#alpha = Math.min(1, Math.max(0.01, alpha));
  }

  /** Adds a sample and returns the smoothed value. */
  push(value: number): number {
    if (!Number.isFinite(value) || value < 0) return this.value;
    this.#value = this.#value === null
      ? value
      : this.#value + this.#alpha * (value - this.#value);
    return this.#value;
  }

  get value(): number {
    return this.#value ?? 0;
  }

  reset(): void {
    this.#value = null;
  }
}
