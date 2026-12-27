import { assertEquals } from "../../dev_deps.ts";
import {
  CaptureReadMonitor,
  evaluateLiveHealth,
  Ewma,
  FrameRateMeter,
  HEALTH_CAPTURE_READ_MS,
  HEALTH_CAPTURE_WINDOW_MS,
  HEALTH_FPS_RATIO,
  HEALTH_LAG_MS,
  HEALTH_QUEUE_MS,
  HEALTH_STALL_MS,
  LIVE_HEALTH_DROPPING,
  LIVE_HEALTH_LAGGING,
  LIVE_HEALTH_SMOOTH,
  LIVE_HEALTH_WAITING,
} from "./health.ts";

const SMOOTH_FRAME = {
  fps: 10,
  lag_ms: 120,
  process_ms: 42,
  effective_fps: 9.8,
};

Deno.test("a keeping-up pipeline stays smooth", () => {
  const report = evaluateLiveHealth(SMOOTH_FRAME);
  assertEquals(report.status, LIVE_HEALTH_SMOOTH);
  assertEquals(report.reason, null);
  assertEquals(report.frame_budget_ms, 100);
  assertEquals(report.target_fps, 10);
  assertEquals(report.fps_actual, 9.8);
});

Deno.test("before the first frame the verdict is waiting, never smooth", () => {
  // /healthz is readable the moment the server binds, long before the first
  // frame; a green pill there is the startup half of the false-smooth bug.
  const report = evaluateLiveHealth({
    fps: 10,
    frames: 0,
    last_frame_age_ms: -1,
  });
  assertEquals(report.status, LIVE_HEALTH_WAITING);
  assertEquals(report.frames_total, 0);
  assertEquals(report.last_frame_age_ms, -1);
  assertEquals(report.fps_actual, 0);

  const first = evaluateLiveHealth({
    fps: 10,
    frames: 1,
    lag_ms: 40,
    process_ms: 30,
    effective_fps: 10,
  });
  assertEquals(first.frames_total, 1);
  assertEquals(first.status, LIVE_HEALTH_SMOOTH);
});

Deno.test("a picture trail of one second is lagging, not smooth", () => {
  // The production failure: CPU saturated, no queue and no drops, but the
  // analysed frame is seconds behind the game.
  const report = evaluateLiveHealth({
    ...SMOOTH_FRAME,
    lag_ms: HEALTH_LAG_MS,
    queue_ms: 0,
    dropped_frames: 0,
  });
  assertEquals(report.status, LIVE_HEALTH_LAGGING);
  assertEquals(report.reason, "lag");
  assertEquals(report.lag_ms, HEALTH_LAG_MS);

  const below = evaluateLiveHealth({
    ...SMOOTH_FRAME,
    lag_ms: HEALTH_LAG_MS - 1,
  });
  assertEquals(below.status, LIVE_HEALTH_SMOOTH);
});

Deno.test("no frame for two seconds is a stall", () => {
  const report = evaluateLiveHealth({
    ...SMOOTH_FRAME,
    last_frame_age_ms: HEALTH_STALL_MS,
  });
  assertEquals(report.status, LIVE_HEALTH_LAGGING);
  assertEquals(report.reason, "stall");
  assertEquals(report.last_frame_age_ms, HEALTH_STALL_MS);

  const fresh = evaluateLiveHealth({
    ...SMOOTH_FRAME,
    last_frame_age_ms: HEALTH_STALL_MS - 1,
  });
  assertEquals(fresh.status, LIVE_HEALTH_SMOOTH);
});

Deno.test("upstream capture drops are yellow even with a clean mailbox", () => {
  // SpaceI5-950: dshow dropped 1546 + 12148 frames before the app saw them, so
  // queue_depth and dropped_frames stayed 0 while 99 % of the game was lost.
  const report = evaluateLiveHealth({
    fps: 10,
    lag_ms: 60,
    process_ms: 40,
    effective_fps: 3.7,
    queue_ms: 0,
    dropped_frames: 0,
    capture_dropped_frames: 13694,
    capture_drops_recent: 250,
    frames: 900,
  });
  assertEquals(report.status, LIVE_HEALTH_DROPPING);
  assertEquals(report.reason, "capture");
  assertEquals(report.capture_dropped_frames, 13694);
  assertEquals(report.capture_drops_recent, 250);

  // Drops that stopped more than a window ago no longer warn.
  const recovered = evaluateLiveHealth({
    ...SMOOTH_FRAME,
    capture_dropped_frames: 13694,
    capture_drops_recent: 0,
  });
  assertEquals(recovered.status, LIVE_HEALTH_SMOOTH);
});

