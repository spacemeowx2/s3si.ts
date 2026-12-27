/**
 * Live frame source for the OCR/context/temporal path.
 *
 * One ffmpeg process reads the capture device (or a recording) at 10 Hz and
 * emits every region the new pipeline needs, stacked into one rawvideo frame:
 *
 *   context  512x288  whole frame, the context classifier input
 *   timer    170x70   battle timer plate
 *   respawn  335x90   bottom-right respawn countdown
 *   death    430x230  centre death banner
 *   feed     599x128  bottom-centre kill feed (3 rows)
 *   top      560x60   4v4 top HUD icon strip
 *   map      480x270  whole frame for the X-map badges
 *   enemies  460x330  enemy loadout panel on the map screen
 *   objective 560x240 ranked counters under the timer (both teams)
 *   rule     260x135 pre-battle RULE banner for mode OCR (lobby/VS/result)
 *   marker   640x360  whole frame RGB for the assist YOLO detector
 *
 * Crops stay at native 1920x1080 geometry for OCR; only the context and top
 * crops are scaled.  The composite is BGR (ffmpeg rawvideo), matching OpenCV's
 * BGR convention in the offline reference.  The top/map/enemy regions are
 * converted to RGB here because their ONNX models were trained on RGB.
 */

import type { LayoutOffset } from "./layout.ts";
import { CaptureDropCounter, DSHOW_DROP } from "./capture_drops.ts";
import type { CaptureReadMonitor } from "./health.ts";
import { FEED_H, FEED_W, KILLFEED } from "./feed_geometry.ts";
import { Crop } from "./ocr.ts";
import { OBJECTIVE_BOX, objectiveCropSize } from "./objective_score.ts";
export { FEED_H, FEED_W } from "./feed_geometry.ts";

export const CTX_W = 512;
export const CTX_H = 288;
export const TIMER_W = 170;
export const TIMER_H = 70;
export const RESPAWN_W = 335;
export const RESPAWN_H = 90;
export const DEATH_W = 430;
export const DEATH_H = 230;
export const TOP_W = 560;
export const TOP_H = 60;
/**
 * Native-resolution top-HUD tiles, packed four per row (560x208).
 *
 * The ready marker is a thin pastel bloom around the weapon sticker, so the
 * special tracker needs the 1120x120 strip before the 2x downscale.  Instead of
 * widening the whole composite, the eight native tiles are packed into the
 * usual 620 px column: allies (slots 0..3) on the first row, enemies on the
 * second.  A tile is 140x104 at native scale, starting 8 px below the strip
 * top so the plate and the halo just above it stay inside the window.
 */
export const TOP_TILE_W = 140;
export const TOP_TILE_H = 104;
export const TOP_HI_W = 620;
export const TOP_HI_H = TOP_TILE_H * 2;
/**
 * Native strip the tiles are cut from: the 560x60 top crop at its 2x
 * downscale source (1120x120, offset 400,0). Named so the ffmpeg graph has no
 * unlabelled 1920x1080 literals (see `LIVE-PIXEL-MAGIC`).
 */
export const TOP_STRIP_W = 1120;
export const TOP_STRIP_H = 120;
export const TOP_STRIP_X = 400;
export const TOP_STRIP_Y = 0;
/**
 * Native tile anchors inside the 1120x120 strip, measured from the 560x60 top
 * crop's anchors (`roster.ts` CENTRES) doubled: four allies left of the timer,
 * then four enemies right of it.
 */
export const TOP_TILE_CENTRES = [180, 274, 354, 438, 684, 772, 864, 944];
export const MAP_W = 480;
export const MAP_H = 270;
export const ENEMY_W = 460;
export const ENEMY_H = 330;
/** Pre-battle RULE banner: 520x270 scaled to 260x135 for cheap OCR. */
export const RULE_W = 260;
export const RULE_H = 160;
const RULE_SRC_W = 520;
const RULE_SRC_H = 320;
const RULE_X = 700;
const RULE_Y = 330;
/** Ranked objective plates (both counters + optional `+N` pills). */
const OBJ = objectiveCropSize();
export const OBJ_W = OBJ.width;
export const OBJ_H = OBJ.height;
export const MARKER_W = 640;
export const MARKER_H = 360;
const OBJ_X = Math.round(OBJECTIVE_BOX.x1 * 1920);
const OBJ_Y = Math.round(OBJECTIVE_BOX.y1 * 1080);

/** Composite row, in the order the vstack filter builds it. */
const ROW_CTX = 0;
const ROW_TIMER = ROW_CTX + CTX_H;
const ROW_RESPAWN = ROW_TIMER + TIMER_H;
const ROW_DEATH = ROW_RESPAWN + RESPAWN_H;
const ROW_FEED = ROW_DEATH + DEATH_H;
const ROW_TOP = ROW_FEED + FEED_H;
const ROW_MAP = ROW_TOP + TOP_H;
const ROW_ENEMY = ROW_MAP + MAP_H;
/** Native tiles go last so every existing region keeps its row offset. */
const ROW_TOP_HI = ROW_ENEMY + ENEMY_H;
/**
 * No-team composites also keep the small 560x60 top strip: the assist gate
 * reads the four enemy icons from it, and the native tiles follow it.
 */
