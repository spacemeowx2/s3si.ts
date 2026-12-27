/**
 * OBS overlay server for the OCR/context/temporal live path.
 *
 * Live capture serves the OBS overlay at the configured address. File mode
 * serves a recording timeline on /ws?role=player and a separate legacy HUD.
 *
 *   deno run -A video-analyzer/live_next/server.ts --source "OBS Virtual Camera"
 *   deno run -A video-analyzer/live_next/server.ts --file "recordings/a.mkv" \
 *     --start 60 --duration 360 --no-realtime
 */

import { dirname, extname, join, resolve } from "node:path";
import type { LayoutOffset } from "./layout.ts";
import {
  defaultOverlayLayout,
  type OverlayLayout,
  sanitizeOverlayLayout,
} from "./overlay-layout.ts";
import { LayoutFileCache } from "./layout_cache.ts";
import { translationEndpoint, translationFailure } from "./llm-name.ts";
import { entryDiagnostics, InputPreview } from "./input_preview.ts";
import { ensureModels } from "./models.ts";
import { parseUiLangOption, type UiLangOption } from "./ocr.ts";
import { ffmpegCommand } from "./camera.ts";
import {
  faststartRemuxArgs,
  FaststartRemuxCache,
  fileRangeResponse,
  type MediaProbe,
  parseMediaProbe,
  transcodeStream,
} from "./media.ts";
import { PostMatchLinger } from "./post-match-linger.ts";
import { ReplayTimeline, type TimelineMessage } from "./replay_timeline.ts";
import { evaluateLiveHealth } from "./health.ts";
import {
  companionTokenFrom,
  decideAccess,
  type OverlayClient,
  overlayClient,
  overlayClientCounts,
  resolveLiveRoute,
} from "./companion.ts";
import {
  LivePipeline,
  type PipelineEvent,
  type PipelineState,
} from "./pipeline.ts";

const HERE = import.meta.dirname ?? ".";
const OVERLAY_PATH = join(HERE, "overlay.html");
const REPLAY_PATH = join(HERE, "replay.html");
const COMPANION_PATH = join(HERE, "companion.html");

type Args = {
  host: string;
  port: number;
  source?: string;
  file?: string;
  start?: number;
  duration?: number;
  loop: boolean;
  loopPlayback: boolean;
  realtime: boolean;
  fps: number;
  maxBufferSec: number;
  match?: string;
  team: boolean;
  /** Enable assist YOLO detection (default true; `--no-assist` disables). */
  assist: boolean;
  /** Override for the assist YOLO model. */
  assistModel?: string;
  /** Write every frame's sensor output as a versioned FrameObservation JSONL. */
  recordObservations?: string;
  noLlm: boolean;
  allowRemoteLlm: boolean;
  uiLang: UiLangOption;
  llmUrl: string;
  llmModel: string;
  offset?: LayoutOffset;
  autoLayout: boolean;
  /** File the GUI layout editor reads/writes; in-memory when absent. */
  layoutFile?: string;
  /** Serve the read-only companion screen to LAN peers on 0.0.0.0. */
  lan: boolean;
  /** Optional short token required from non-loopback peers. */
  lanToken?: string;
};

function parseOffset(value: string): LayoutOffset {
  const parts = value.split(",").map((part) => Number(part.trim()));
  if (parts.length !== 2 || !parts.every((part) => Number.isFinite(part))) {
    throw new Error(`--offset expects <dx>,<dy>, got ${value}`);
  }
  return { dx: Math.round(parts[0]), dy: Math.round(parts[1]) };
}