Deno.test("process time over the frame budget is lagging", () => {
  const report = evaluateLiveHealth({
    fps: 10,
    lag_ms: 200,
    process_ms: 240,
    effective_fps: 4.2,
  });
  assertEquals(report.status, LIVE_HEALTH_LAGGING);
  assertEquals(report.reason, "processing");
  assertEquals(report.process_ms, 240);
  assertEquals(report.frame_budget_ms, 100);
});

Deno.test("throughput far under the target rate is lagging", () => {
  const report = evaluateLiveHealth({
    fps: 10,
    lag_ms: 300,
    process_ms: 60,
    effective_fps: 10 * HEALTH_FPS_RATIO - 1,
  });
  assertEquals(report.status, LIVE_HEALTH_LAGGING);
  assertEquals(report.reason, "throughput");

  const ok = evaluateLiveHealth({
    ...SMOOTH_FRAME,
    effective_fps: 10 * HEALTH_FPS_RATIO,
  });
  assertEquals(ok.status, LIVE_HEALTH_SMOOTH);
});

Deno.test("an unmeasured rate never reads as zero fps", () => {
  const report = evaluateLiveHealth({ ...SMOOTH_FRAME, effective_fps: 0 });
  assertEquals(report.status, LIVE_HEALTH_SMOOTH);
  assertEquals(report.fps_actual, 0);
});

Deno.test("a queue backlog is lagging and pipeline drops are yellow", () => {
  const queued = evaluateLiveHealth({
    ...SMOOTH_FRAME,
    queue_ms: HEALTH_QUEUE_MS + 1,
  });
  assertEquals(queued.status, LIVE_HEALTH_LAGGING);
  assertEquals(queued.reason, "queue");

  const dropped = evaluateLiveHealth({
    ...SMOOTH_FRAME,
    queue_ms: 0,
    dropped_frames: 12,
  });
  assertEquals(dropped.status, LIVE_HEALTH_DROPPING);
  assertEquals(dropped.reason, "dropped");
  assertEquals(dropped.dropped_frames, 12);
});

Deno.test("offline replay keeps its numbers but never warns", () => {
  const report = evaluateLiveHealth(
    {
      fps: 10,
      lag_ms: 8000,
      process_ms: 900,
      effective_fps: 1.1,
      dropped_frames: 40,
      frames: 300,
    },
    { wallClock: false },
  );
  assertEquals(report.status, LIVE_HEALTH_SMOOTH);
  assertEquals(report.reason, null);
  assertEquals(report.process_ms, 900);
  assertEquals(report.fps_actual, 1.1);
});

Deno.test("a fresh pipeline does not flash a warning during warm-up", () => {
  const report = evaluateLiveHealth({
    fps: 10,
    lag_ms: 2600,
    process_ms: 900,
    effective_fps: 1.2,
    frames: 2,
  });
  assertEquals(report.status, LIVE_HEALTH_SMOOTH);
  // The numbers are still reported for the diagnostics panel.
  assertEquals(report.lag_ms, 2600);
  const settled = evaluateLiveHealth({
    fps: 10,
    lag_ms: 2600,
    process_ms: 900,
    effective_fps: 1.2,
    frames: 5,
  });
  assertEquals(settled.status, LIVE_HEALTH_LAGGING);
});

Deno.test("capture drops warn even on the first warm-up frames", () => {
  // Warm-up only excuses slow per-frame numbers. A capture that starts
  // dropping immediately is evidence, so frames 1-3 must not report smooth.
  const report = evaluateLiveHealth({
    fps: 10,
    frames: 2,
    lag_ms: 300,
    process_ms: 900,
    effective_fps: 1.2,
    capture_drops_recent: 40,
  });
  assertEquals(report.status, LIVE_HEALTH_DROPPING);
  assertEquals(report.reason, "capture");
  assertEquals(report.capture_drops_recent, 40);
});

Deno.test("a stall warns even on the first warm-up frames", () => {
  // Frame 1 arrived, then the picture froze for 2 s: that is not warm-up.
  const report = evaluateLiveHealth({
    fps: 10,
    frames: 2,
    lag_ms: 300,
    process_ms: 900,
    effective_fps: 1.2,
    last_frame_age_ms: HEALTH_STALL_MS + 500,
  });
  assertEquals(report.status, LIVE_HEALTH_LAGGING);
  assertEquals(report.reason, "stall");
  assertEquals(report.last_frame_age_ms, HEALTH_STALL_MS + 500);
  // The exemption still holds for slow frames alone.
  const warm = evaluateLiveHealth({
    fps: 10,
    frames: 2,
    lag_ms: 2600,
    process_ms: 900,
    effective_fps: 1.2,
  });
  assertEquals(warm.status, LIVE_HEALTH_SMOOTH);
});