const ROW_TOP_NO_TEAM = ROW_TOP;
/** Native top-strip row for the team / no-team composites. */
const rowTopHi = (includeTeam: boolean): number =>
  includeTeam ? ROW_TOP_HI : ROW_TOP_NO_TEAM + TOP_H;
/** Objective/rule rows follow the optional native top strip. */
const rowObjective = (includeTeam: boolean, includeHi: boolean): number =>
  rowTopHi(includeTeam) + (includeHi ? TOP_HI_H : 0);
const rowRule = (includeTeam: boolean, includeHi: boolean): number =>
  rowObjective(includeTeam, includeHi) + OBJ_H;
/** Assist marker crop sits after every other region. */
const rowMarker = (includeTeam: boolean, includeHi: boolean): number =>
  rowRule(includeTeam, includeHi) + RULE_H;
export const FRAME_W = 640;
/** Full composite height with the native top strip. */
export const FRAME_H = rowMarker(true, true) + MARKER_H;
/** Team crops, no native top strip. */
export const FRAME_H_NO_HI = rowMarker(true, false) + MARKER_H;
/** No team crops, no native top strip. */
export const FRAME_H_NO_TEAM = rowMarker(false, false) + MARKER_H;
/** No team crops, native top strip. */
export const FRAME_H_NO_TEAM_HI = rowMarker(false, true) + MARKER_H;

export type CameraFrame = {
  /** nominal seconds from the source start (video time in file mode) */
  t: number;
  /** 512x288 BGR, context classifier input */
  context: Uint8Array;
  timer: Crop;
  respawn: Crop;
  death: Crop;
  feed: Crop;
  /** 560x60 RGB top HUD: timer + 4v4 player icons */
  top: Uint8Array;
  /** 620x208 RGB native top tiles, packed 4 per row; empty unless `includeHi`. */
  topHi: Uint8Array;
  /** 480x270 RGB whole frame: map/death screen */
  map: Uint8Array;
  /** 460x330 RGB enemy loadout panel on the map screen */
  enemies: Uint8Array;
  /** 560x240 BGR ranked objective HUD (both counters, penalties, mode icon) */
  objective: Crop;
  /** 260x135 BGR pre-battle RULE banner (lobby/VS/result mode OCR) */
  rule: Crop;
  /** 640x360 RGB whole frame: assist YOLO detector input */
  marker: Uint8Array;
  /** Live mode: monotonic capture time (`performance.now()`), ms. */
  capturedAtMs?: number;
  /** Live mailbox: raw frames dropped (oldest) before this one was consumed. */
  dropped?: number;
  /** Live buffer: raw frames still queued behind this one. */
  queueDepth?: number;
  /** Wall time the capture loop took to produce this frame, in ms. */
  readMs?: number;
};

/** Host platforms with a native capture backend. */
export type CameraPlatform = "windows" | "darwin" | "linux";

/**
 * A parsed capture source.  The GUI stores the canonical form
 * (`v4l2:/dev/video0`, `x11grab::0.0`, `avfoundation:0`) so the same settings
 * survive a restart; a raw Windows DirectShow name keeps its old meaning.
 */
export type CaptureSource =
  | { backend: "dshow"; input: string }
  | { backend: "v4l2"; input: string }
  | { backend: "x11grab"; input: string; size?: string }
  | { backend: "avfoundation"; input: string };

/**
 * Resolve a source string to the ffmpeg input backend for this platform.
 *
 * Windows names are kept verbatim for compatibility with existing profiles.
 * Linux accepts `/dev/videoN` (V4L2 capture cards and OBS Virtual Camera) and
 * an X11 display such as `:0.0` (Xvfb in CI, X11 desktops); macOS uses the
 * AVFoundation device index.  Unknown Linux sources fall back to V4L2, which
 * is what a capture-card user on NixOS needs.
 */
export function parseCaptureSource(
  raw: string,
  platform: CameraPlatform = Deno.build.os as CameraPlatform,
): CaptureSource {
  const source = raw.trim().replace(/^"|"$/g, "");
  if (source.startsWith("v4l2:")) {
    return {
      backend: "v4l2",
      input: source.slice("v4l2:".length).trim() || "/dev/video0",
    };
  }
  if (source.startsWith("x11grab:")) {
    let display = source.slice("x11grab:".length).trim() || ":0.0";
    let size: string | undefined;
    const at = display.lastIndexOf("@");
    if (at > 0) {
      size = display.slice(at + 1).trim() || undefined;
      display = display.slice(0, at);
    }
    return { backend: "x11grab", input: display || ":0.0", size };
  }
  if (source.startsWith("avfoundation:")) {
    const device = source.slice("avfoundation:".length).trim();
    return {
      backend: "avfoundation",
      input: device.includes(":") ? device : `${device}:none`,
    };
  }
  if (/^\/dev\/video\d+$/.test(source)) {
    return { backend: "v4l2", input: source };
  }
  if (/^:\d+(?:\.\d+)?$/.test(source)) {
    return { backend: "x11grab", input: source };
  }
  if (platform === "linux") {
    return { backend: "v4l2", input: source || "/dev/video0" };
  }
  if (platform === "darwin") {
    return {
      backend: "avfoundation",
      input: source.includes(":") ? source : `${source || "0"}:none`,
    };
  }
  return { backend: "dshow", input: source };
}