function parseArgs(argv: string[]): Args {
  let explicitPort = false;
  const args: Args = {
    host: "127.0.0.1",
    port: 8765,
    loop: false,
    loopPlayback: false,
    realtime: true,
    fps: 10,
    maxBufferSec: 8,
    team: true,
    assist: true,
    noLlm: false,
    allowRemoteLlm: false,
    // The game UI may be zh-Hans, zh-Hant, ja or en; the multilingual OCR head
    // reads all of them and the feed grammar is detected from the first rows.
    // Hard-coding zh-Hans silently mis-parsed every non-Chinese installation.
    uiLang: "auto",
    llmUrl: "",
    llmModel: "auto/glm-5.3-flash",
    autoLayout: false,
    lan: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const value = argv[i + 1];
    switch (key) {
      case "--host":
        args.host = value;
        i++;
        break;
      case "--port":
        args.port = Number(value);
        explicitPort = true;
        i++;
        break;
      case "--source":
        args.source = value;
        i++;
        break;
      case "--file":
        args.file = value;
        i++;
        break;
      case "--start":
        args.start = Number(value);
        i++;
        break;
      case "--duration":
        args.duration = Number(value);
        i++;
        break;
      case "--loop":
        args.loop = true;
        break;
      case "--loop-playback":
        args.loopPlayback = true;
        break;
      case "--no-realtime":
        args.realtime = false;
        break;
      case "--fps":
        args.fps = Number(value);
        i++;
        break;
      case "--max-buffer-sec":
        args.maxBufferSec = Math.max(0, Number(value));
        i++;
        break;
      case "--match":
        args.match = value;
        i++;
        break;
      case "--no-team":
        args.team = false;
        break;
      case "--no-assist":
        args.assist = false;
        break;
      case "--assist-model":
        args.assistModel = value;
        i++;
        break;
      case "--record-observations":
        args.recordObservations = value;
        i++;
        break;
      case "--no-llm":
        args.noLlm = true;
        break;
      case "--allow-remote-llm":
        args.allowRemoteLlm = true;
        break;
      case "--ui-lang":
        args.uiLang = parseUiLangOption(value);
        i++;
        break;
      case "--llm-url":
        args.llmUrl = value;
        i++;
        break;
      case "--llm-model":
        args.llmModel = value;
        i++;
        break;
      case "--offset":
        args.offset = parseOffset(value);
        i++;
        break;
      case "--auto-layout":
        args.autoLayout = true;
        break;
      case "--layout-file":
        args.layoutFile = value;
        i++;
        break;
      case "--lan":
        args.lan = true;
        break;
      case "--lan-token":
        args.lanToken = value;
        i++;
        break;
      case "--help":
      case "-h":
        console.log(
          "deno run -A video-analyzer/live_next/server.ts " +
            '[--source "OBS Virtual Camera"] [--file path --start s --duration s --loop|--loop-playback] ' +
            "[--port n] [--match m1129] [--no-team] [--no-assist] [--no-llm] " +
            "[--ui-lang zh-Hans|zh-Hant|ja|en|auto] " +
            "[--offset dx,dy] [--auto-layout] [--max-buffer-sec 8] " +
            "[--layout-file path] [--lan] [--lan-token token] " +
            "[--record-observations obs.jsonl.gz] " +
            "[--llm-url url] [--llm-model model] [--allow-remote-llm]\n" +
            "Live capture defaults to port 8765. File replay defaults to a " +
            "temporary port and prints its /player URL.\n" +
            "--loop-playback repeats the video after one analysis pass. " +
            "--loop repeats input for the legacy debug HUD.\n" +
            "Translation is off by default. --llm-url sends cropped kill rows, " +
            "OCR text and known names to a vision gateway. For a non-local " +
            "gateway, explicitly opt in with --allow-remote-llm.",
        );
        Deno.exit(0);
        break;
      default:
        if (key.startsWith("-")) throw new Error(`unknown option: ${key}`);
    }
  }
  if (args.source && args.file) {
    throw new Error("use --source or --file, not both");
  }
  if (args.loopPlayback && !args.file) {
    throw new Error("--loop-playback requires --file");
  }
  if (args.loop && args.loopPlayback) {
    throw new Error("use --loop or --loop-playback, not both");
  }
  // A recording must remain visible when all live modules are hidden. Only
  // explicit CLI flags can opt it into a custom layout, fixed port or LAN.
  if (args.file) {
    if (
      args.start !== undefined &&
      (!Number.isFinite(args.start) || args.start < 0)
    ) {
      throw new Error("--start must be a non-negative number of seconds");
    }
    if (!explicitPort) args.port = 0;
  } else {
    args.lan ||= Deno.env.get("S3SI_LAN_COMPANION") === "1";
    args.layoutFile ??= Deno.env.get("S3SI_OVERLAY_LAYOUT") || undefined;
  }
  return args;
}

const args = parseArgs(Deno.args);
const configuredLLMKey = Deno.env.get("S3SI_LLM_API_KEY")?.trim() || undefined;
const llm = !args.noLlm && args.llmUrl
  ? {
    url: args.llmUrl,
    model: args.llmModel,
    apiKey: configuredLLMKey,
    localLock: Deno.env.get("S3SI_LLM_LOCK"),
    allowRemote: args.allowRemoteLlm,
  }
  : undefined;
// Keep the credential in the in-memory options object only. This prevents
// unrelated child processes started by the analyzer from inheriting it.
Deno.env.delete("S3SI_LLM_API_KEY");
if (llm) {
  try {
    translationEndpoint(llm);
  } catch (error) {
    console.error(
      translationFailure(error) === "consent"
        ? "Remote translation sends cropped kill rows, OCR text and known names. Use --allow-remote-llm to opt in."
        : "Invalid --llm-url or --llm-model. Supply an HTTP(S) chat endpoint without embedded credentials.",
    );
    Deno.exit(2);
  }
}
if (!args.source && !args.file) {
  console.error("use --source or --file (see --help)");
  Deno.exit(2);
}
// Enabling the companion explicitly widens the bind address; the handler below
// still rejects non-companion routes from every non-loopback peer.
if (args.lan) args.host = "0.0.0.0";
const loopbackHost = "127.0.0.1";

let roster: string[] | null = null;
if (args.match) {
  try {
    const all = JSON.parse(
      await Deno.readTextFile(
        join(HERE, "..", "recognition", "gold", "rosters.json"),
      ),
    ) as Record<string, string[]>;
    roster = all[args.match] ?? null;
  } catch {
    roster = null;
  }
}

const overlayHtml = await Deno.readTextFile(OVERLAY_PATH);
const replayHtml = await Deno.readTextFile(REPLAY_PATH);
const companionHtml = await Deno.readTextFile(COMPANION_PATH);

// A layout file lets the GUI's editor survive restarts. Without one the
// overlay still supports live editing, it just cannot persist it.
const layoutFile = args.layoutFile ? resolve(args.layoutFile) : null;
let overlayLayout: OverlayLayout = defaultOverlayLayout();
// A failed standalone-editor write must not be overwritten by the previous
// on-disk copy on the next GET.
let layoutVolatile = false;

const layoutCache = layoutFile ? new LayoutFileCache(layoutFile) : null;

async function readLayoutFile(): Promise<OverlayLayout | null> {
  return layoutCache ? await layoutCache.read() : null;
}