Deno.test("garbage samples degrade to a smooth report", () => {
  for (
    const sample of [
      {},
      { fps: 0 },
      { fps: Number.NaN, lag_ms: Number.NaN },
      { lag_ms: -5, process_ms: -1, effective_fps: -2, queue_ms: -3 },
      { capture_drops_recent: -4, capture_dropped_frames: Number.NaN },
    ]
  ) {
    const report = evaluateLiveHealth(sample);
    assertEquals(report.status, LIVE_HEALTH_SMOOTH);
    assertEquals(report.lag_ms >= 0, true);
    assertEquals(report.process_ms >= 0, true);
    assertEquals(report.frame_budget_ms > 0, true);
    assertEquals(report.capture_drops_recent >= 0, true);
  }
});

Deno.test("frame rate meter measures a trailing window", () => {
  const meter = new FrameRateMeter(2000);
  assertEquals(meter.tick(0), 0, "one frame cannot be measured");
  // Three 100 ms gaps are not enough to publish a rate either.
  for (let i = 1; i <= 2; i++) meter.tick(i * 100);
  assertEquals(meter.current(200), 0, "too few samples must stay unmeasured");
  // 100 ms apart = 10 fps.
  for (let i = 3; i <= 10; i++) meter.tick(i * 100);
  assertEquals(Math.round(meter.current(1000)), 10);
  // A later stall drops the measured rate.
  for (let i = 1; i <= 4; i++) meter.tick(1000 + i * 400);
  const slow = meter.current(2600);
  assertEquals(slow < 6, true, `stalled meter read ${slow}`);
  meter.reset();
  assertEquals(meter.current(3000), 0);
});

Deno.test("frame rate meter ignores the startup hole", () => {
  const meter = new FrameRateMeter(2000);
  // 10 s of nothing, then a healthy 10 fps stream: the old stall must expire.
  meter.tick(0);
  for (let i = 1; i <= 21; i++) meter.tick(10000 + i * 100);
  assertEquals(Math.round(meter.current(12100)), 10);
});

Deno.test("normal low-latency frame reads stay smooth without false capture warning", () => {
  const monitor = new CaptureReadMonitor();
  let report = monitor.observe(0, 1000);
  assertEquals(report.warning, false);
  for (let i = 0; i < 10; i++) {
    // 20-40 ms reads are well below the 500 ms block threshold and are not a
    // capture-link failure (the normal 10 fps arrival interval is ~100 ms).
    report = monitor.observe(20 + (i % 3) * 10, 1100 + i * 100);
    assertEquals(report.warning, false);
  }
  assertEquals(report.blocked_reads, 0);
  assertEquals(report.consecutive_blocked, 0);
  const health = evaluateLiveHealth({
    ...SMOOTH_FRAME,
    capture_read_ms: report.last_read_ms,
    capture_max_read_ms: report.max_read_ms,
    capture_blocked_reads: report.blocked_reads,
    capture_blocked_recent: report.blocked_recent,
    capture_blocked_consecutive: report.consecutive_blocked,
    capture_blocked_total_ms: report.blocked_total_ms,
    capture_current_block_ms: report.current_block_ms,
  });
  assertEquals(health.status, LIVE_HEALTH_SMOOTH);
  assertEquals(health.reason, null);
  assertEquals(health.capture_warning, false);
  assertEquals(health.capture_read_ms, 20);
});