export type CameraOptions = {
  /** Capture source; see parseCaptureSource. */
  device?: string;
  /** Override the host backend (tests run every platform's code path). */
  platform?: CameraPlatform;
  /** Debug source: read a recording instead of the camera. */
  file?: string;
  fps?: number;
  /** Debug source seek/duration in seconds. */
  start?: number;
  duration?: number;
  /** Debug source: loop the file. */
  loop?: boolean;
  /** Debug source: play at native speed (default true). */
  realtime?: boolean;
  /**
   * Stack the three team-ledger crops (top/map/enemies) into the composite.
   * Default true; `--no-team` turns it off and saves 3 crops per frame.
   */
  includeTeam?: boolean;
  /**
   * Pack the eight native top-HUD tiles (four allies then four enemies) so the
   * special-ready glow is measured before the 2x downscale.  Off by default;
   * the live pipeline turns it on for the special state machine.
   */
  includeHi?: boolean;
  /**
   * Live latest-frame mailbox: drop stale raw frames instead of decoding a
   * backlog.  Defaults to live capture (`!file`); file mode stays lossless.
   */
  dropStale?: boolean;
  /**
   * Live mode: how many seconds of raw frames the FIFO buffer may hold before
   * it starts dropping the oldest one.  The default 8 s absorbs 150-500 ms CPU
   * spikes without losing frames; `0` restores the old latest-frame mailbox
   * (always keep only the newest raw frame).
   */
  maxBufferSeconds?: number;
  /**
   * Monotonic clock origin (`performance.now()` ms) for live mode.  Passing
   * the same origin across camera reconnects keeps `frame.t` strictly
   * increasing instead of jumping back to 0.
   */
  clockOriginMs?: number;
  /** Top-HUD calibration offset in nominal 1920x1080 space. */
  layoutOffset?: LayoutOffset;
  /**
   * Live mode: give up when ffmpeg produced no frame within this many ms
   * (default 20 s, `0` disables). A camera that never starts, including a
   * macOS camera whose privacy grant was denied, otherwise stalls forever and
   * looks like a hung overlay instead of a permission problem.
   */
  firstFrameTimeoutMs?: number;
  log?: (line: string) => void;
  signal?: AbortSignal;
  /**
   * Optional sink for ffmpeg/dshow drop lines. The pipeline owns it so
   * `/healthz` can report upstream capture loss that never reaches this
   * process' frame mailbox.
   */
  captureDrops?: CaptureDropCounter;
  /**
   * Optional frame read/wait monitor. The pipeline owns it so `/healthz` can
   * flag a blocked capture link (e.g. OBS GPU error 43) before the whole match
   * silently loses events.
   */
  captureReads?: CaptureReadMonitor;
};