async function writeLayoutFile(layout: OverlayLayout): Promise<boolean> {
  if (!layoutFile) return true;
  try {
    await Deno.mkdir(dirname(layoutFile), { recursive: true });
    const tmp = `${layoutFile}.${crypto.randomUUID()}.tmp`;
    try {
      await Deno.writeTextFile(tmp, `${JSON.stringify(layout, null, 2)}\n`);
      await Deno.rename(tmp, layoutFile);
    } finally {
      await Deno.remove(tmp).catch(() => undefined);
    }
    await layoutCache?.refresh(layout);
    return true;
  } catch (error) {
    console.error(`layout write failed: ${error}`);
    return false;
  }
}

overlayLayout = (await readLayoutFile()) ?? overlayLayout;
const LAYOUT_BODY_LIMIT = 64 * 1024;

const clients = new Map<WebSocket, OverlayClient>();
// Player sockets never join the live or legacy HUD broadcasts.
const players = new Set<WebSocket>();
/** Read-only companion viewers; never receive control and never write back. */
const companionClients = new Set<WebSocket>();
let state: PipelineState | null = null;
let lastStateAt = -Infinity;
/** Holds the finished battle's panel for the GUI-configured window. */
const postMatchLinger = new PostMatchLinger(overlayLayout.postMatchLingerSec);

/** Per-victim kill counts for the current battle, replayed on (re)connect. */
type BattleVictim = {
  id: number;
  victim: string;
  meaning: string | null;
  count: number;
};
/** Cumulative K/D timeline for the current battle, replayed on (re)connect. */
type BattleChartPoint = {
  t: number;
  k: number;
  d: number;
  tk: number;
  td: number;
};
/**
 * Fixed-HUD tactical events (special used/ready, death with special, wipeout)
 * for the current battle.  Replayed on (re)connect so the chart markers and
 * the tactical strip survive a Browser Source reload.
 */
type BattleEventNode = {
  event: string;
  t: number;
  battle_t: number;
  side?: "self" | "enemy";
  slot?: number;
  is_self?: boolean;
};
/** Ranked objective counters over battle time, replayed on (re)connect. */
type BattleObjectivePoint = {
  t: number;
  myRemaining: number;
  enemyRemaining: number;
  myLead: number;
};
let battleVictims: BattleVictim[] = [];
let battleChart: BattleChartPoint[] = [];
let battleEvents: BattleEventNode[] = [];
let battleObjective: BattleObjectivePoint[] = [];
const MAX_CHART_POINTS = 900;
const MAX_EVENT_NODES = 240;
const MAX_OBJECTIVE_POINTS = 900;

function resetBattleHistory(): void {
  battleVictims = [];
  battleChart = [];
  battleEvents = [];
  battleObjective = [];
}

type KillEvent = Extract<PipelineEvent, { victim_id: number }>;

function recordKill(event: KillEvent): void {
  // A kill whose card carried no readable victim still counts in K, but it
  // must not create a phantom "ENEMY" row in the ENEMIES list.
  if (event.victim_id < 0 && !event.victim && !event.victim_meaning) return;
  let victim = battleVictims.find((item) => item.id === event.victim_id);
  if (!victim) {
    victim = {
      id: event.victim_id,
      victim: event.victim ?? "",
      meaning: event.victim_meaning,
      count: 0,
    };
    battleVictims.push(victim);
  }
  victim.count++;
  if (event.victim) victim.victim = event.victim;
  if (event.victim_meaning) victim.meaning = event.victim_meaning;
}

function recordChartPoint(
  t: number,
  k: number,
  d: number,
  tk: number,
  td: number,
): void {
  if (!Number.isFinite(t)) return;
  const last = battleChart[battleChart.length - 1];
  const clampedT = last ? Math.max(last.t, t) : Math.max(0, t);
  const point = { t: clampedT, k, d, tk, td };
  if (
    last && Math.abs(last.t - point.t) < 0.01 &&
    last.k === point.k && last.d === point.d &&
    last.tk === point.tk && last.td === point.td
  ) return;
  battleChart.push(point);
  if (battleChart.length > MAX_CHART_POINTS) {
    battleChart.splice(0, battleChart.length - MAX_CHART_POINTS);
  }
}

function recordObjectivePoint(
  t: number,
  objective: { myRemaining: number; enemyRemaining: number; myLead: number },
): void {
  if (!Number.isFinite(t)) return;
  const last = battleObjective[battleObjective.length - 1];
  const clampedT = last ? Math.max(last.t, t) : Math.max(0, t);
  const point = {
    t: clampedT,
    myRemaining: objective.myRemaining,
    enemyRemaining: objective.enemyRemaining,
    myLead: objective.myLead,
  };
  if (
    last && last.myRemaining === point.myRemaining &&
    last.enemyRemaining === point.enemyRemaining &&
    last.myLead === point.myLead
  ) return;
  battleObjective.push(point);
  if (battleObjective.length > MAX_OBJECTIVE_POINTS) {
    battleObjective.splice(0, battleObjective.length - MAX_OBJECTIVE_POINTS);
  }
}

function renameVictim(
  update: {
    id: number;
    victim: string;
    meaning: string | null;
    merged: number[];
  },
): void {
  const merged = new Set(update.merged ?? []);
  let target = battleVictims.find((item) => item.id === update.id);
  if (!target && merged.size) {
    target = battleVictims.find((item) => merged.has(item.id));
    if (target) {
      merged.delete(target.id);
      target.id = update.id;
    }
  }
  if (!target) {
    if (!battleVictims.length) return;
    target = {
      id: update.id,
      victim: update.victim,
      meaning: update.meaning,
      count: 0,
    };
    battleVictims.push(target);
  }
  target.victim = update.victim;
  target.meaning = update.meaning;
  if (merged.size) {
    for (const old of merged) {
      const row = battleVictims.find((item) => item.id === old);
      if (!row || row === target) continue;
      target.count += row.count;
      if (!target.victim && row.victim) target.victim = row.victim;
      if (!target.meaning && row.meaning) target.meaning = row.meaning;
      battleVictims = battleVictims.filter((item) => item !== row);
    }
  }
}