Deno.test("a blocked frame read warns with a capture-block reason, then recovers", () => {
  const monitor = new CaptureReadMonitor();
  monitor.observe(35, 1000);
  const blocked = monitor.observe(5200, 7000);
  assertEquals(blocked.warning, true);
  assertEquals(blocked.blocked_reads, 1);
  assertEquals(blocked.blocked_recent, 1);
  assertEquals(blocked.consecutive_blocked, 1);
  assertEquals(blocked.max_read_ms, 5200);

  const health = evaluateLiveHealth({
    fps: 10,
    lag_ms: 80,
    process_ms: 40,
    effective_fps: 9.8,
    frames: 200,
    capture_read_ms: blocked.last_read_ms,
    capture_max_read_ms: blocked.max_read_ms,
    capture_blocked_reads: blocked.blocked_reads,
    capture_blocked_recent: blocked.blocked_recent,
    capture_blocked_consecutive: blocked.consecutive_blocked,
    capture_blocked_total_ms: blocked.blocked_total_ms,
    capture_current_block_ms: blocked.current_block_ms,
  });
  assertEquals(health.status, LIVE_HEALTH_DROPPING);
  assertEquals(health.reason, "capture_blocked");
  assertEquals(health.capture_warning, true);
  assertEquals(health.capture_read_ms, 5200);
  assertEquals(health.capture_blocked_reads, 1);

  // Fast frames after the blockage reset the consecutive counter; the warning
  // clears once the trailing window expires.
  const fast = monitor.observe(25, 9000);
  assertEquals(fast.consecutive_blocked, 0);
  assertEquals(fast.warning, true);
  const recovered = monitor.snapshot(7000 + HEALTH_CAPTURE_WINDOW_MS + 1);
  assertEquals(recovered.warning, false);
  assertEquals(recovered.blocked_recent, 0);
  const recoveredHealth = evaluateLiveHealth({
    ...SMOOTH_FRAME,
    frames: 200,
    capture_read_ms: 25,
    capture_max_read_ms: recovered.max_read_ms,
    capture_blocked_reads: recovered.blocked_reads,
    capture_blocked_recent: recovered.blocked_recent,
    capture_blocked_consecutive: recovered.consecutive_blocked,
    capture_blocked_total_ms: recovered.blocked_total_ms,
    capture_current_block_ms: recovered.current_block_ms,
  });
  assertEquals(recoveredHealth.status, LIVE_HEALTH_SMOOTH);
  assertEquals(recoveredHealth.reason, null);
  assertEquals(recoveredHealth.capture_warning, false);
});

Deno.test("an in-flight blocked read warns before the next frame arrives", () => {
  const monitor = new CaptureReadMonitor();
  monitor.beginWait(10_000);
  assertEquals(
    monitor.snapshot(10_000 + HEALTH_CAPTURE_READ_MS - 1).warning,
    false,
  );
  const inFlight = monitor.snapshot(10_000 + HEALTH_CAPTURE_READ_MS);
  assertEquals(inFlight.warning, true);
  assertEquals(inFlight.current_block_ms, HEALTH_CAPTURE_READ_MS);
  const health = evaluateLiveHealth({
    fps: 10,
    frames: 2,
    capture_current_block_ms: inFlight.current_block_ms,
    capture_blocked_reads: inFlight.blocked_reads,
    capture_blocked_recent: inFlight.blocked_recent,
    capture_blocked_consecutive: inFlight.consecutive_blocked,
  });
  // Capture blockage is evidence and outranks the warm-up exemption.
  assertEquals(health.status, LIVE_HEALTH_DROPPING);
  assertEquals(health.reason, "capture_blocked");
  assertEquals(health.capture_warning, true);
});

Deno.test("consecutive blocked reads accumulate and offline replay never warns", () => {
  const monitor = new CaptureReadMonitor();
  monitor.observe(600, 1000);
  const blocked = monitor.observe(700, 1200);
  assertEquals(blocked.blocked_reads, 2);
  assertEquals(blocked.blocked_recent, 2);
  assertEquals(blocked.consecutive_blocked, 2);
  assertEquals(blocked.blocked_total_ms, 1300);
  const health = evaluateLiveHealth({
    ...SMOOTH_FRAME,
    capture_read_ms: 700,
    capture_blocked_reads: 2,
    capture_blocked_recent: 2,
    capture_blocked_consecutive: 2,
  }, { wallClock: false });
  assertEquals(health.status, LIVE_HEALTH_SMOOTH);
  assertEquals(health.reason, null);
  assertEquals(health.capture_warning, false);
  // The samples are still reported for diagnostics.
  assertEquals(health.capture_blocked_reads, 2);
  assertEquals(health.capture_blocked_total_ms, 0);
});

Deno.test("EWMA smooths a spike without hiding sustained lag", () => {
  const ema = new Ewma(0.5);
  assertEquals(ema.value, 0);
  assertEquals(ema.push(40), 40);
  assertEquals(Math.round(ema.push(400)), 220);
  assertEquals(Math.round(ema.push(40)), 130);
  // Sustained 300 ms frames converge above the 100 ms budget.
  for (let i = 0; i < 8; i++) ema.push(300);
  assertEquals(ema.value > 100, true);
  ema.push(Number.NaN);
  ema.push(-1);
  assertEquals(ema.value > 100, true, "invalid samples must not reset it");
  ema.reset();
  assertEquals(ema.value, 0);
});