export function cameraFilterGraph(
  fps: number,
  includeTeam = true,
  offset?: LayoutOffset,
  includeHi = false,
): string {
  // Convert the scaled full frame to BGR once before the split.  Converting
  // each crop/pad branch separately created ~12 swscale instances (and
  // converted the padded black bars too); one full-frame conversion is faster
  // and produces byte-identical region pixels.
  const pad = (_w: number, h: number, label: string) =>
    `pad=${FRAME_W}:${h}:0:0:black[${label}1]`;
  const dx = Math.round(offset?.dx ?? 0);
  const dy = Math.round(offset?.dy ?? 0);
  const crop = (
    w: number,
    h: number,
    x: number,
    y: number,
  ): string => {
    if (dx === 0 && dy === 0) return `crop=${w}:${h}:${x}:${y}`;
    const sx = Math.min(1920 - w, Math.max(0, x + dx));
    const sy = Math.min(1080 - h, Math.max(0, y + dy));
    return `crop=${w}:${h}:${sx}:${sy}`;
  };
  /**
   * The eight native top tiles, packed four per row.  The strip crop already
   * carries the layout offset, so the tile anchors are strip-local.
   */
  const topStrip = (): string =>
    crop(TOP_STRIP_W, TOP_STRIP_H, TOP_STRIP_X, TOP_STRIP_Y);
  const hiChain = (): string => {
    const strip = topStrip();
    const split = TOP_TILE_CENTRES.map((_, index) => `[th${index}]`).join("");
    const parts = [`[th]${strip},split=8${split}`];
    for (let index = 0; index < 8; index++) {
      const x = TOP_TILE_CENTRES[index] - TOP_TILE_W / 2;
      parts.push(
        `[th${index}]crop=${TOP_TILE_W}:${TOP_TILE_H}:${x}:8[thp${index}]`,
      );
    }
    parts.push(
      "[thp0][thp1][thp2][thp3]hstack=inputs=4[hir0]",
      "[thp4][thp5][thp6][thp7]hstack=inputs=4[hir1]",
      `[hir0][hir1]vstack=inputs=2,` +
        `pad=${FRAME_W}:${TOP_HI_H}:0:0:black,` +
        "format=bgr24[hi]",
    );
    return parts.join(";");
  };
  if (!includeTeam) {
    return [
      `[0:v]fps=${fps},scale=1920:1080,format=bgr24,` +
      (includeHi
        ? "split=10[ctx][ti][re][de][fe][to][th][ob][ru][mk]"
        : "split=9[ctx][ti][re][de][fe][to][ob][ru][mk]"),
      `[ctx]scale=${CTX_W}:${CTX_H}:flags=area,` + pad(CTX_W, CTX_H, "ctx"),
      `[ti]${crop(TIMER_W, TIMER_H, 878, 34)},` + pad(TIMER_W, TIMER_H, "ti"),
      `[re]${crop(RESPAWN_W, RESPAWN_H, 1570, 952)},` +
      pad(RESPAWN_W, RESPAWN_H, "re"),
      `[de]${crop(DEATH_W, DEATH_H, 745, 285)},` +
      pad(DEATH_W, DEATH_H, "de"),
      `[fe]${crop(FEED_W, FEED_H, KILLFEED.x1, KILLFEED.y1)},` +
      pad(FEED_W, FEED_H, "fe"),
      `[to]${topStrip()},scale=${TOP_W}:${TOP_H},` +
      pad(TOP_W, TOP_H, "to"),
      ...(includeHi ? [hiChain()] : []),
      `[ob]${crop(OBJ_W, OBJ_H, OBJ_X, OBJ_Y)},` + pad(OBJ_W, OBJ_H, "ob"),
      `[ru]${crop(RULE_SRC_W, RULE_SRC_H, RULE_X, RULE_Y)},` +
      `scale=${RULE_W}:${RULE_H}:flags=area,` + pad(RULE_W, RULE_H, "ru"),
      `[mk]scale=${MARKER_W}:${MARKER_H}:flags=area,` +
      pad(MARKER_W, MARKER_H, "mk"),
      includeHi
        ? "[ctx1][ti1][re1][de1][fe1][to1][hi][ob1][ru1][mk1]" +
          "vstack=inputs=10,format=bgr24[out]"
        : "[ctx1][ti1][re1][de1][fe1][to1][ob1][ru1][mk1]" +
          "vstack=inputs=9,format=bgr24[out]",
    ].join(";");
  }
  return [
    `[0:v]fps=${fps},scale=1920:1080,format=bgr24,` +
    (includeHi
      ? "split=12[ctx][ti][re][de][fe][to][ma][en][th][ob][ru][mk]"
      : "split=11[ctx][ti][re][de][fe][to][ma][en][ob][ru][mk]"),
    `[ctx]scale=${CTX_W}:${CTX_H}:flags=area,` + pad(CTX_W, CTX_H, "ctx"),
    `[ti]${crop(TIMER_W, TIMER_H, 878, 34)},` + pad(TIMER_W, TIMER_H, "ti"),
    `[re]${crop(RESPAWN_W, RESPAWN_H, 1570, 952)},` +
    pad(RESPAWN_W, RESPAWN_H, "re"),
    `[de]${crop(DEATH_W, DEATH_H, 745, 285)},` +
    pad(DEATH_W, DEATH_H, "de"),
    `[fe]${crop(FEED_W, FEED_H, KILLFEED.x1, KILLFEED.y1)},` +
    pad(FEED_W, FEED_H, "fe"),
    `[to]${topStrip()},scale=${TOP_W}:${TOP_H},` +
    pad(TOP_W, TOP_H, "to"),
    `[ma]scale=${MAP_W}:${MAP_H},` + pad(MAP_W, MAP_H, "ma"),
    `[en]${crop(ENEMY_W, ENEMY_H, 1460, 0)},` + pad(ENEMY_W, ENEMY_H, "en"),
    ...(includeHi ? [hiChain()] : []),
    `[ob]${crop(OBJ_W, OBJ_H, OBJ_X, OBJ_Y)},` + pad(OBJ_W, OBJ_H, "ob"),
    `[ru]${crop(RULE_SRC_W, RULE_SRC_H, RULE_X, RULE_Y)},` +
    `scale=${RULE_W}:${RULE_H}:flags=area,` + pad(RULE_W, RULE_H, "ru"),
    `[mk]scale=${MARKER_W}:${MARKER_H}:flags=area,` +
    pad(MARKER_W, MARKER_H, "mk"),
    includeHi
      ? "[ctx1][ti1][re1][de1][fe1][to1][ma1][en1][hi][ob1][ru1][mk1]" +
        "vstack=inputs=12,format=bgr24[out]"
      : "[ctx1][ti1][re1][de1][fe1][to1][ma1][en1][ob1][ru1][mk1]" +
        "vstack=inputs=11,format=bgr24[out]",
  ].join(";");
}