function send(
  socket: WebSocket,
  group: Pick<Set<WebSocket>, "delete">,
  payload: string,
): void {
  if (socket.readyState !== WebSocket.OPEN) {
    group.delete(socket);
    return;
  }
  try {
    socket.send(payload);
  } catch {
    group.delete(socket);
  }
}

function broadcast(message: unknown): void {
  if (!clients.size && !companionClients.size) return;
  const payload = JSON.stringify(message);
  for (const socket of clients.keys()) send(socket, clients, payload);
  for (const socket of companionClients) {
    send(socket, companionClients, payload);
  }
}

function publishTimeline(message: TimelineMessage | null): void {
  if (!message || !players.size) return;
  const payload = JSON.stringify(message);
  for (const socket of players) send(socket, players, payload);
}

/**
 * Assist counts stay backend-only until the YOLO detector reaches production
 * recall: the pipeline keeps `assists` / `kills_total` for offline evaluation
 * (JSONL, run_file summary) and as separate recording markers. Keep them
 * out of live and legacy HUD counters.
 * Flip this to true to surface them in the overlay / companion.
 */
const ASSIST_UI = false;

/** Strip the assist counters from an outgoing state when the UI is off. */
function forGui(state: PipelineState): PipelineState {
  if (ASSIST_UI) return state;
  const copy: Record<string, unknown> = { ...state };
  delete copy.assists;
  delete copy.kills_total;
  return copy as unknown as PipelineState;
}

function withEvent(
  event: PipelineEvent,
  source: PipelineState,
): Record<string, unknown> {
  return {
    type: "event",
    event: event.type,
    t: event.t,
    battle_id: source.battle_id,
    battle_t: Math.max(0, source.battle_t - (source.t - event.t)),
    kills: source.kills,
    deaths: source.deaths,
    ...(ASSIST_UI
      ? { assists: source.assists, kills_total: source.kills_total }
      : {}),
    alive_self: source.alive_self,
    alive_enemy: source.alive_enemy,
    team_kills: source.team_kills,
    team_deaths: source.team_deaths,
    victim: event.type === "kill" ? event.victim : undefined,
    victim_id: event.type === "kill" ? event.victim_id : undefined,
    victim_meaning: event.type === "kill" ? event.victim_meaning : undefined,
    killer: event.type === "death" ? event.killer ?? undefined : undefined,
    with_special: event.type === "death" ? event.with_special : undefined,
    side: "side" in event ? event.side : undefined,
    slot: "slot" in event ? event.slot : undefined,
    is_self: event.type === "death_with_special" ? event.is_self : undefined,
    objective: source.objective,
  };
}

/** Tactical event node for the hydrate replay (markers on the chart). */
function eventNode(
  event: PipelineEvent,
  source: PipelineState,
): BattleEventNode | null {
  if (
    event.type !== "special_ready" && event.type !== "special_used" &&
    event.type !== "death_with_special" && event.type !== "wipeout"
  ) return null;
  const battleT = Math.max(0, source.battle_t - (source.t - event.t));
  return {
    event: event.type,
    t: event.t,
    battle_t: battleT,
    side: event.side,
    ...(event.type === "death_with_special"
      ? { slot: event.slot, is_self: event.is_self }
      : event.type === "wipeout"
      ? {}
      : { slot: event.slot }),
  };
}

/**
 * `/media` serving.
 *
 * mp4/webm/m4v need no work: the browser plays them directly, so the file is
 * streamed with byte-range support (206) and seeking stays native.  Everything
 * else (mkv/mov/ts/avi/...) is transmuxed to fragmented MP4 by ffmpeg on the
 * fly; killing the child when the client disconnects keeps a closed tab from
 * leaving a decoder running.
 */
const NATIVE_MEDIA: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
};

type MediaMode = "copy" | "h264";

let mediaProbeCache: { key: string; probe: MediaProbe } | null = null;

/** Read the first stream header once per file version so `/media` can pick a
 * remux (fast, lossless) or an H.264 transcode (HEVC/unsupported codecs). */
async function probeMedia(path: string): Promise<MediaProbe> {
  let probe: MediaProbe = {
    videoCodec: "",
    audioCodec: "",
    durationSec: null,
    browserPlayable: true,
  };
  // A missing recording must not turn /healthz into an HTTP 500. Keep the
  // actual analysis error and any indexed markers accessible to the viewer.
  const stat = await Deno.stat(path).catch(() => null);
  if (!stat) return probe;
  const key = `${path}\u0000${stat.size}\u0000${stat.mtime?.getTime() ?? 0}`;
  if (mediaProbeCache?.key === key) return mediaProbeCache.probe;
  try {
    const child = new Deno.Command(ffmpegCommand(), {
      args: ["-hide_banner", "-i", path],
      stdin: "null",
      stdout: "null",
      stderr: "piped",
    }).spawn();
    const stderr = await new Response(child.stderr).text();
    await child.status;
    probe = parseMediaProbe(stderr);
  } catch (error) {
    // A missing/broken ffmpeg should not block the cheap remux path; the
    // player retries with ?video=h264 and WebView2 shows the error instead.
    console.log(`replay: ffmpeg probe failed: ${error}`);
  }
  mediaProbeCache = { key, probe };
  return probe;
}