function inputArgs(opts: CameraOptions): string[] {
  if (opts.file) {
    return [
      ...(opts.realtime === false ? [] : ["-re"]),
      ...(opts.loop ? ["-stream_loop", "-1"] : []),
      ...(opts.start !== undefined ? ["-ss", String(opts.start)] : []),
      ...(opts.duration !== undefined ? ["-t", String(opts.duration)] : []),
      "-i",
      opts.file,
    ];
  }

  const platform = opts.platform ?? Deno.build.os as CameraPlatform;
  const fallback = platform === "windows"
    ? "OBS Virtual Camera"
    : platform === "darwin"
    ? "0"
    : "/dev/video0";
  const source = parseCaptureSource(opts.device ?? fallback, platform);

  switch (source.backend) {
    case "v4l2":
      return [
        "-thread_queue_size",
        "512",
        "-f",
        "v4l2",
        "-i",
        source.input,
      ];
    case "x11grab": {
      const args = [
        "-thread_queue_size",
        "512",
        "-f",
        "x11grab",
        "-framerate",
        "30",
        "-draw_mouse",
        "0",
      ];
      if (source.size) args.push("-video_size", source.size);
      args.push("-i", source.input);
      return args;
    }
    case "avfoundation":
      return [
        "-thread_queue_size",
        "512",
        "-f",
        "avfoundation",
        "-framerate",
        "30",
        "-i",
        source.input,
      ];
    default:
      return [
        "-f",
        "dshow",
        // dshow must hold enough raw 1080p60 video to ride out a transient
        // 150-500 ms CPU spike in the ONNX stack.  The old 256M held about a
        // second at 60 fps and replayed it late (the lag we chased); 32M only
        // held ~130 ms and dropped frames on the first hitch.  The bounded FIFO
        // in readCameraFrames (default 8 s at the analyzer fps) is what prevents
        // a backlog from ever reaching the decoders, so the capture queue can
        // safely absorb multi-second spikes here.
        "-rtbufsize",
        "256M",
        "-i",
        `video=${source.input}`,
      ];
  }
}

export function cameraArgs(opts: CameraOptions): string[] {
  const fps = opts.fps ?? 10;
  return [
    "-hide_banner",
    "-loglevel",
    "warning",
    ...inputArgs(opts),
    "-filter_complex",
    cameraFilterGraph(
      fps,
      opts.includeTeam !== false,
      opts.layoutOffset,
      opts.includeHi === true,
    ),
    "-map",
    "[out]",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "bgr24",
    "-",
  ];
}

type StderrDrain = { lines: string[]; done: Promise<void> };

/**
 * dshow reports a full real-time buffer exactly once per dropped frame.  At
 * 60 fps that is up to 3600 lines per minute, which floods `live.log` and
 * hides the diagnostics that matter.  Keep the first line and then at most
 * one per 5 s, appending how many identical lines were suppressed.
 *
 * Counting is separate from logging: every line reaches the `CaptureDropCounter`
 * before the throttle, so a suppressed line still counts as a lost frame. The
 * drop pattern is shared with the counter so the two can never drift apart.
 */
const DSHOW_DROP_LOG_INTERVAL_MS = 5000;

function drainStderr(
  stream: ReadableStream<Uint8Array>,
  log?: (line: string) => void,
  captureDrops?: CaptureDropCounter,
): StderrDrain {
  const lines: string[] = [];
  const decoder = new TextDecoder();
  let pending = "";
  let lastDropLogAt = -Infinity;
  let suppressedDrops = 0;
  const record = (line: string) => {
    lines.push(line);
    if (lines.length > 20) lines.shift();
    captureDrops?.observe(line);
    if (!log) return;
    if (DSHOW_DROP.test(line)) {
      const now = performance.now();
      if (now - lastDropLogAt < DSHOW_DROP_LOG_INTERVAL_MS) {
        suppressedDrops++;
        return;
      }
      const note = suppressedDrops
        ? ` (${suppressedDrops} similar lines suppressed)`
        : "";
      suppressedDrops = 0;
      lastDropLogAt = now;
      log(`${line}${note}`);
      return;
    }
    log(line);
  };
  const done = (async () => {
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        let nl = pending.indexOf("\n");
        while (nl >= 0) {
          const line = pending.slice(0, nl).trimEnd();
          pending = pending.slice(nl + 1);
          if (line) record(line);
          nl = pending.indexOf("\n");
        }
      }
      if (pending.trim()) record(pending.trimEnd());
    } finally {
      reader.releaseLock();
    }
  })();
  return { lines, done };
}

async function* readExactly(
  stream: ReadableStream<Uint8Array>,
  size: number,
): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  let buffer = new Uint8Array(size);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      let pos = 0;
      while (pos < value.length) {
        const take = Math.min(size - offset, value.length - pos);
        buffer.set(value.subarray(pos, pos + take), offset);
        offset += take;
        pos += take;
        if (offset === size) {
          yield buffer;
          buffer = new Uint8Array(size);
          offset = 0;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function region(
  data: Uint8Array,
  row: number,
  width: number,
  height: number,
): Uint8Array {
  const out = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const src = (row + y) * FRAME_W * 3;
    out.set(data.subarray(src, src + width * 3), y * width * 3);
  }
  return out;
}

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** Exported for deterministic BGR→RGB parity tests. */
export function regionRgb(
  data: Uint8Array,
  row: number,
  width: number,
  height: number,
): Uint8Array {
  const out = new Uint8Array(width * height * 3);
  const srcStride = FRAME_W * 3;
  const dstStride = width * 3;
  // Every RGB region is a multiple of 4 pixels wide and row offsets are
  // 4-byte multiples, so on little-endian hosts we can swap BGR->RGB four
  // pixels at a time with 32-bit words instead of 12 byte loads/stores per
  // pixel.
  if (
    LITTLE_ENDIAN && width % 4 === 0 && data.byteOffset % 4 === 0 &&
    out.byteOffset % 4 === 0
  ) {
    const src = new Uint32Array(
      data.buffer,
      data.byteOffset,
      Math.floor(data.byteLength / 4),
    );
    const dst = new Uint32Array(
      out.buffer,
      out.byteOffset,
      (width * height * 3) / 4,
    );
    const srcRowWords = srcStride / 4;
    const dstRowWords = dstStride / 4;
    for (let y = 0; y < height; y++) {
      let si = (row + y) * srcRowWords;
      let di = y * dstRowWords;
      const end = di + dstRowWords;
      for (; di < end; si += 3, di += 3) {
        const w0 = src[si];
        const w1 = src[si + 1];
        const w2 = src[si + 2];
        dst[di] = ((w0 >>> 16) & 0xff) | (w0 & 0xff00) |
          ((w0 & 0xff) << 16) | (((w1 >>> 8) & 0xff) << 24);
        dst[di + 1] = (w1 & 0xff) | ((w0 >>> 24) << 8) |
          ((w2 & 0xff) << 16) | ((w1 >>> 24) << 24);
        dst[di + 2] = ((w1 >>> 16) & 0xff) | (((w2 >>> 24) & 0xff) << 8) |
          (((w2 >>> 16) & 0xff) << 16) | (((w2 >>> 8) & 0xff) << 24);
      }
    }
    return out;
  }
  for (let y = 0; y < height; y++) {
    let s = (row + y) * srcStride;
    let d = y * dstStride;
    const end = d + dstStride;
    for (; d < end; s += 3, d += 3) {
      out[d] = data[s + 2];
      out[d + 1] = data[s + 1];
      out[d + 2] = data[s];
    }
  }
  return out;
}

function lazy<T>(compute: () => T): () => T {
  let value: T | undefined;
  let ready = false;
  return () => {
    if (!ready) {
      value = compute();
      ready = true;
    }
    return value!;
  };
}

/** Exported for deterministic lazy-crop and caching tests. */
export function decodeFrame(
  data: Uint8Array,
  includeTeam: boolean,
  includeHi: boolean,
): Omit<CameraFrame, "t"> {
  const objectiveRow = rowObjective(includeTeam, includeHi);
  const markerRow = rowMarker(includeTeam, includeHi);
  // Decode each region lazily: the pipeline reads every crop only on the
  // frames that actually consume it (the X-map crop only on map frames, the
  // assist marker only inside L2 windows, the rule strip only outside a
  // battle, etc.).  The raw frame buffer is freshly allocated per frame and
  // stays alive through the closures until the frame is released, so skipped
  // crops cost neither a copy nor an allocation.
  const context = lazy(() => region(data, ROW_CTX, CTX_W, CTX_H));
  const timer = lazy(() =>
    new Crop(region(data, ROW_TIMER, TIMER_W, TIMER_H), TIMER_W, TIMER_H)
  );
  const respawn = lazy(() =>
    new Crop(
      region(data, ROW_RESPAWN, RESPAWN_W, RESPAWN_H),
      RESPAWN_W,
      RESPAWN_H,
    )
  );
  const death = lazy(() =>
    new Crop(region(data, ROW_DEATH, DEATH_W, DEATH_H), DEATH_W, DEATH_H)
  );
  const feed = lazy(() =>
    new Crop(region(data, ROW_FEED, FEED_W, FEED_H), FEED_W, FEED_H)
  );
  const objective = lazy(() =>
    new Crop(region(data, objectiveRow, OBJ_W, OBJ_H), OBJ_W, OBJ_H)
  );
  const rule = lazy(() =>
    new Crop(
      region(data, objectiveRow + OBJ_H, RULE_W, RULE_H),
      RULE_W,
      RULE_H,
    )
  );
  const top = lazy(() => regionRgb(data, ROW_TOP, TOP_W, TOP_H));
  const topHi = includeHi
    ? lazy(() => regionRgb(data, rowTopHi(includeTeam), TOP_HI_W, TOP_HI_H))
    : lazy(() => new Uint8Array(0));
  const map = includeTeam
    ? lazy(() => regionRgb(data, ROW_MAP, MAP_W, MAP_H))
    : lazy(() => new Uint8Array(0));
  const enemies = includeTeam
    ? lazy(() => regionRgb(data, ROW_ENEMY, ENEMY_W, ENEMY_H))
    : lazy(() => new Uint8Array(0));
  const marker = lazy(() => regionRgb(data, markerRow, MARKER_W, MARKER_H));
  return {
    get context() {
      return context();
    },
    get timer() {
      return timer();
    },
    get respawn() {
      return respawn();
    },
    get death() {
      return death();
    },
    get feed() {
      return feed();
    },
    get objective() {
      return objective();
    },
    get rule() {
      return rule();
    },
    get marker() {
      return marker();
    },
    get top() {
      return top();
    },
    get topHi() {
      return topHi();
    },
    get map() {
      return map();
    },
    get enemies() {
      return enemies();
    },
  };
}

/**
 * Latest-frame mailbox for a live capture.
 *
 * A background pump drains `source` as fast as ffmpeg produces frames and
 * keeps only the newest raw frame.  A slow consumer therefore never decodes a
 * backlog: every frame overwritten before it was consumed is counted in
 * `dropped`, and only the frames actually yielded here ever reach decodeFrame.
 *
 * `capturedAtMs` is taken at the moment the raw frame arrives from the source,
 * so consumers can build a wall-clock timeline that dshow/mailbox drops cannot
 * drift.  Errors from `source` are re-thrown to the consumer; aborting the
 * optional signal stops the pump promptly.
 */
export async function* latestFrameStream<T>(
  source: AsyncIterable<T>,
  signal?: AbortSignal,
  captureReads?: CaptureReadMonitor,
): AsyncGenerator<
  { item: T; dropped: number; capturedAtMs: number; readMs: number }
> {
  let latest:
    | { item: T; dropped: number; capturedAtMs: number; readMs: number }
    | null = null;
  let dropped = 0;
  let done = false;
  let error: unknown = null;
  let wake: (() => void) | null = null;

  const notify = () => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };
  const onAbort = () => {
    // Wake a waiting consumer immediately; the caller that owns the source
    // (readCameraFrames) also kills ffmpeg so the pump itself can unwind.
    done = true;
    notify();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const pump = (async () => {
    try {
      let lastArrivalAt = performance.now();
      let first = true;
      for await (const item of source) {
        if (signal?.aborted) break;
        const now = performance.now();
        const readMs = first ? 0 : Math.max(0, now - lastArrivalAt);
        first = false;
        lastArrivalAt = now;
        captureReads?.observe(readMs, now);
        if (latest !== null) dropped++;
        latest = { item, dropped, capturedAtMs: now, readMs };
        notify();
      }
    } catch (caught) {
      error = caught;
    } finally {
      done = true;
      notify();
    }
  })();

  try {
    while (true) {
      if (latest !== null) {
        const frame = latest;
        latest = null;
        yield frame;
        continue;
      }
      if (done) {
        if (error !== null) throw error;
        return;
      }
      captureReads?.beginWait();
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    // Dropping the consumer must not leave an unhandled rejection behind; the
    // caller closes the underlying source (ffmpeg) which ends the pump.
    void pump.catch(() => undefined);
  }
}

/**
 * Bounded FIFO frame buffer for a live capture.
 *
 * A slow consumer must not lose frames on a short CPU spike (the ONNX stack
 * can stall for 150-500 ms), but it must also never decode an unbounded
 * backlog.  The pump queues every raw frame; while `queue.length < maxFrames`
 * nothing is dropped, so a burst is replayed frame by frame.  Once the queue
 * is full the OLDEST queued frame is discarded and counted in `dropped`, so
 * the consumer always works on the newest contiguous `maxFrames` window.
 *
 * `capturedAtMs` is recorded when the frame arrives from the source (not when
 * it is consumed), so `frame.t` still tracks real capture time; `queueDepth`
 * is how many frames are still queued behind this one.
 */
export async function* bufferedFrameStream<T>(
  source: AsyncIterable<T>,
  maxFrames: number,
  signal?: AbortSignal,
  captureReads?: CaptureReadMonitor,
): AsyncGenerator<{
  item: T;
  dropped: number;
  capturedAtMs: number;
  queueDepth: number;
  readMs: number;
}> {
  const limit = Math.max(1, Math.floor(maxFrames));
  const queue: Array<{ item: T; capturedAtMs: number; readMs: number }> = [];
  let dropped = 0;
  let done = false;
  let error: unknown = null;
  let wake: (() => void) | null = null;

  const notify = () => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };
  const onAbort = () => {
    done = true;
    notify();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const pump = (async () => {
    try {
      let lastArrivalAt = performance.now();
      let first = true;
      for await (const item of source) {
        if (signal?.aborted) break;
        const now = performance.now();
        const readMs = first ? 0 : Math.max(0, now - lastArrivalAt);
        first = false;
        lastArrivalAt = now;
        captureReads?.observe(readMs, now);
        if (queue.length >= limit) {
          queue.shift();
          dropped++;
        }
        queue.push({ item, capturedAtMs: now, readMs });
        notify();
      }
    } catch (caught) {
      error = caught;
    } finally {
      done = true;
      notify();
    }
  })();

  try {
    while (true) {
      const next = queue.shift();
      if (next) {
        yield {
          item: next.item,
          dropped,
          capturedAtMs: next.capturedAtMs,
          queueDepth: queue.length,
          readMs: next.readMs,
        };
        continue;
      }
      if (done) {
        if (error !== null) throw error;
        return;
      }
      captureReads?.beginWait();
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    void pump.catch(() => undefined);
  }
}

/**
 * Stream composite frames from OBS Virtual Camera (or a debug file).
 *
 * File mode is lossless: `t` is nominal video time (`start + index / fps`).
 * Live mode buffers up to `maxBufferSeconds` of raw frames in a bounded FIFO
 * (default 8 s), so a short CPU spike is replayed instead of lost; only a
 * sustained consumer backlog drops the oldest frames.
 */
/**
 * The GUI may manage a portable ffmpeg instead of relying on PATH. An explicit
 * `S3SI_FFMPEG` wins; otherwise ffmpeg is resolved from PATH as before.
 */
export function ffmpegCommand(): string {
  try {
    return Deno.env.get("S3SI_FFMPEG")?.trim() || "ffmpeg";
  } catch {
    // Older file-runner commands do not grant --allow-env.
    return "ffmpeg";
  }
}

export async function* readCameraFrames(
  opts: CameraOptions,
): AsyncGenerator<CameraFrame> {
  const includeTeam = opts.includeTeam !== false;
  const includeHi = opts.includeHi === true;
  const frameHeight = !includeTeam
    ? (includeHi ? FRAME_H_NO_TEAM_HI : FRAME_H_NO_TEAM)
    : (includeHi ? FRAME_H : FRAME_H_NO_HI);
  const frameBytes = FRAME_W * frameHeight * 3;
  const dropStale = opts.dropStale ?? !opts.file;
  const child = new Deno.Command(ffmpegCommand(), {
    args: cameraArgs(opts),
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  const stderr = drainStderr(child.stderr, opts.log, opts.captureDrops);
  const onAbort = () => {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  // A camera that never starts never errors: ffmpeg keeps waiting on a
  // stream that has no frames (a denied macOS camera grant included). Kill it
  // after the first-frame deadline so the caller can report the problem
  // instead of showing a frozen overlay.
  const firstFrameTimeoutMs = opts.firstFrameTimeoutMs ??
    (dropStale ? 20_000 : 0);
  let sawFrame = false;
  let firstFrameTimedOut = false;
  const firstFrameTimer = firstFrameTimeoutMs > 0
    ? setTimeout(() => {
      if (sawFrame) return;
      firstFrameTimedOut = true;
      opts.log?.(`no frame within ${firstFrameTimeoutMs} ms; stopping ffmpeg`);
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }, firstFrameTimeoutMs)
    : undefined;

  let index = 0;
  let status: Deno.CommandStatus | null = null;
  const fps = opts.fps ?? 10;
  const raw = readExactly(child.stdout, frameBytes);
  const maxBufferSeconds = Math.max(0, opts.maxBufferSeconds ?? 8);
  try {
    if (dropStale) {
      let firstCapturedAt: number | null = opts.clockOriginMs ?? null;
      // `maxBufferSeconds: 0` opts back into the old latest-frame mailbox
      // (only the newest raw frame ever reaches the decoders).
      const frames = maxBufferSeconds === 0
        ? (async function* () {
          for await (
            const frame of latestFrameStream(
              raw,
              opts.signal,
              opts.captureReads,
            )
          ) {
            yield { ...frame, queueDepth: undefined as number | undefined };
          }
        })()
        : bufferedFrameStream(
          raw,
          Math.max(1, Math.round(fps * maxBufferSeconds)),
          opts.signal,
          opts.captureReads,
        );
      for await (
        const { item, dropped, capturedAtMs, queueDepth, readMs } of frames
      ) {
        sawFrame = true;
        if (firstCapturedAt === null) firstCapturedAt = capturedAtMs;
        const t = Math.max(0, (capturedAtMs - firstCapturedAt) / 1000);
        yield {
          t,
          ...decodeFrame(item, includeTeam, includeHi),
          capturedAtMs,
          dropped,
          readMs,
          ...(queueDepth !== undefined ? { queueDepth } : {}),
        };
      }
    } else {
      for await (const data of raw) {
        sawFrame = true;
        const t = (opts.start ?? 0) + index / fps;
        index++;
        yield { t, ...decodeFrame(data, includeTeam, includeHi) };
      }
    }
  } finally {
    if (firstFrameTimer !== undefined) clearTimeout(firstFrameTimer);
    opts.signal?.removeEventListener("abort", onAbort);
    if (!opts.signal?.aborted) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
    status = await child.status.catch(() => null);
    await stderr.done.catch(() => undefined);
  }

  if (opts.signal?.aborted) return;
  if (firstFrameTimedOut) {
    const hint = Deno.build.os === "darwin"
      ? " On macOS allow Camera access for s3si in System Settings → " +
        "Privacy & Security → Camera, then start the live session again."
      : "";
    throw new Error(
      `ffmpeg produced no video frames within ${
        Math.round(firstFrameTimeoutMs / 1000)
      } s.${hint}`,
    );
  }
  if (opts.file && status?.success) return;

  const tail = stderr.lines.slice(-6).join("\n");
  throw new Error(`ffmpeg frame source stopped${tail ? `:\n${tail}` : ""}`);
}