/**
 * Seekable remux serving: macOS WKWebView / AVFoundation refuses to play a
 * `<video>` whose source lacks HTTP byte-range support, so recordings that
 * need remuxing are materialized once as a temp `+faststart` MP4 and served
 * with `Accept-Ranges: bytes` / `206 Partial Content` like a native mp4.
 */
const remuxCache = new FaststartRemuxCache(async (input, output) => {
  const result = await new Deno.Command(ffmpegCommand(), {
    args: faststartRemuxArgs(input, output),
    stdin: "null",
    stdout: "null",
    stderr: "piped",
  }).output();
  if (!result.success) {
    const detail = new TextDecoder().decode(result.stderr).trim();
    throw new Error(detail || `ffmpeg exited with ${result.code}`);
  }
}, Deno.env.get("S3SI_REMUX_DIR") || undefined);

function cleanupRemux(): void {
  remuxCache.cleanupSync();
}

globalThis.addEventListener("unload", cleanupRemux);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  try {
    Deno.addSignalListener(signal, () => {
      cleanupRemux();
      Deno.exit(signal === "SIGINT" ? 130 : 143);
    });
  } catch {
    // Signal listeners are unsupported on some platforms.
  }
}

function transcodeResponse(
  path: string,
  startSec: number,
  method: "GET" | "HEAD",
  mode: MediaMode,
): Response {
  const headers = {
    "content-type": "video/mp4",
    "accept-ranges": "none",
    "cache-control": "no-store",
    "x-s3si-media-mode": mode,
  };
  if (method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  console.log(
    `replay: ${mode === "h264" ? "transcoding" : "remuxing"} ${path}` +
      (startSec > 0 ? ` from ${startSec}s` : ""),
  );
  const child = new Deno.Command(ffmpegCommand(), {
    args: [
      "-hide_banner",
      "-loglevel",
      "error",
      ...(startSec > 0 ? ["-ss", String(startSec)] : []),
      "-i",
      path,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-sn",
      "-dn",
      ...(mode === "h264"
        ? [
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-crf",
          "23",
          "-pix_fmt",
          "yuv420p",
        ]
        : ["-c:v", "copy"]),
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-movflags",
      "frag_keyframe+empty_moov+default_base_moof",
      "-f",
      "mp4",
      "pipe:1",
    ],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const kill = () => {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  };
  void child.status.catch(() => undefined);
  const body = transcodeStream(child.stdout, kill);
  return new Response(body, { headers });
}

const inputKey = Deno.env.get("S3SI_INPUT_KEY");
if (inputKey) Deno.env.delete("S3SI_INPUT_KEY");
const inputPreview = !args.file && inputKey ? new InputPreview(inputKey) : null;
const mediaPath = args.file ? resolve(args.file) : null;
// --loop is a legacy ffmpeg debugging mode. Without a known loop boundary,
// replay the video in the browser instead of indexing duplicate events forever.
const loopDuration = mediaPath && args.loop
  ? (await probeMedia(mediaPath)).durationSec
  : null;
const loopEnd = loopDuration && loopDuration > (args.start ?? 0)
  ? loopDuration
  : null;
const timeline = mediaPath
  ? new ReplayTimeline(args.start, loopEnd ?? Infinity, {
    names: !!llm,
    duration: args.duration,
  })
  : null;
await ensureModels();
const pipeline = await LivePipeline.create({
  onInputFrame: inputPreview?.capture.bind(inputPreview),
  device: args.source,
  file: args.file,
  start: args.start,
  duration: args.duration,
  loop: args.loop && (!mediaPath || loopEnd !== null),
  realtime: args.realtime,
  fps: args.fps,
  maxBufferSeconds: args.maxBufferSec,
  models: join(HERE, "..", "models_b4"),
  recognitionModels: join(HERE, "..", "recognition", "models"),
  contextModel: join(
    HERE,
    "..",
    "detect",
    "models",
    "context_mnv3s_512.onnx",
  ),
  contextCalibration: join(
    HERE,
    "..",
    "detect",
    "models",
    "context_small_calibration.json",
  ),
  hmm: join(HERE, "..", "temporal", "models", "hmm.json"),
  roster,
  uiLang: args.uiLang,
  teamModels: args.team ? join(HERE, "..", "models_b4") : undefined,
  assist: args.assist,
  assistModel: args.assistModel,
  recordObservations: args.recordObservations,
  layoutOffset: args.offset,
  autoLayout: args.autoLayout,
  llm,
  onName: (update) => {
    if (timeline) publishTimeline(timeline.rename(update));
    renameVictim(update);
    broadcast({
      type: "name",
      id: update.id,
      victim: update.victim,
      meaning: update.meaning,
      merged: update.merged,
    });
  },
  log: console.log,
});

state = pipeline.state;

async function handler(
  request: Request,
  info?: Deno.ServeHandlerInfo,
): Promise<Response> {
  const url = new URL(request.url);
  const route = resolveLiveRoute(url.pathname);
  const remoteHost = info && "hostname" in info.remoteAddr
    ? info.remoteAddr.hostname
    : "";
  const upgrade =
    (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
  const access = decideAccess({
    route,
    method: request.method,
    remoteHost,
    lanEnabled: args.lan,
    lanToken: args.lanToken,
    token: companionTokenFrom(url),
    upgrade,
  });
  if (!access.allow) {
    const text = access.reason === "bad-token"
      ? "invalid companion token"
      : access.reason === "not-companion"
      ? "not found"
      : "forbidden";
    return new Response(text, {
      status: access.status,
      headers: { "cache-control": "no-store" },
    });
  }
  if (url.pathname === "/input-frame") {
    return inputPreview?.request(request, remoteHost) ??
      new Response(null, { status: 404 });
  }
  if (url.pathname === "/obs-test") {
    if (!inputPreview?.accepts(request, remoteHost, "POST")) {
      return new Response(null, { status: 404 });
    }
    if (state?.active) return new Response(null, { status: 409 });
    // Only existing OBS sockets receive this marker. Never put it in the
    // event stream, saved layout, reconnect history or battle state.
    const marker = JSON.stringify({
      type: "obs-test",
      until: Date.now() + 5000,
    });
    let sent = false;
    for (const [socket, role] of clients) {
      if (role !== "obs" || socket.readyState !== WebSocket.OPEN) continue;
      try {
        socket.send(marker);
        sent = true;
      } catch {
        clients.delete(socket);
      }
    }
    return new Response(null, { status: sent ? 204 : 409 });
  }
  if (url.pathname === "/layout.json") {
    // A replay gets one read-only layout snapshot. Concurrent live edits
    // neither change the recording's HUD nor accept writes from the player.
    if (args.file) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("read-only replay layout", {
          status: 405,
          headers: { allow: "GET, HEAD" },
        });
      }
      return Response.json(overlayLayout, {
        headers: { "cache-control": "no-store" },
      });
    }
    if (request.method === "POST" || request.method === "PUT") {
      const body = await request.text();
      if (body.length > LAYOUT_BODY_LIMIT) {
        return Response.json({ error: "layout too large" }, { status: 413 });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        return Response.json({ error: "invalid JSON" }, { status: 400 });
      }
      overlayLayout = sanitizeOverlayLayout(parsed);
      const saved = await writeLayoutFile(overlayLayout);
      layoutVolatile = layoutFile != null && !saved;
      if (!saved) {
        return Response.json(
          { error: "layout write failed", layout: overlayLayout },
          { status: 500, headers: { "cache-control": "no-store" } },
        );
      }
      return Response.json(overlayLayout, {
        headers: { "cache-control": "no-store" },
      });
    }
    // The GUI owns the file while the server only reads it, so pick up edits
    // made while the OBS source is already attached (and while the GUI editor
    // works with the live server stopped, then started later).
    if (!layoutVolatile) {
      const fromFile = await readLayoutFile();
      if (fromFile) overlayLayout = fromFile;
    }
    return Response.json(overlayLayout, {
      headers: { "cache-control": "no-store" },
    });
  }
  if (url.pathname === "/ws") {
    if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const requestedRole = url.searchParams.get("role");
    const role = overlayClient(requestedRole, !!args.file);
    if (!role) return new Response("wrong source", { status: 409 });
    const { socket, response } = Deno.upgradeWebSocket(request);
    if (timeline && requestedRole === "player") {
      socket.onopen = () => {
        players.add(socket);
        send(socket, players, JSON.stringify(timeline.snapshot()));
      };
      socket.onclose = socket.onerror = () => players.delete(socket);
      return response;
    }
    socket.onopen = () => {
      clients.set(socket, role);
      if (state) socket.send(JSON.stringify(forGui(state)));
      // A Browser Source opened mid-battle otherwise starts with an empty
      // victim list and chart until the next event.  Replay the accumulated
      // battle history so a reload is visually identical to an uninterrupted
      // source.
      if (
        battleVictims.length || battleChart.length || battleEvents.length ||
        battleObjective.length
      ) {
        socket.send(JSON.stringify({
          type: "hydrate",
          battle_id: state?.battle_id ?? 0,
          victims: battleVictims,
          chartPoints: battleChart,
          events: battleEvents,
          objectivePoints: battleObjective,
        }));
      }
    };
    socket.onclose = () => clients.delete(socket);
    socket.onerror = () => clients.delete(socket);
    return response;
  }
  if (url.pathname === "/" || url.pathname === "/overlay.html") {
    if (!!args.file !== (url.searchParams.get("replay") === "1")) {
      // Don't let an old OBS URL turn into a replay after a full page reload.
      return new Response(null, { status: 404 });
    }
    return new Response(overlayHtml, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }
  if (url.pathname === "/player" || url.pathname === "/replay") {
    if (!args.file) return new Response(null, { status: 404 });
    return new Response(replayHtml, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }
  if (url.pathname === "/companion" || url.pathname === "/companion.html") {
    return new Response(request.method === "HEAD" ? null : companionHtml, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      },
    });
  }
  if (url.pathname === "/companion/ws") {
    const { socket, response } = Deno.upgradeWebSocket(request);
    socket.onopen = () => {
      companionClients.add(socket);
      if (state) socket.send(JSON.stringify(state));
      if (
        battleVictims.length || battleChart.length || battleEvents.length ||
        battleObjective.length
      ) {
        socket.send(JSON.stringify({
          type: "hydrate",
          battle_id: state?.battle_id ?? 0,
          victims: battleVictims,
          chartPoints: battleChart,
          events: battleEvents,
          objectivePoints: battleObjective,
        }));
      }
    };
    // The companion is a read-only mirror: never act on inbound frames.
    socket.onmessage = () => undefined;
    socket.onclose = () => companionClients.delete(socket);
    socket.onerror = () => companionClients.delete(socket);
    return response;
  }
  if (url.pathname === "/media") {
    if (!mediaPath) return new Response("not found", { status: 404 });
    try {
      await Deno.stat(mediaPath);
    } catch {
      return new Response("not found", { status: 404 });
    }
    const method = request.method === "HEAD" ? "HEAD" : "GET";
    const ext = extname(mediaPath).toLowerCase();
    const native = NATIVE_MEDIA[ext];
    const requested = url.searchParams.get("video");
    const forceH264 = requested === "h264";
    if (native && !forceH264) {
      return await fileRangeResponse(
        mediaPath,
        native,
        method,
        request.headers.get("range"),
      );
    }
    const startSec = Number(url.searchParams.get("start") ?? 0);
    let mode: MediaMode = "copy";
    if (forceH264) {
      mode = "h264";
    } else if (requested !== "copy") {
      const probe = await probeMedia(mediaPath);
      mode = probe.browserPlayable ? "copy" : "h264";
    }
    if (mode === "copy") {
      // Remux the whole recording once to a faststart MP4, then serve it with
      // byte-range support.  A `--start` offset needs no slice here: the
      // player seeks the seekable file to `health.start` on loadedmetadata.
      try {
        const remuxed = await remuxCache.remux(mediaPath);
        return await fileRangeResponse(
          remuxed,
          "video/mp4",
          method,
          request.headers.get("range"),
        );
      } catch (error) {
        console.log(
          `replay: faststart remux failed, falling back to fragmented stream: ${error}`,
        );
      }
    }
    return transcodeResponse(
      mediaPath,
      Number.isFinite(startSec) && startSec > 0 ? startSec : 0,
      method,
      mode,
    );
  }
  if (url.pathname === "/healthz") {
    let media: Record<string, unknown> | null = null;
    if (mediaPath) {
      const probe = await probeMedia(mediaPath);
      media = {
        codec: probe.videoCodec,
        audio: probe.audioCodec,
        duration: probe.durationSec,
        playable: probe.browserPlayable,
        mode: probe.browserPlayable ? "copy" : "h264",
      };
    }
    // One verdict for the whole pipeline: `/healthz` is polled by the GUI, so
    // the "running smoothly" pill can never disagree with the reported lag,
    // frame budget, measured rate or upstream capture drops.
    const snapshot = pipeline.state;
    const captureReads = pipeline.captureReadHealth;
    const health = evaluateLiveHealth(
      {
        ...snapshot,
        last_frame_age_ms: pipeline.lastFrameAgeMs,
        // Evaluated at request time: the state snapshot is only as fresh as the
        // last frame, and a stalled pipeline must not keep reporting drops that
        // already stopped.
        capture_drops_recent: pipeline.captureDropsRecent,
        capture_read_ms: captureReads.last_read_ms,
        capture_max_read_ms: captureReads.max_read_ms,
        capture_blocked_reads: captureReads.blocked_reads,
        capture_blocked_recent: captureReads.blocked_recent,
        capture_blocked_consecutive: captureReads.consecutive_blocked,
        capture_blocked_total_ms: captureReads.blocked_total_ms,
        capture_current_block_ms: captureReads.current_block_ms,
      },
      { wallClock: !args.file || args.realtime },
    );
    const counts = overlayClientCounts(clients.values());
    counts.replay_clients += players.size;
    return Response.json({
      mode: args.file ? "file" : "live",
      realtime: args.realtime,
      ...(timeline
        ? {
          replay_analysis: timeline.progress,
          loop_playback: args.loopPlayback || args.loop,
        }
        : {}),
      clients: clients.size + players.size,
      ...counts,
      companion_clients: companionClients.size,
      lan_companion: args.lan,
      replay_url: args.file
        ? `http://${loopbackHost}:${args.port}/player`
        : null,
      start: args.start ?? 0,
      ui_lang: pipeline.uiLang,
      health,
      media,
      // Translation can finish after the last frame. Preserve the displayed
      // match, including linger and errors, and refresh the asynchronous field.
      state: state && { ...state, translation: snapshot.translation },
    });
  }
  return new Response("not found", { status: 404 });
}

Deno.serve(
  {
    hostname: args.host,
    port: args.port,
    onListen: ({ hostname, port }) => {
      args.port = port; // Keep /healthz.replay_url accurate for --port 0.
      const host = `${hostname}:${port}`;
      if (args.file) {
        console.log(`replay HUD:  http://${host}/overlay.html?replay=1`);
        console.log(`WebSocket:   ws://${host}/ws?role=replay`);
      } else {
        console.log(`OBS overlay: http://${host}/`);
        console.log(`WebSocket:   ws://${host}/ws`);
      }
      console.log(`source:      ${args.source ?? args.file}`);
      if (args.file) {
        console.log(`replay:      http://${hostname}:${port}/player`);
      }
      if (args.lan) {
        console.log(
          `companion:   http://<lan-ip>:${port}/companion` +
            (args.lanToken ? `?t=${args.lanToken}` : "") +
            " (read-only, LAN only)",
        );
      }
      if (layoutFile) {
        console.log(`layout:      ${layoutFile}`);
      }
    },
  },
  handler,
);

async function consumePipeline(): Promise<void> {
  // One lightweight diagnostics line every 5 s. When a report like
  // SpaceI5-950 arrives, the answer ("was the CPU behind the picture, or did
  // ffmpeg drop frames before we saw them?") has to be readable from live.log
  // without re-running the match.
  let lastDiagAt = 0;
  for await (const update of pipeline.run()) {
    if (timeline) {
      publishTimeline(timeline.advance(update.state.t, update.events));
    }
    inputPreview?.publish(update.state);
    // Pick up GUI edits without restarting the server; the overlay page polls
    // /layout.json, which also refreshes `overlayLayout` here.
    postMatchLinger.setSeconds(overlayLayout.postMatchLingerSec);
    for (const event of update.events) {
      if (event.type === "session_start") {
        console.log(
          `[live] session_start battle=${event.battle_id} t=${
            event.t.toFixed(1)
          }`,
        );
        postMatchLinger.startBattle();
        resetBattleHistory();
        broadcast({ type: "reset", t: event.t });
        continue;
      }
      if (event.type === "session_end") {
        console.log(
          `[live] session_end battle=${event.battle_id} t=${
            event.t.toFixed(1)
          } ` +
            `kills=${update.state.kills} deaths=${update.state.deaths} ` +
            `capture_drops=${update.state.capture_dropped_frames ?? 0} ` +
            `capture_blocked=${
              update.state.capture_blocked_reads ?? 0
            } capture_blocked_ms=${update.state.capture_blocked_total_ms ?? 0}`,
        );
        postMatchLinger.endBattle(event.battle_id, event.t);
        continue;
      }
      const node = eventNode(event, update.state);
      if (node) {
        battleEvents.push(node);
        if (battleEvents.length > MAX_EVENT_NODES) {
          battleEvents.splice(0, battleEvents.length - MAX_EVENT_NODES);
        }
        broadcast(withEvent(event, update.state));
        continue;
      }
      // Assists ride the same state message but must not touch the kill
      // ledger or the K/D chart.  They are backend-only while ASSIST_UI is
      // off, so offline runs still log them and the browser stays unchanged.
      if (event.type === "assist") {
        if (ASSIST_UI) broadcast(withEvent(event, update.state));
        continue;
      }
      if (event.type !== "kill" && event.type !== "death") continue;
      if (event.type === "kill") recordKill(event);
      recordChartPoint(
        Math.max(0, update.state.battle_t - (update.state.t - event.t)),
        update.state.kills,
        update.state.deaths,
        update.state.team_kills,
        update.state.team_deaths,
      );
      if (update.state.objective) {
        recordObjectivePoint(
          Math.max(0, update.state.battle_t - (update.state.t - event.t)),
          update.state.objective,
        );
      }
      broadcast(withEvent(event, update.state));
    }
    postMatchLinger.observe(update.state);
    state = postMatchLinger.apply(update.state);
    if (update.state.t - lastStateAt >= 1 || update.events.length) {
      lastStateAt = update.state.t;
      if (update.state.active) {
        recordChartPoint(
          update.state.battle_t,
          update.state.kills,
          update.state.deaths,
          update.state.team_kills,
          update.state.team_deaths,
        );
        if (update.state.objective) {
          recordObjectivePoint(
            update.state.battle_t,
            update.state.objective,
          );
        }
      }
      broadcast(forGui(state));
    }
    const now = performance.now();
    if (now - lastDiagAt >= 5000) {
      lastDiagAt = now;
      const s = update.state;
      console.log(
        `[live] t=${s.t.toFixed(1)} fps_actual=${s.effective_fps ?? 0} ` +
          `process_ms=${s.process_ms ?? 0} lag_ms=${s.lag_ms ?? 0} ` +
          `queue=${s.queue_depth ?? 0} drops_capture=${
            s.capture_dropped_frames ?? 0
          } drops_pipeline=${s.dropped_frames ?? 0} capture_read_ms=${
            s.capture_read_ms ?? 0
          } capture_blocked=${s.capture_blocked_reads ?? 0} ` +
          `capture_blocked_recent=${s.capture_blocked_recent ?? 0} ` +
          `capture_block_ms=${s.capture_current_block_ms ?? 0} ` +
          `capture_warning=${!!s.capture_warning} active=${s.active} ` +
          entryDiagnostics(s) + (args.file ? " mode=file" : " mode=live"),
      );
    }
  }
}

function reportFatal(error: unknown): void {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  state = { ...(state ?? pipeline.state), error: String(error) } as
    & PipelineState
    & {
      error: string;
    };
  broadcast(forGui(state));
}

if (timeline) {
  // Keep the media and indexed events available to late or reconnecting
  // viewers after analysis stops, including partial results on a failure.
  try {
    await consumePipeline();
    if (!pipeline.state.frames) throw new Error("No video frames decoded");
    publishTimeline(timeline.finish("complete"));
    console.log("source finished");
  } catch (error) {
    publishTimeline(timeline.finish("error"));
    reportFatal(error);
  }
} else {
  // Live capture can lose OBS Virtual Camera on a scene switch or ffmpeg can
  // restart; reconnect instead of killing the overlay for the rest of the
  // stream.
  let backoff = 1000;
  while (true) {
    const startedAt = performance.now();
    // The live timeline restarts at 0 after a camera reconnect, so the old
    // state-broadcast watermark would suppress ticks for the length of the
    // previous run.
    lastStateAt = -Infinity;
    try {
      await consumePipeline();
      console.log("live source finished; reconnecting");
    } catch (error) {
      reportFatal(error);
    }
    // A stream that stayed healthy for 30 s was not a crash loop; retry at
    // the fast cadence again.
    if (performance.now() - startedAt >= 30_000) backoff = 1000;
    console.log(`camera reconnect in ${backoff} ms`);
    await new Promise((resolve) => setTimeout(resolve, backoff));
    backoff = Math.min(backoff * 2, 10_000);
  }
}
