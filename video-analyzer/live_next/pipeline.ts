/**
 * OCR + context + temporal live pipeline.
 *
 * Every frame runs the screen-context classifier and the deterministic
 * temporal state machine.  The expensive OCR readers are event-scheduled
 * instead of run on every frame:
 *
 *   timer    2 Hz, always (cheap; proves the battle HUD is up)
 *   death    immediately on a banner onset, then 2 Hz (4-px bright signature)
 *   respawn  2 Hz while a battle is open and the FSM believes the player is dead
 *   feed     immediately on a text-column change, then 0.4 s, and never at all
 *            when the fast `hasKillfeedCandidate` pre-check sees no text band
 *
 * Recognition never gates a state for a fixed time.  The temporal FSM owns the
 * screen state; the scheduler only decides when to spend an inference.
 */

import { ContextClassifier, type Signals } from "./context.ts";
import {
  type CameraFrame,
  type CameraOptions,
  MARKER_H,
  MARKER_W,
  readCameraFrames,
} from "./camera.ts";
import { detectFeedCards, type FeedCard } from "./feed_cards.ts";
import { type EntryState, entryState, timerWindow } from "./entry_timer.ts";
import { HudOffsetAggregator, type LayoutOffset } from "./layout.ts";
import { type Observation, OnlineFusion, type StepEvent } from "./temporal.ts";
import {
  type Box,
  Crop,
  findTextLines,
  hasDeathText,
  hasFeedCandidate,
  isCountedFeedRow,
  SplatoonOCR,
  type UiLang,
  type UiLangOption,
} from "./ocr.ts";
import {
  AssistYoloDetector,
  defaultAssistModelPath,
  type YoloDetection,
} from "./assist_yolo.ts";
import {
  AsyncAssistRunner,
  MAX_ASYNC_ASSIST_LAG_SEC,
} from "./assist_yolo_async.ts";
import {
  AssistEventMachine,
  type AssistHit,
  type AssistScene,
} from "./assist_events.ts";
import { frameSize, secondsBetween, wallSec } from "./domain_types.ts";
import { BattleClockEstimator, MIN_TIMER_CONFIDENCE } from "./battle_clock.ts";
import { PlayfieldClock } from "./playfield_clock.ts";
export { BattleClockEstimator } from "./battle_clock.ts";
import {
  ModelManifestError,
  NonFiniteModelOutputError,
} from "./model_manifest.ts";
import { MarkerCadence, TwoStageGate } from "./two_stage_gate.ts";
import {
  createObservationRecorder,
  type ObservationRecorder,
} from "./observation_record.ts";
import { buildObservationHeader } from "./observation_freshness.ts";
import {
  type FrameObservation,
  OBSERVATION_KIND,
  OBSERVATION_VERSION,
} from "./kernel/observation.ts";
import { CaptureDropCounter } from "./capture_drops.ts";
import {
  CaptureReadMonitor,
  type CaptureReadReport,
  Ewma,
  FrameRateMeter,
} from "./health.ts";
import { NameBook } from "./names.ts";
import {
  isLocalTranslation,
  type LlmNameOptions,
  recognizeName,
  type TranslationFailure,
  translationFailure,
} from "./llm-name.ts";
import {
  ObjectiveScoreReader,
  type ObjectiveState,
} from "./objective_score.ts";
import { type ModeHint, ModeHintTracker } from "./mode_hint.ts";
import { bgrToPngDataUrl } from "./png.ts";
import {
  cleanKiller,
  readSpecialTiles,
  type SpecialEvent,
  SpecialHudTracker,
  type SpecialSide,
  type SpecialTileRead,
  WipeoutLatch,
} from "./special_hud.ts";
import { PersonalSlotTracker, TeamLedger, type TeamState } from "./team.ts";

/**
 * Geometry of the marker crop the detector runs on.
 *
 * The two axes are separate types, so the episode tracker's pixel distances
 * cannot mix them (PR #167 scaled a normalised x by the frame height).
 */
const MARKER_FRAME = frameSize(MARKER_W, MARKER_H);

export type PipelineOptions = CameraOptions & {
  models: string;
  recognitionModels: string;
  contextModel: string;
  /**
   * @deprecated The live path now uses a deterministic hysteresis FSM.
   * The path is accepted for compatibility with older launch commands.
   */
  hmm?: string;
  /** Optional closed-set roster for kill-feed victim matching. */
  roster?: string[] | null;
  /**
   * UI language of the recording: `zh-Hans` (default), `zh-Hant`, `ja`, `en`
   * or `auto` (first readable feed row).  Only the kill-feed / death grammar
   * changes; OCR itself is multilingual.
   */
  uiLang?: UiLangOption;
  /** Enables the eight-slot icon/map ledger (models_b4). */
  teamModels?: string;
  /**
   * Read the native top-HUD tiles for special-ready state and wipeouts.
   * Default true; it only needs the extra crop, no model.
   */
  specialHud?: boolean;
  /**
   * Enable assist YOLO detection.  Default true; `--no-assist` sets this to
   * false so neither the model nor its worker is loaded.
   */
  assist?: boolean;
  /**
   * Run assist YOLO inside a background Deno Worker so ONNX inference never
   * blocks live frame ingestion or interactive realtime file replay.  Defaults
   * to `!file || realtime === true`; offline file evaluation (`--no-realtime`,
   * `eval_lomo.ts`, `run_file.ts`) stays synchronous for 100% deterministic
   * replay.
   */
  assistAsync?: boolean;
  /**
   * Assist YOLO model.  Defaults to `<models>/assist-yolo.onnx`; when the file
   * is missing the pipeline logs once and runs with assists disabled.
   */
  assistModel?: string;
  /** Vision LLM for the canonical victim name and its Chinese meaning. */
  llm?: LlmNameOptions;
  /** Fixed top-HUD calibration offset in nominal 1920x1080 space. */
  layoutOffset?: LayoutOffset;
  /**
   * Infer `layoutOffset` from the context model's `offset` head.  No extra
   * model is loaded: confident `hud` frames already carry `(dx, dy)`.
   */
  autoLayout?: boolean;
  /**
   * @deprecated Alias for `autoLayout`; the old `hud11n_960.onnx` one-shot
   * detector is no longer loaded.
   */
  layoutModel?: string;
  /** Optional threshold calibration JSON for `contextModel`. */
  contextCalibration?: string;
  log?: (line: string) => void;
  trace?: boolean;
  /** Optional synchronous local preview. Borrowed input, never included in state. */
  onInputFrame?: (frame: CameraFrame) => void;
  onObservation?: (observation: Observation) => void;
  /**
   * Write every frame's sensor output as a versioned `FrameObservation` JSONL
   * stream (`.gz` compresses).  Off by default and best-effort: a recorder
   * failure logs once and never stops the match.  This is the seam that makes
   * `deno task replay:kernel` possible without a camera or a GPU.
   */
  recordObservations?: string;
  /** Late canonical name for an identity (LLM reading). */
  onName?: (
    update: {
      battle_id: number;
      id: number;
      victim: string;
      meaning: string | null;
      merged: number[];
    },
  ) => void;
};

/**
 * Decides whether assist YOLO runs in a background Deno Worker or synchronously
 * on the main thread.
 *
 * Live capture (`!file`) and interactive realtime file replay (`file` with
 * `realtime === true`) default to worker mode so synchronous ONNX inference
 * never blocks Deno's event loop (`/media` streaming, WebSocket broadcasts).
 * Offline file evaluation (`eval_lomo.ts`, `run_file.ts`, `--no-realtime`)
 * stays synchronous for deterministic results.
 */
export function resolveAssistAsync(
  opts: Pick<PipelineOptions, "assistAsync" | "file" | "realtime">,
): boolean {
  return opts.assistAsync ?? (!opts.file || opts.realtime === true);
}

/** Enemy slots are indices 4..7 of the eight-slot top-HUD ledger. */
function enemySlotsOf(slots: readonly string[]): boolean[] {
  const out: boolean[] = [];
  for (let i = 4; i < 8; i++) out.push(slots[i] !== "D");
  return out;
}

/** Collapse the temporal `Signal` union into the observation's tri-state flag. */
function signalFlag(
  value: boolean | { visible?: boolean } | null | undefined,
): boolean | null {
  if (value === null || value === undefined) return null;
  return typeof value === "boolean" ? value : value.visible ?? null;
}

export type PipelineEvent =
  | {
    type: "session_start";
    t: number;
    session_id: number;
    battle_id: number;
  }
  | {
    type: "session_end";
    t: number;
    session_id: number;
    battle_id: number;
    kills: number;
    deaths: number;
  }
  | {
    type: "death";
    t: number;
    session_id: number;
    battle_id: number;
    episode_id: number;
    deaths: number;
    confidence: number;
    /** Killer/weapon from the death banner, when the OCR read one. */
    killer?: string | null;
    /** The player's own special was ready when they were splatted. */
    with_special?: boolean;
  }
  | {
    type: "death_end";
    t: number;
    session_id: number | null;
    episode_id: number;
    duration: number;
  }
  | {
    type: "kill" | "assist";
    t: number;
    session_id: number | null;
    battle_id: number;
    victim: string | null;
    /** Stable per-battle identity; the overlay groups rows by this. */
    victim_id: number;
    victim_meaning: string | null;
    marker: string;
    kills: number;
    assists?: number;
  }
  | {
    type: "special_ready";
    t: number;
    battle_id: number;
    side: SpecialSide;
    /** 0..3 within the side, in top-HUD order. */
    slot: number;
  }
  | {
    type: "special_used";
    t: number;
    battle_id: number;
    side: SpecialSide;
    slot: number;
  }
  | {
    type: "death_with_special";
    t: number;
    battle_id: number;
    side: SpecialSide;
    slot: number;
    /** `true` when the roster ledger identified this slot as the player. */
    is_self: boolean;
  }
  | {
    type: "wipeout";
    t: number;
    battle_id: number;
    side: SpecialSide;
    /** Battle-clock position (0:00 at the bell) for the overlay chart. */
    battle_t: number;
  };

/** One death-banner killer reading, kept for the recent-cause history. */
export type DeathLogEntry = {
  t: number;
  killer?: string;
  with_special?: boolean;
};

export type PipelineState = {
  type: "state";
  live: true;
  t: number;
  battle_id: number;
  kills: number;
  deaths: number;
  assists: number;
  /** kills + assists: the result screen's combined splat counter. */
  kills_total: number;
  /** Assist-shaped hits dropped as fixed HUD (debug/diagnostic only). */
  assists_filtered: number;
  /** Two-stage gate: how many frames ran L2 vs were skipped. */
  assist_l2?: {
    total_frames: number;
    l2_frames_evaluated: number;
    l2_frames_skipped: number;
    windows_opened: number;
    skip_ratio: number;
    evaluation_ratio: number;
  };
  alive_self: number;
  alive_enemy: number;
  team_kills: number;
  team_deaths: number;
  battle_t: number;
  /** Configured analysis rate (`--fps`), not the measured one. */
  fps: number;
  /** Frames actually processed per wall-clock second (0 = not measured yet). */
  effective_fps?: number;
  /** Frames processed since startup, used to ignore model warm-up. */
  frames: number;
  /**
   * Live capture only: frames ffmpeg/dshow dropped before this process saw
   * them. Session total plus the trailing 5 s window, so a starved capture
   * pipeline is visible even when the mailbox is empty and `dropped_frames`
   * is 0.
   */
  capture_dropped_frames?: number;
  capture_drops_recent?: number;
  /** Live capture read/wait latency and capture-link blockage telemetry. */
  capture_read_ms?: number;
  capture_max_read_ms?: number;
  capture_blocked_reads?: number;
  capture_blocked_recent?: number;
  capture_blocked_consecutive?: number;
  capture_blocked_total_ms?: number;
  capture_current_block_ms?: number;
  capture_warning?: boolean;
  source: string;
  active: boolean;
  scene?: string;
  kills_matched: number;
  kills_unmatched: number;
  /** No gateway URL, names or server error text in the translation status. */
  translation?: "waiting" | "ok" | TranslationFailure;
  slots?: string[];
  ledger_deaths?: number;
  /** Live diagnostics: what the screen context and temporal FSM saw last frame. */
  context?: string;
  confidence?: number;
  signals?: Signals;
  timer?: number | null;
  timer_box?: Box;
  timer_source?: "nominal" | "inset";
  timer_confidence?: number;
  timer_valid?: boolean;
  entry_state?: EntryState;
  entry_suppressed?: boolean;
  hmm?: string;
  /** How far the analysis clock trails the wall clock, in ms. */
  lag_ms?: number;
  /** Wall time the last frame spent in process(), smoothed over recent frames. */
  process_ms?: number;
  /** Live mailbox: raw frames dropped before they reached the decoders. */
  dropped_frames?: number;
  /** Live buffer: raw frames still queued behind the last decoded frame. */
  queue_depth?: number;
  /** Live buffer: queued backlog expressed as video time, in ms. */
  queue_ms?: number;
  /** Measured or explicit top-HUD offset in nominal 1920x1080 space. */
  layout_offset?: LayoutOffset;
  /**
   * Ranked objective counters read from the top HUD.  `null` in Turf War, the
   * lobby, the result screen and before the first confirmed read.
   * `myLead = enemyRemaining - myRemaining` (positive = our team ahead).
   */
  objective?: ObjectiveState | null;
  /** Ally special-ready flags, top-HUD slot order. */
  special_ready_self?: boolean[];
  /** Enemy special-ready flags, top-HUD slot order. */
  special_ready_enemy?: boolean[];
  special_ready_self_count?: number;
  special_ready_enemy_count?: number;
  /** Most recent personal deaths with the banner killer, newest last. */
  death_log?: DeathLogEntry[];
};

type OcrCache = {
  timer: { t: number; seconds: number | null; confidence: number };
  death: {
    t: number;
    visible: boolean;
    kind: string | null;
    /** Killer segment of a personal death banner, raw OCR. */
    value: string | null;
    confidence: number;
  };
  respawn: { t: number; seconds: number | null; confidence: number };
  /** Every decoded kill row (plus localized death rows) from the latest OCR tick, oldest (top) first. */
  feed: {
    t: number;
    rows: Array<{
      marker: string;
      victim: string | null;
      key: string | null;
      confidence: number;
      /** Top edge of the row inside the feed crop; disambiguates stacked cards. */
      y: number;
      /** Full-width row image for the vision LLM. */
      card: Crop;
    }>;
  } | null;
};

const FEED_STRIDE = 4;
const TIMER_STRIDE = 5;
const DEATH_STRIDE = 5;
/**
 * Objective counters change at most a few points per second.  Reading them at
 * half the frame cadence (~5 Hz at 10 fps) halves the extra cost while a
 * two-read confirmation still lands within ~0.4 s.
 */
const OBJECTIVE_STRIDE = 2;

/**
 * Coarse white-text signature of the kill-feed text column.  The feed is a
 * static stack of rows; only a new row changes the signature, so unchanged
 * frames skip both OCR heads.  This is a content trigger, not a hold timer.
 *
 * The 205 luma threshold matches `findTextLines` / `hasKillfeedCandidate`:
 * with 170 every bright ink splash and map bloom behind the feed counted as a
 * signature change and re-ran PP-OCRv5 several times per second.
 */
function feedSignature(crop: Crop): number {
  let hash = 2166136261;
  const x0 = Math.min(169, Math.max(0, crop.width - 1));
  for (let y = 0; y < crop.height; y += 2) {
    for (let x = x0; x < crop.width; x += 2) {
      const i = (y * crop.width + x) * 3;
      const luma = (crop.data[i] + crop.data[i + 1] + crop.data[i + 2]) / 3;
      if (luma >= 205) {
        hash ^= ((x << 9) | y) >>> 0;
        hash = Math.imul(hash, 16777619) >>> 0;
      }
    }
  }
  return hash;
}

/**
 * Quantized bright-pixel hash of the death banner.  Sampling every 4th pixel
 * keeps this ~6k luma reads (well under a millisecond) while the 4-px cell
 * quantization ignores glyph antialiasing, so a static banner keeps one
 * signature and a new banner (different cause/player text) changes it.
 */
function deathSignature(crop: Crop): number {
  let hash = 2166136261;
  for (let y = 0; y < crop.height; y += 4) {
    for (let x = 0; x < crop.width; x += 4) {
      const i = (y * crop.width + x) * 3;
      const luma = (crop.data[i] + crop.data[i + 1] + crop.data[i + 2]) / 3;
      if (luma >= 205) {
        hash ^= (((x >> 2) << 9) | (y >> 2)) >>> 0;
        hash = Math.imul(hash, 16777619) >>> 0;
      }
    }
  }
  return hash;
}

type NameJob = {
  battleId: number;
  id: number;
  card: Crop;
  ocrText: string;
  confidence?: number;
  queuedAt: number;
};

/**
 * Best-effort enrichment only. NameBook still observes every kill immediately.
 * Keep at most two sets of four opponents waiting during a slow match. Once
 * saturated, prefer recent rows and leave older names at their OCR spelling.
 */
export class NameTranslationQueue {
  #pending: NameJob[] = [];
  #active = new Set<number>();
  #confirmed = new Map<number, number>();
  #battle = new AbortController();
  #limit: number;
  #initialRequest = true;
  status: PipelineState["translation"] = "waiting";

  constructor(
    private readonly llm: LlmNameOptions,
    private readonly names: NameBook,
    private readonly onName: PipelineOptions["onName"],
    private readonly log: (line: string) => void,
    private readonly recognize = recognizeName,
  ) {
    this.#limit = isLocalTranslation(llm) ? 1 : 2;
  }

  reset(): void {
    this.#battle.abort();
    this.#battle = new AbortController();
    this.#pending = [];
    this.#confirmed.clear();
    this.status = "waiting";
    // A cancelled job keeps its slot until its request has actually settled.
  }

  enqueue(
    id: number,
    card: Crop,
    ocrText: string,
    confidence?: number,
    battleId = 0,
  ): void {
    const job = {
      battleId,
      id,
      card,
      ocrText,
      confidence,
      queuedAt: performance.now(),
    };
    if (!this.#needed(job)) return;
    const index = this.#pending.findIndex((pending) =>
      pending.id === id && pending.ocrText === ocrText
    );
    if (index !== -1) {
      if ((confidence ?? -1) >= (this.#pending[index].confidence ?? -1)) {
        this.#pending[index] = job;
      }
      return;
    }
    if (this.#pending.length >= 8) this.#pending.shift();
    this.#pending.push(job);
    this.#drain();
  }

  #needed({ id, ocrText, confidence }: NameJob): boolean {
    const identity = this.names.get(id);
    if (!identity) return false; // merged into another identity
    // Never cache based on fuzzy OCR identity alone. A different spelling
    // or a clearer row can correct a previous read, even for the same ID.
    const confirmed = this.#confirmed.get(id);
    return !identity.meaning || identity.name !== ocrText ||
      confidence === undefined || confirmed === undefined ||
      confidence > confirmed;
  }

  #drain(): void {
    while (this.#active.size < this.#limit) {
      // Serialise the same identity even on remote gateways: a late, blurry
      // reading must never overwrite the newer, clearer one.
      const index = this.#pending.findIndex((job) => !this.#active.has(job.id));
      if (index === -1) return;
      const [job] = this.#pending.splice(index, 1);
      if (!this.#needed(job)) continue;
      this.#active.add(job.id);
      const signal = this.llm.signal
        ? AbortSignal.any([this.#battle.signal, this.llm.signal])
        : this.#battle.signal;
      this.#run(job, signal).finally(() => {
        this.#active.delete(job.id);
        this.#drain();
      });
    }
  }

  async #run(job: NameJob, signal: AbortSignal): Promise<void> {
    const { id, card, ocrText, confidence } = job;
    let started: number | undefined;
    try {
      const png = bgrToPngDataUrl(card.data, card.width, card.height, 3);
      const reading = await this.recognize(
        png,
        {
          ...this.llm,
          signal,
          initialRequest: this.#initialRequest,
          onRequestStart: () => {
            this.#initialRequest = false;
            started = performance.now();
            this.llm.onRequestStart?.();
          },
        },
        ocrText,
        this.names.knownNames(),
      );
      if (signal.aborted) return;
      const applied = this.names.applyLlm(id, reading.name, reading.meaning);
      if (!applied) return;
      this.status = "ok";
      this.#confirmed.delete(id);
      if (
        reading.verb === "kill" && reading.name === ocrText &&
        applied.id === id && confidence !== undefined
      ) {
        this.#confirmed.set(id, confidence);
      }
      if (reading.verb && reading.verb !== "kill") {
        this.log(`llm: ${reading.verb} disagrees with kill-feed marker`);
      }
      this.onName?.({
        battle_id: job.battleId,
        id: applied.id,
        victim: applied.name,
        meaning: applied.meaning,
        merged: applied.merged,
      });
    } catch (error) {
      if (signal.aborted) return;
      const reason = translationFailure(error);
      if (this.status !== reason) {
        this.status = reason;
        this.log(`llm name failed: ${reason}`);
      }
    } finally {
      if (!signal.aborted) {
        // Include waiting for another analyzer's local model slot in queue_ms.
        const finished = performance.now();
        const wait = Math.round((started ?? finished) - job.queuedAt);
        const elapsed = Math.round(finished - (started ?? finished));
        this.log(
          `llm timing: queue_ms=${wait} request_ms=${elapsed} pending=${this.#pending.length} in_flight=${this.#active.size}`,
        );
      }
    }
  }
}

export class LivePipeline {
  #opts: PipelineOptions;
  #context: ContextClassifier;
  #ocr: SplatoonOCR;
  #fusion: OnlineFusion;
  #objective: ObjectiveScoreReader | null = null;
  /** Lobby/VS/result OCR latch for the current Anarchy rotation mode. */
  #modeHint = new ModeHintTracker();
  #lastModeOcrT = -Infinity;
  #lastModeHint: ModeHint | null = null;
  #team: TeamLedger | null = null;
  #teamState: TeamState | null = null;
  #special: SpecialHudTracker | null = null;
  #wipeouts = new WipeoutLatch();
  /** Personal deaths with the banner killer, newest last. */
  #deathLog: DeathLogEntry[] = [];
  /** The player's own special was ready on the last frame before this death. */
  #deathHadSpecial = false;
  #cache: OcrCache = {
    timer: { t: -Infinity, seconds: null, confidence: 0 },
    death: {
      t: -Infinity,
      visible: false,
      kind: null,
      value: null,
      confidence: 0,
    },
    respawn: { t: -Infinity, seconds: null, confidence: 0 },
    feed: null,
  };
  /** Physical capsules detected on the current frame; lifecycle truth. */
  #feedCards: FeedCard[] = [];
  /** True when this frame actually inspected the feed crop. */
  #feedObserved = false;
  #frames = 0;
  #feedSig = -1;
  #lastFeedOcrT = -Infinity;
  /** Bright-text signature of the last checked death banner. */
  #deathSig = -1;
  #names = new NameBook();
  #translations?: NameTranslationQueue;
  #kills = 0;
  #deaths = 0;
  #assists = 0;
  /** Synchronous assist YOLO detector (offline file mode or worker fallback). */
  #assist: AssistYoloDetector | null = null;
  /** Off-thread assist YOLO worker coordinator (live capture mode). */
  #assistAsync: AsyncAssistRunner | null = null;
  /** One-shot warning when the async worker reports an unexpected error. */
  #warnedWorkerError = false;
  /**
   * The single playfield clock.  Paused while the playfield is hidden, it is the
   * only producer of `PlayfieldTimeSec`, so the episode tracker and the enemy
   * death gate can never disagree about time (D2).
   */
  #playfield = new PlayfieldClock();
  /** Assist decision state machine: episodes, deaths, ±1.5 s pairing. */
  #assistEvents = new AssistEventMachine();
  /** L1 -> L2 scheduler: YOLO only runs inside enemy-death / kill windows. */
  #stageGate = new TwoStageGate();
  /** One-shot warning when an export starts emitting non-finite values. */
  #warnedNonFinite = false;
  /** Latched after a non-finite output so a broken export is not re-run. */
  #assistNonFinite = false;
  /** Icon-only ledger used for the gate when the full team ledger is off. */
  #enemyReader: TeamLedger | null = null;
  #lastIconT = -Infinity;
  #enemySlots: boolean[] | null = null;
  #warnedNoGate = false;
  /** First frame the gate had no enemy data, for the delayed warning. */
  #noGateSince = -1;
  #markerCadence = new MarkerCadence();
  /** Last L2 detection list + whether inference ran, for the recorder. */
  #lastDetections: YoloDetection[] = [];
  #lastAssistEvaluated = false;
  /** Optional `--record-observations` sink (see `PipelineOptions`). */
  #recorder: ObservationRecorder | null = null;
  #battleId = 0;
  #battleStart = 0;
  #sessionStart = -1;
  #lastCtx:
    | { t: number; signals: Signals; cls: string; confidence: number }
    | null = null;
  #lastState: PipelineState | null = null;
  #lastScene = "";
  #menuScore = 0;
  #suppressed = false;
  #timerBox?: Box;
  #timerSource?: "nominal" | "inset";
  #lastT = 0;
  /** Wall clock of the first frame and the t it carried. */
  #startWall = 0;
  #startT = 0;
  /** Live mailbox: capture time of the last frame, clock origin, and drops. */
  #liveClockOriginMs: number | null = null;
  #lastCapturedAtMs: number | undefined;
  #droppedBase = 0;
  #droppedInRun = 0;
  /** Live buffer: raw frames still queued behind the last decoded frame. */
  #queueDepth: number | undefined;
  /**
   * Wall time a frame spends in `process()`, smoothed over recent frames, so a
   * single ONNX stall does not warn but a CPU that is consistently over budget
   * does (see `health.ts`).
   */
  #processMs = new Ewma(0.25);
  /** Frames actually processed per wall second (trailing window). */
  #frameRate = new FrameRateMeter(3000);
  /** ffmpeg/dshow drops, counted from its stderr for the whole run. */
  #captureDrops = new CaptureDropCounter();
  /** Per-frame capture read/wait latency and blocked-read health. */
  #captureReads = new CaptureReadMonitor();
  #captureWarningActive = false;
  /** `performance.now()` when the last frame finished processing. */
  #lastFrameDoneAt = 0;
  #log: (line: string) => void;
  /** Applied HUD offset; auto-calibration or the explicit option. */
  #layoutOffset: LayoutOffset | undefined;
  #autoLayout: boolean;
  #layoutAggregator = new HudOffsetAggregator(15);
  #layoutDone = true;
  /** Game-clock anchor so chart x-axis tracks real battle time (0:00..5:00+). */
  #clock = new BattleClockEstimator();
  #personalSlots = new PersonalSlotTracker();

  private constructor(
    opts: PipelineOptions,
    context: ContextClassifier,
    ocr: SplatoonOCR,
    fusion: OnlineFusion,
  ) {
    this.#opts = opts;
    this.#context = context;
    this.#ocr = ocr;
    this.#fusion = fusion;
    this.#log = opts.log ?? (() => undefined);
    if (opts.llm) {
      this.#translations = new NameTranslationQueue(
        opts.llm,
        this.#names,
        opts.onName,
        this.#log,
      );
    }
    this.#layoutOffset = opts.layoutOffset;
    // An explicit offset wins; otherwise auto-calibration runs only when it
    // was requested.  `layoutModel` is kept as a deprecated alias so old
    // callers enable the path without loading the removed detector.
    this.#autoLayout = opts.autoLayout === true ||
      opts.layoutModel !== undefined;
    this.#layoutDone = !this.#autoLayout || opts.layoutOffset !== undefined;
  }

  static async create(opts: PipelineOptions): Promise<LivePipeline> {
    const log = opts.log ?? (() => undefined);
    const assistEnabled = opts.assist !== false;
    const assistAsync = resolveAssistAsync(opts);
    const assistModelPath = opts.assistModel ??
      defaultAssistModelPath(opts.models);
    const loadAssist = async (): Promise<
      { sync: AssistYoloDetector | null; async: AsyncAssistRunner | null }
    > => {
      if (!assistEnabled) {
        log("[assist] disabled (--no-assist)");
        return { sync: null, async: null };
      }
      if (assistAsync) {
        try {
          const runner = await AsyncAssistRunner.create({
            modelPath: assistModelPath,
            log,
          });
          if (runner) {
            log(
              `[assist] loaded ${runner.modelId} (${runner.input.width}x${runner.input.height} ` +
                `${runner.input.layout} ${runner.input.colorSpace}, ` +
                `classes=${runner.classes}, conf=${runner.confidence}, ` +
                `threads=${runner.threads}, mode=worker)`,
            );
          }
          return { sync: null, async: runner };
        } catch (error) {
          // Manifest admission failures must remain hard errors.
          if (error instanceof ModelManifestError) throw error;
          log(
            `[assist] worker startup failed (${
              error instanceof Error ? error.message : String(error)
            }); falling back to in-process mode`,
          );
        }
      }
      const detector = await AssistYoloDetector.create({
        modelPath: assistModelPath,
        log,
      });
      if (detector) {
        log(
          `[assist] loaded ${detector.modelId} (${detector.input.width}x${detector.input.height} ` +
            `${detector.input.layout} ${detector.input.colorSpace}, ` +
            `classes=${detector.classes}, conf=${detector.confidence}, ` +
            `threads=${detector.threads}, mode=sync)`,
        );
      }
      return { sync: detector, async: null };
    };
    const [context, ocr, team, assist, enemyReader] = await Promise.all(
      [
        ContextClassifier.create(opts.contextModel, opts.contextCalibration),
        SplatoonOCR.create(opts.recognitionModels, { uiLang: opts.uiLang }),
        opts.teamModels
          ? TeamLedger.create(opts.teamModels)
          : Promise.resolve(null),
        loadAssist(),
        // Full ledger off: still read the four enemy icons from the top HUD
        // so the assist gate has ground truth.  Icon-only is ~400 kB and one
        // 560x60 inference at 5 Hz.
        opts.teamModels
          ? Promise.resolve(null)
          : TeamLedger.create(opts.models, { map: false }),
      ],
    );
    const pipeline = new LivePipeline(
      opts,
      context,
      ocr,
      // Live server runs are unbounded; keep the frame tail and event history
      // small.  File replay keeps the full arrays for offline comparison.
      new OnlineFusion({
        maxFrames: 64,
        maxHistory: opts.file ? Infinity : 200,
      }),
    );
    pipeline.#team = team;
    // The special tracker needs no model: it reads the native top tiles.
    if (opts.specialHud !== false) {
      pipeline.#special = new SpecialHudTracker();
    }
    pipeline.#objective = new ObjectiveScoreReader(
      (crop) => ocr.recognizeLine(crop, { pad: 2 }),
    );
    pipeline.#assist = assist.sync;
    pipeline.#assistAsync = assist.async;
    pipeline.#enemyReader = enemyReader;
    if (opts.recordObservations) {
      try {
        const header = await buildObservationHeader({
          liveNextDir: import.meta.dirname ?? ".",
          modelSha256: assist.sync?.modelSha256 ??
            assist.async?.modelSha256 ?? null,
        }).catch((error) => {
          log(
            `observation header unavailable: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          return undefined;
        });
        pipeline.#recorder = await createObservationRecorder(
          opts.recordObservations,
          { log, header },
        );
        log(
          `recording FrameObservation stream -> ${opts.recordObservations}` +
            (header
              ? ` (model=${
                header.modelSha256?.slice(0, 12) ?? "none"
              }, sensor=${header.sensorFingerprint.slice(0, 12)})`
              : " (unpinned)"),
        );
      } catch (error) {
        log(
          `observation recording disabled: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return pipeline;
  }

  get fusion(): OnlineFusion {
    return this.#fusion;
  }

  /** Resolved UI language used for the kill-feed / death grammar. */
  get uiLang(): UiLang {
    return this.#ocr.uiLang;
  }

  /**
   * Milliseconds since the last frame finished. `/healthz` reads this so a
   * frozen pipeline is visible between frames, which no state snapshot can
   * show. `-1` until the first frame arrives.
   */
  get lastFrameAgeMs(): number {
    if (!this.#lastFrameDoneAt) return -1;
    return Math.max(0, Math.round(performance.now() - this.#lastFrameDoneAt));
  }

  /** Upstream drops inside the trailing 5 s window, evaluated right now. */
  get captureDropsRecent(): number {
    return this.#captureDrops.recent();
  }

  /** Capture read/wait health, evaluated right now (includes in-flight wait). */
  get captureReadHealth(): CaptureReadReport {
    return this.#captureReads.snapshot();
  }

  get state(): PipelineState {
    return this.#snapshot();
  }

  /** Feed one camera frame; returns events that became final on this frame. */
  async process(frame: CameraFrame): Promise<PipelineEvent[]> {
    this.#opts.onInputFrame?.(frame);
    this.#frames++;
    this.#lastT = frame.t;
    if (frame.capturedAtMs !== undefined) {
      this.#lastCapturedAtMs = frame.capturedAtMs;
    }
    if (frame.dropped !== undefined) this.#droppedInRun = frame.dropped;
    if (frame.queueDepth !== undefined) this.#queueDepth = frame.queueDepth;
    if (this.#cache.feed && frame.t - this.#cache.feed.t > 0.6) {
      this.#cache.feed = null;
    }
    if (this.#opts.trace) {
      this.#log(`frame ${this.#frames} t=${frame.t.toFixed(1)}`);
    }
    const prediction = await this.#context.predict(
      frame.context,
      512,
      288,
      frame.t,
    );
    if (this.#opts.trace) this.#log(`  context ${prediction.class}`);
    const signals = prediction.signals;
    this.#lastCtx = {
      t: frame.t,
      signals,
      cls: prediction.class,
      confidence: prediction.confidence,
    };
    const inBattle = this.#fusion.sessionOpen;
    const active = inBattle || signals.hud === true ||
      signals.map_open === true;
    // Kick the icon/map ledger off now and let it overlap the OCR readers
    // below.  It is independent single-threaded ONNX work; awaiting it here
    // would serialize the whole frame.
    const teamPromise = this.#team && active &&
        (signals.hud === true || signals.map_open === true)
      ? this.#team.observe(frame, signals)
      : null;
    // Without the full ledger the assist gate still needs the four enemy
    // icons; the icon-only reader is cheap enough for 5 Hz.
    const enemyPromise = !this.#team && this.#enemyReader && active &&
        signals.hud === true && frame.t - this.#lastIconT >= 0.19
      ? this.#enemyReader.observe(frame, signals)
      : null;
    if (enemyPromise) this.#lastIconT = frame.t;

    const timer = this.#cache.timer;
    const liveTimer = timer.seconds !== null && timer.seconds > 0 &&
      timer.confidence >= MIN_TIMER_CONFIDENCE &&
      frame.t - timer.t <= 2.5;
    const menuish = prediction.class === "menu" ||
      prediction.class === "result_screen";
    // A readable counting battle timer contradicts a menu/result frame; do
    // not let transient menu hits accumulate during live play.
    if (liveTimer) this.#menuScore = 0;
    else {
      // Flicker-tolerant evidence: a menu/result frame adds one, any other
      // frame decays one.  Five net frames close the battle; one blip cannot.
      this.#menuScore = menuish
        ? Math.min(8, this.#menuScore + 1)
        : Math.max(0, this.#menuScore - 1);
    }
    const forcedEvents: StepEvent[] = [];
    if (this.#menuScore >= 5 && !liveTimer) {
      if (this.#fusion.sessionOpen) {
        forcedEvents.push(...this.#fusion.forceSessionEnd(frame.t));
        this.#feedSig = -1;
      }
      this.#suppressed = true;
      this.#menuScore = 0;
    }
    if (this.#opts.trace) {
      this.#log(
        `trace t=${frame.t.toFixed(1)} ctx=${prediction.class} ` +
          `conf=${prediction.confidence.toFixed(3)} ` +
          `hud=${signals.hud} map=${signals.map_open} ` +
          `menu=${signals.menu} finish=${signals.finish_banner} ` +
          `result=${signals.result_screen}`,
      );
    }

    if (
      this.#frames % TIMER_STRIDE === 0 ||
      this.#cache.timer.t < 0 ||
      // Read immediately on HUD onset (or while the timer is still missing),
      // then let the stride hold the steady 2 Hz cadence.
      (signals.hud === true && this.#cache.timer.seconds === null &&
        frame.t - this.#cache.timer.t >= 0.2)
    ) {
      const window = timerWindow(
        frame,
        prediction,
        this.#autoLayout,
        this.#opts.layoutOffset,
      );
      this.#timerBox = window.box;
      this.#timerSource = window.source;
      const reading = await this.#ocr.timerCrop(window.crop);
      this.#cache.timer = {
        t: frame.t,
        seconds: reading.rejected ? null : reading.seconds,
        confidence: reading.confidence,
      };
      this.#updateClock(frame.t, this.#cache.timer);
      if (this.#opts.trace) this.#log(`  timer ${this.#cache.timer.seconds}`);
    }

    // Zero-cost layout calibration using the context model's offset head,
    // gated to live in-battle HUD frames so lobby/transition frames cannot
    // lock a stale offset across subsequent battles.
    const liveTimerNow = this.#cache.timer.seconds !== null &&
      this.#cache.timer.seconds > 0 &&
      this.#cache.timer.confidence >= MIN_TIMER_CONFIDENCE &&
      frame.t - this.#cache.timer.t <= 2.5;
    this.#maybeCalibrate(signals, prediction, liveTimerNow);

    // The lobby / VS / result screens name the current Anarchy rotation rule.
    // Latch it before the first HUD frame so Rainmaker/Clam/Zones do not have
    // to be inferred from the tiny in-battle icon.
    await this.#readModeHint(frame, prediction);

    // Ranked objective counters.  A readable battle timer proves the HUD is
    // up even when the context classifier abstains; the X-map, Finish banner,
    // result and menu all hide the plates, so hold the last confirmed score
    // there instead of letting background ink produce numbers.
    const objectiveReadable = active && this.#fusion.sessionOpen &&
      liveTimerNow && signals.hud !== false &&
      signals.map_open !== true && signals.finish_banner !== true &&
      signals.result_screen !== true && signals.menu !== true;
    if (
      this.#objective && this.#frames % OBJECTIVE_STRIDE === 0
    ) {
      // The camera already shifted the objective crop by the explicit start
      // offset; only an auto-calibrated refinement still needs to move the
      // sub-ROIs inside that crop.
      const dx = (this.#layoutOffset?.dx ?? 0) -
        (this.#opts.layoutOffset?.dx ?? 0);
      const dy = (this.#layoutOffset?.dy ?? 0) -
        (this.#opts.layoutOffset?.dy ?? 0);
      const objective = await this.#objective.observe(
        frame.objective,
        frame.t,
        this.#battleId,
        objectiveReadable,
        dx === 0 && dy === 0 ? undefined : { dx, dy },
      );
      if (this.#opts.trace && this.#frames % 10 === 0) {
        this.#log(
          `  objective ${
            objective
              ? `${objective.myRemaining}:${objective.enemyRemaining}` +
                (objective.myLead >= 0
                  ? ` +${objective.myLead}`
                  : ` ${objective.myLead}`)
              : "-"
          }${objectiveReadable ? "" : " (hold)"}`,
        );
      }
    }

    const deadNow = this.#deadPosterior() >= 0.5;
    // The feed is also visible on the death cam and the X-map.  Only the
    // result/menu screens replace it.
    const feedVisible = signals.result_screen !== true && signals.menu !== true;
    // Death screens on real recordings often classify as `map_open` with no
    // readable timer (the HUD is hidden behind the death card).  Requiring a
    // `hud` signal skipped `deathCrop` there and missed 2 of 6 deaths, so the
    // map without a live timer is a death-banner candidate too.
    if (
      active &&
      (signals.hud === true || (signals.map_open === true && !liveTimerNow))
    ) {
      // Layout trigger first: the banner is a large centre text block.  That
      // tells us a death may have started on this frame without paying for the
      // recogniser on every ordinary frame.
      if (!hasDeathText(frame.death)) {
        this.#cache.death = {
          t: frame.t,
          visible: false,
          kind: null,
          value: null,
          confidence: 0,
        };
        this.#deathSig = -1;
      } else {
        const signature = deathSignature(frame.death);
        const changed = signature !== this.#deathSig;
        const fresh = frame.t - this.#cache.death.t < 0.5;
        if (!changed && fresh) {
          // Same banner inside the hold window: no new inference.  Keep the
          // timestamp alive while it is visible so the temporal FSM sees continuity.
          if (this.#cache.death.visible) this.#cache.death.t = frame.t;
        } else if (
          changed && !this.#cache.death.visible &&
          frame.t - this.#cache.death.t >= 0.2
        ) {
          // First onset: read immediately instead of waiting for the stride.
          await this.#readDeath(frame.death, frame.t, signature);
        } else if (this.#frames % DEATH_STRIDE === 0) {
          // Changed or stale while the same banner is up: refresh at 2 Hz.
          // The respawn prompt and other centre panels also satisfy the
          // layout trigger, so a cached "death visible" must not live forever.
          await this.#readDeath(frame.death, frame.t, signature);
        }
      }
    }

    // Cross-signal death fusion: the temporal FSM can lag a real death by a
    // frame or two, so also wake the real respawn reader while the team ledger
    // says the player is down.  `#teamState` is the prior frame's result (teamPromise is
    // still overlapped below); at 10 Hz that is at most ~0.1 s old, and this
    // only schedules a genuine respawn OCR read - it never fabricates a death
    // banner for the FSM.
    const teamDown = this.#personalSlots.player !== null
      ? this.#teamState?.slots[this.#personalSlots.player] === "D"
      : (this.#teamState?.slots.slice(0, 4).includes("D") ?? false);
    if (
      active && feedVisible &&
      (deadNow || this.#cache.death.visible || teamDown ||
        signals.map_open === true)
    ) {
      if (this.#frames % DEATH_STRIDE === 0) {
        const reading = await this.#ocr.respawnCrop(frame.respawn);
        this.#cache.respawn = {
          t: frame.t,
          seconds: reading.rejected ? null : reading.seconds,
          confidence: reading.confidence,
        };
        if (this.#opts.trace) {
          this.#log(`  respawn ${this.#cache.respawn.seconds}`);
        }
      }
    }

    // A new row is fully visible only until the next row pushes it up, so it
    // must be read as soon as the text column changes instead of waiting for
    // the next stride tick.  The row tracker needs two readings before it
    // counts a row, so a one-frame slide-in artifact cannot mint a kill; the
    // 0.1 s floor caps an animated feed.
    // Physical capsules are the event identity; detect them on every frame so
    // an OCR miss or a name change cannot break a track.
    this.#feedCards = [];
    // HUD-loss frames are not evidence that a feed capsule disappeared; the
    // death cam / special / transition can hide the HUD while the toast stays.
    this.#feedObserved = active && feedVisible && signals.hud !== false;
    if (active && feedVisible) {
      const signature = feedSignature(frame.feed);
      const changed = signature !== this.#feedSig;
      // A new row is fully visible only until the next row pushes it up, so it
      // must be read as soon as the text column changes; unchanged frames only
      // need a 0.4 s refresh.  The 0.1 s floor caps an animated feed.
      const due = frame.t - this.#lastFeedOcrT >= 0.4;
      // The visual card detector is the gate: a capsule with the squid icon
      // and a bright text line is the only thing that can be a kill row.  It
      // also rejects the X-map's 开始地点 label and bright gameplay ink, and
      // it hands the recogniser a dynamic text ROI (no fixed 855/800 column).
      const cards = detectFeedCards(frame.feed);
      this.#feedCards = cards;
      if (!hasFeedCandidate(frame.feed, cards)) {
        // Neither a card nor a bright text band: skip PP-OCRv5 entirely.
        this.#cache.feed = null;
        this.#feedSig = signature;
        this.#lastFeedOcrT = frame.t;
      } else if ((changed || due) && frame.t - this.#lastFeedOcrT >= 0.1) {
        this.#feedSig = signature;
        this.#lastFeedOcrT = frame.t;
        // `cards` empty means the legacy band path: shell-less personal
        // death rows (ja `やられた!`) still reach the parser.
        const rows = await this.#ocr.killfeedCrop(
          frame.feed,
          this.#opts.roster ?? null,
          false,
          cards,
        );
        // Assists are deliberately not a live signal; death rows must never
        // count as kills.  A kill is counted from the card even when the OCR
        // dropped the victim name: the icon + verb are the evidence, and the
        // tracker aggregates names across the card's lifetime.  A missing name
        // must never discard the kill.
        //
        // Personal deaths are read from the centre `DEATH` box and bottom-right
        // `RESPAWN` countdown across all languages; the bottom `KILLFEED` crop
        // carries only kill/assist toasts (and stray 3D teammate "Ouch!"
        // callouts such as `× やられた!`, which must never open a death episode).
        const lang = this.#ocr.uiLang;
        const marked = rows.filter((item) =>
          isCountedFeedRow(item.marker, item.text, lang)
        );
        this.#cache.feed = marked.length
          ? {
            t: frame.t,
            rows: marked.map((item) => ({
              marker: item.marker!,
              victim: item.victim,
              key: item.rawVictim,
              confidence: item.confidence,
              y: Math.round(item.card?.yc ?? (item.box.y1 + item.box.y2) / 2),
              card: frame.feed.sub(
                0,
                Math.max(0, item.box.y1 - 8),
                frame.feed.width,
                Math.min(item.box.y2 + 8, frame.feed.height),
              ),
            })),
          }
          : null;
        if (this.#opts.trace) {
          this.#log(
            `  feed ${
              marked.map((item) => `${item.marker}:${item.victim ?? "-"}`)
                .join(" | ") || "-"
            }`,
          );
        }
      } else if (this.#cache.feed) {
        // Unchanged row inside the refresh window: keep the tracker timeline
        // continuous without paying for another PP-OCRv5 sweep.
        this.#cache.feed.t = frame.t;
      }
    } else if (!active) {
      this.#cache.feed = null;
      this.#feedSig = -1;
      this.#lastFeedOcrT = -Infinity;
    }

    if (
      this.#opts.trace &&
      (this.#frames % TIMER_STRIDE === 0 || this.#frames % FEED_STRIDE === 0)
    ) {
      this.#log(
        `ocr t=${frame.t.toFixed(1)} timer=${this.#cache.timer.seconds} ` +
          `death=${this.#cache.death.visible}:${this.#cache.death.kind} ` +
          `respawn=${this.#cache.respawn.seconds} ` +
          `feed=${
            this.#cache.feed?.rows.map((row) => row.victim).join("|") ?? "-"
          }`,
      );
    }
    let probeAssist = false;
    const icons = teamPromise ?? enemyPromise;
    if (icons) {
      const state = await icons;
      if (teamPromise) this.#teamState = state;
      if (
        this.#fusion.sessionOpen && !signals.finish_banner &&
        !signals.result_screen
      ) {
        this.#personalSlots.observe(state);
        probeAssist = state.probeAssist === true;
      }
      this.#enemySlots = enemySlotsOf(state.slots);
    }
    // Ground truth for the assist gate: an enemy icon flipping alive -> dead is
    // consumed by the state machine (see `#stepAssists`), which owns the gate
    // and the playfield clock.  Only the top-strip read belongs here.
    const observation = this.#observation(frame.t, signals, active);
    this.#opts.onObservation?.(observation);
    const result = this.#fusion.step(observation);
    const prevScene = this.#lastScene;
    this.#lastScene = result.frame.state;
    if (this.#opts.trace) {
      this.#log(
        `  fusion state=${result.frame.state} session=${this.#fusion.sessionOpen} ` +
          `active=${this.#activeNow()}`,
      );
    }
    const events = this.#mapEvents(
      [...forcedEvents, ...result.events],
      frame.t,
    );
    // Fixed-HUD tactical events: the special state machine reads the native
    // top tiles, and a wipeout is derived from the 4v4 alive counts.  Both run
    // after the roster update above so this frame uses the same alive state the
    // overlay is about to show.
    const tactical: PipelineEvent[] = [];
    if (this.#special) {
      // The X-map replaces the whole top strip, so it is not evidence.  Feed
      // the tracker the same HUD/active gate as the icon ledger.
      const paused = !active || signals.map_open === true ||
        signals.hud !== true;
      const reads: SpecialTileRead[] | null = frame.topHi.byteLength
        ? readSpecialTiles(frame.topHi)
        : null;
      const preReady = this.#special.state();
      const personalSlot = this.#personalSlots.player;
      this.#deathHadSpecial = personalSlot !== null
        ? preReady.self[personalSlot] === true
        : preReady.self.some(Boolean);
      for (
        const event of this.#special.observe(frame.t, reads, {
          alive: this.#teamState?.slots,
          paused,
          personalSlot,
        })
      ) {
        tactical.push(this.#mapTactical(event));
      }
    }
    const session = this.#fusion.sessions[this.#fusion.sessions.length - 1];
    for (
      const event of this.#wipeouts.update(
        frame.t,
        {
          self: this.#teamState?.aliveSelf ?? 4,
          enemy: this.#teamState?.aliveEnemy ?? 4,
        },
        this.#fusion.sessionOpen && active,
      )
    ) {
      tactical.push({
        type: "wipeout",
        t: event.t,
        battle_id: this.#battleId,
        side: event.side,
        battle_t: this.#battleTime(frame.t, session, active),
      });
    }
    events.push(...tactical);
    const markerEvents = await this.#stepAssists(
      frame,
      signals,
      active,
      probeAssist,
    );
    if (markerEvents.length) events.push(...markerEvents);
    // Record the exact sensor view this frame's recognition used.  The write is
    // awaited only when recording is enabled, and it happens after every
    // state-machine decision, so it can never change them.
    if (this.#recorder) {
      await this.#recorder.write(
        this.#frameObservation(frame.t, signals, active, probeAssist),
      );
    }
    // Recover a buzzer-beater personal death cut off by the Finish banner
    // before the game's death card / respawn timer had time to appear (~2.8 s).
    // Only fires when the player's actual ally slot (0..3) was uniquely
    // identified from earlier temporal-FSM-confirmed personal deaths in this
    // battle.
    const enteringFinish = prevScene !== "finish" &&
      this.#lastScene === "finish";
    const endIdx = events.findIndex((e) => e.type === "session_end");
    const recovered = enteringFinish || endIdx >= 0
      ? this.#personalSlots.finish(frame.t)
      : null;
    if (recovered !== null) {
      this.#deaths++;
      const killer = this.#deathKiller(recovered);
      const withSpecial = this.#deathHadSpecial || undefined;
      this.#deathHadSpecial = false;
      this.#deathLog.push({
        t: recovered,
        ...(killer ? { killer } : {}),
        ...(withSpecial ? { with_special: true } : {}),
      });
      if (this.#deathLog.length > 12) {
        this.#deathLog.splice(0, this.#deathLog.length - 12);
      }
      const deathEvent: PipelineEvent = {
        type: "death",
        t: recovered,
        session_id: this.#fusion.sessions.length
          ? this.#fusion.sessions[this.#fusion.sessions.length - 1].id
          : 0,
        battle_id: this.#battleId,
        episode_id: -1,
        deaths: this.#deaths,
        confidence: 0.9,
        killer,
        ...(withSpecial ? { with_special: true } : {}),
      };
      if (endIdx >= 0) {
        events.splice(endIdx, 0, deathEvent);
        const endEv = events[endIdx + 1];
        if (endEv && endEv.type === "session_end") endEv.deaths = this.#deaths;
      } else {
        events.push(deathEvent);
      }
    }
    this.#lastState = this.#snapshot(result.frame.state);
    return events;
  }

  finish(): PipelineEvent[] {
    return this.#mapEvents(this.#fusion.finalize(), this.#lastT);
  }

  /** Release background worker resources when the pipeline is no longer used. */
  dispose(): void {
    this.#translations?.reset();
    this.#assistAsync?.dispose();
    this.#assistAsync = null;
  }

  get #hasAssist(): boolean {
    return this.#assist !== null || this.#assistAsync !== null;
  }

  /**
   * OCR the rule name from the lobby/VS/result screen.
   *
   * The context crop is the only whole-screen view available to the live path;
   * at 512x288 the large pre-battle rule banner is still readable with the line
   * recognizer.  Runs at 1 Hz and only outside a battle session, so it costs
   * almost nothing on the frame loop and cannot confuse in-battle kill text.
   */
  async #readModeHint(
    frame: CameraFrame,
    prediction: { class: string },
  ): Promise<void> {
    const phaseMenu = prediction.class === "menu" ||
      prediction.class === "result_screen";
    if (this.#fusion.sessionOpen && !phaseMenu) return;
    if (frame.t - this.#lastModeOcrT < 1.0) return;
    this.#lastModeOcrT = frame.t;
    const ctx = frame.rule;
    const lines = findTextLines(ctx, { minHeight: 10, maxLines: 6 })
      .filter((line) =>
        line.y2 - line.y1 >= 12 && line.y2 - line.y1 <= 90 &&
        line.x2 - line.x1 >= 20
      )
      .sort((a, b) => a.y1 - b.y1)
      .slice(0, 4);
    if (!lines.length) return;
    const texts: string[] = [];
    for (const line of lines) {
      const reading = await this.#ocr.recognizeLine(
        ctx.sub(line.x1, line.y1, line.x2, line.y2),
        { pad: 1 },
      );
      if (reading.confidence >= 0.4 && reading.text.trim()) {
        texts.push(reading.text.trim());
      }
    }
    if (!texts.length) return;
    const hint = this.#modeHint.observe(frame.t, texts.join(" "));
    if (hint && hint !== this.#lastModeHint) {
      this.#lastModeHint = hint;
      this.#objective?.setModeHint(hint);
      this.#log(`[mode] rule hint ${hint} from "${texts.join(" ")}"`);
    }
  }

  /** One death-banner OCR read, remembering the signature it was read at. */
  async #readDeath(crop: Crop, t: number, signature: number): Promise<void> {
    this.#deathSig = signature;
    const reading = await this.#ocr.deathCrop(crop);
    this.#cache.death = {
      t,
      visible: reading.kind === "cause" || reading.kind === "player",
      kind: reading.kind,
      // `cause` is the Chinese `因 <weapon> 而阵亡` banner: its value is the
      // weapon, which is the closest thing to a killer the banner carries.
      value: reading.kind === "player" || reading.kind === "cause"
        ? reading.value
        : null,
      confidence: reading.confidence,
    };
    if (this.#opts.trace) this.#log(`  death ${this.#cache.death.kind}`);
  }

  #deadPosterior(): number {
    const frames = this.#fusion.frames;
    return frames.length ? frames[frames.length - 1].dead_posterior : 0;
  }

  /**
   * Zero-cost layout calibration from the context model's offset head.
   *
   * Every confident `hud` frame carries a predicted `(dx, dy)` in nominal
   * 1920x1080 pixels.  After 15 such frames the per-axis median is applied to
   * the top-HUD icon windows; no extra model and no extra inference.
   */
  #maybeCalibrate(
    signals: Signals,
    prediction: { confidence: number; offset?: LayoutOffset },
    liveTimer: boolean,
  ): void {
    if (this.#layoutDone || !this.#autoLayout) return;
    if (!this.#fusion.sessionOpen || !liveTimer) return;
    if (signals.hud !== true || prediction.confidence < 0.85) return;
    if (!prediction.offset) return;

    this.#layoutAggregator.add(prediction.offset);
    if (!this.#layoutAggregator.ready) return;

    const offset = this.#layoutAggregator.estimate();
    if (!offset) return;
    this.#layoutOffset = offset;
    this.#team?.setOffset(offset.dx, offset.dy);
    this.#enemyReader?.setOffset(offset.dx, offset.dy);
    this.#layoutDone = true;
    this.#log(
      `[layout] calibrated hud offset dx=${offset.dx} dy=${offset.dy} ` +
        `(frames=${this.#layoutAggregator.count})`,
    );
  }

  #updateClock(
    t: number,
    timer: { t: number; seconds: number | null; confidence: number },
  ): void {
    this.#clock.update(t, timer, this.#fusion.sessionOpen, this.#sessionStart);
  }

  #battleTime(
    t: number,
    session: { start: number } | undefined,
    active: boolean,
  ): number {
    return this.#clock.battleTime(t, session, active);
  }

  #entryTimerValid(): boolean {
    const timer = this.#cache.timer;
    return timer.seconds !== null && timer.seconds > 0 &&
      timer.seconds <= 300 &&
      timer.confidence >= MIN_TIMER_CONFIDENCE && this.#lastT - timer.t <= 0.6;
  }

  #entryState(): EntryState {
    return entryState(
      this.#lastCtx?.cls,
      this.#entryTimerValid(),
      this.#suppressed,
      this.#fusion.sessionOpen,
    );
  }

  #observation(t: number, signals: Signals, active: boolean): Observation {
    const timer = this.#cache.timer;
    const timerValid = timer.seconds !== null &&
      timer.confidence >= MIN_TIMER_CONFIDENCE &&
      t - timer.t <= 0.6;
    const death = this.#cache.death;
    const deathFresh = t - death.t <= 0.6;
    const respawn = this.#cache.respawn;
    const respawnValid = respawn.seconds !== null && t - respawn.t <= 0.6;
    const feed = this.#cache.feed;
    const feedFresh = feed !== null && t - feed.t <= 0.5;

    const sessionOpen = this.#fusion.sessionOpen;
    let map = signals.map_open;
    let hud = signals.hud;
    let menu = signals.menu;
    let finish = signals.finish_banner;
    let result = signals.result_screen;
    let timerObs = timerValid
      ? { visible: true, seconds: timer.seconds }
      : null;

    const entry = this.#entryState();
    if (entry === "confirming") this.#suppressed = false;
    if (entry === "waiting_timer" || entry === "waiting_hud") {
      // Keep menu/VS/map/finish frames out of the opening evidence. After
      // a confirmed menu or result, require the real HUD and a fresh clock.
      map = false;
      hud = false;
      menu = true;
      finish = false;
      result = false;
      timerObs = null;
    } else if (sessionOpen && signals.hud === null && timerValid) {
      // A readable battle timer proves the normal HUD is up: the X-map,
      // Finish banner, result and menu all hide it.  Fill the classifier's
      // abstention instead of feeding ``live + map=unknown`` to the FSM,
      // which otherwise decodes a false death at the battle-start transition.
      map = false;
      hud = true;
      menu = false;
      finish = false;
      result = false;
    }

    // The X-map, Finish banner, result and menu replace the battle HUD; a
    // timer cached from just before the transition is stale evidence, not a
    // live HUD read.
    if (map === true || finish === true || result === true || menu === true) {
      timerObs = null;
    }

    let deathBanner: boolean | null = null;
    // The death card is also drawn over the X-map (and its frames often
    // classify as `map_open` with `hud === false`), so the map is a valid
    // banner surface: unknown until the banner text is read, not "absent".
    if (active && (hud !== false || map === true)) {
      if (deathFresh && death.visible) deathBanner = true;
      else if (map === true) deathBanner = null;
      else deathBanner = false;
    }

    const feedRows = feedFresh && active && result !== true && menu !== true
      ? feed!.rows.map((row) => ({
        marker: row.marker,
        victim: row.victim,
        key: row.key,
        confidence: row.confidence,
        y: row.y,
      }))
      : [];

    return {
      t,
      map,
      hud,
      menu,
      finish_banner: finish,
      result_screen: result,
      timer: timerObs,
      death_banner: deathBanner,
      respawn: respawnValid && active && (hud !== false || map === true)
        ? { visible: true, seconds: respawn.seconds }
        : null,
      feed: feedRows.length ? feedRows[feedRows.length - 1] : null,
      feedRows,
      feedCards: this.#feedCards.map((card) => ({
        y: card.yc,
        fingerprint: card.fingerprint,
      })),
      feedObserved: this.#feedObserved,
      overlay: null,
    };
  }

  /**
   * The exact sensor view the recognition half consumed this frame.
   *
   * `#observation()` already applies the freshness / suppression gates for the
   * temporal FSM; this wrapper reuses that result and adds the values that only
   * exist later in the frame (YOLO detections, enemy icons, objective, special
   * tiles).  It has no side effects and is only called when recording is on.
   */
  #frameObservation(
    t: number,
    signals: Signals,
    active: boolean,
    probeAssist: boolean,
  ): FrameObservation {
    const temporal = this.#observation(t, signals, active);
    const special = this.#special?.state();
    return {
      v: OBSERVATION_VERSION,
      kind: OBSERVATION_KIND,
      frame: this.#frames,
      t,
      screen: {
        active,
        scene: this.#assistScene(signals, active),
        map_open: signalFlag(temporal.map),
        hud: signalFlag(temporal.hud),
        menu: signalFlag(temporal.menu),
        finish_banner: signalFlag(temporal.finish_banner),
        result_screen: signalFlag(temporal.result_screen),
      },
      timer: temporal.timer
        ? {
          visible: temporal.timer.visible !== false,
          seconds: temporal.timer.seconds ?? null,
        }
        : null,
      death_banner: signalFlag(temporal.death_banner),
      respawn: temporal.respawn
        ? {
          visible: temporal.respawn.visible !== false,
          seconds: temporal.respawn.seconds ?? null,
        }
        : null,
      feed: {
        observed: temporal.feedObserved ?? true,
        cards: (temporal.feedCards ?? []).map((card) => ({
          y: card.y,
          fingerprint: Array.from(card.fingerprint.patch),
        })),
        rows: temporal.feedRows ?? [],
        events: temporal.events ?? [],
      },
      assists: this.#lastDetections.map((detection) => ({
        label: detection.label,
        score: detection.score,
        x: detection.x,
        y: detection.y,
        w: detection.w,
        h: detection.h,
      })),
      assistEvaluated: this.#lastAssistEvaluated,
      ...(probeAssist ? { probeAssist } : {}),
      markers: { width: MARKER_W, height: MARKER_H },
      enemy: {
        slots: this.#enemySlots ? [...this.#enemySlots] : null,
        count: null,
      },
      objective: this.#objective?.state ?? null,
      special: special ? { self: special.self, enemy: special.enemy } : null,
    };
  }

  /**
   * What the screen is showing, from the assist state machine's point of view.
   *
   * A menu or the result screen ends the playfield for good; an open map or the
   * death cam only hides it for a moment, so those frames pause the playfield
   * clock instead of dropping a badge that is still being voted on.
   */
  #assistScene(signals: Signals, active: boolean): AssistScene {
    if (
      !active || signals.menu === true || signals.result_screen === true ||
      this.#lastScene === "finish"
    ) {
      return "ended";
    }
    if (
      signals.map_open === true || this.#lastScene === "map" ||
      this.#lastScene === "dead_map"
    ) {
      return "hidden";
    }
    return "playfield";
  }

  /**
   * Assist markers: full-frame YOLO at 5 Hz, gated by an enemy death.
   *
   * The model proposes round badges; the top-HUD enemy icons decide whether
   * one actually happened.  A marker is emitted only when it can spend an
   * unconsumed `alive -> dead` transition from the enemy team inside its
   * ±1.5 s window, which is what keeps the localised "Nice!" prompt, the
   * objective plate and teammate deaths out of the count.
   *
   * Only the inference is gated by L1/L2 and the 5 Hz rate.  The state machine
   * is ticked on every single frame — including frames with no detection, a
   * closed L2 window or a hidden playfield — because an episode only becomes an
   * event once it goes stale (D1).
   */
  async #stepAssists(
    frame: CameraFrame,
    signals: Signals,
    active: boolean,
    probeAssist: boolean,
  ): Promise<PipelineEvent[]> {
    this.#lastDetections = [];
    this.#lastAssistEvaluated = false;
    const scene = this.#assistScene(signals, active);
    const now = this.#playfield.at(wallSec(frame.t));
    if (scene === "hidden") this.#playfield.pause(wallSec(frame.t));
    else if (scene === "playfield") this.#playfield.resume(wallSec(frame.t));

    // L1 always runs (the HUD state machine); this only decides whether the
    // expensive L2 inference may spend this frame.
    if (probeAssist && scene === "playfield") {
      this.#stageGate.observePossibleDeath(frame.t);
    }
    const l2Open = this.#stageGate.beginFrame(frame.t);
    let detections: YoloDetection[] = [];
    if (this.#assistAsync) {
      if (scene === "ended") {
        this.#assistAsync.discardCompleted();
      } else if (scene === "playfield" && !this.#assistNonFinite) {
        const completed = this.#assistAsync.takeResult(this.#battleId);
        if (completed) {
          if (completed.nonFiniteError) {
            this.#handleAssistNonFinite(completed.nonFiniteError);
          } else if (completed.error) {
            this.#handleAssistWorkerError(completed.error);
          } else if (
            secondsBetween(now, completed.playfieldT) <=
              MAX_ASYNC_ASSIST_LAG_SEC
          ) {
            detections = completed.detections;
            this.#markerCadence.detected(completed.frameT, detections);
            this.#lastDetections = detections;
            this.#lastAssistEvaluated = true;
          }
        }
        if (
          l2Open &&
          !this.#assistNonFinite &&
          !this.#assistAsync.busy &&
          this.#markerCadence.due(frame.t)
        ) {
          const submitted = this.#assistAsync.submit(
            { data: frame.marker, width: MARKER_W, height: MARKER_H },
            {
              generation: this.#battleId,
              frameT: frame.t,
              playfieldT: now,
            },
          );
          if (submitted) {
            this.#markerCadence.submitted(frame.t);
            this.#stageGate.noteEvaluated();
          }
        }
      }
    } else if (
      scene === "playfield" && l2Open && this.#assist &&
      !this.#assistNonFinite &&
      this.#markerCadence.due(frame.t)
    ) {
      this.#markerCadence.submitted(frame.t);
      this.#stageGate.noteEvaluated();
      this.#lastAssistEvaluated = true;
      try {
        detections = await this.#assist.detect({
          data: frame.marker,
          width: MARKER_W,
          height: MARKER_H,
        });
        this.#markerCadence.detected(frame.t, detections);
        this.#lastDetections = detections;
      } catch (error) {
        if (!(error instanceof NonFiniteModelOutputError)) throw error;
        this.#handleAssistNonFinite(error);
        // Fall through with an empty list: the tick below still runs.
      }
    }

    // The one state-machine tick of this frame.  No `return` may sit between
    // `detections` and here: empty frames are exactly when badges go stale.
    const tick = this.#assistEvents.tick({
      now,
      scene,
      detections,
      slots: scene === "playfield" ? this.#enemySlots : null,
      frame: MARKER_FRAME,
    });
    // Deaths opened by this tick feed the L1 -> L2 window (next frames' YOLO).
    this.#stageGate.observeDeaths(frame.t, tick.deaths);
    if (
      this.#hasAssist && !this.#assistNonFinite && tick.gateActive === false
    ) {
      // The icon ledger needs a HUD frame before it reports; only complain
      // once the battle has been running for a few seconds without data.
      if (this.#noGateSince < 0) this.#noGateSince = frame.t;
      if (!this.#warnedNoGate && frame.t - this.#noGateSince > 3) {
        this.#warnedNoGate = true;
        this.#log(
          "assist detection is waiting for top-HUD enemy readings; " +
            "no assists will be counted until they appear",
        );
      }
    } else {
      this.#noGateSince = -1;
    }

    const out: PipelineEvent[] = [];
    for (const hit of tick.assists) this.#emitAssist(hit, out);
    return out;
  }

  /** Latch a non-finite model output so a broken export is never re-run. */
  #handleAssistNonFinite(error: NonFiniteModelOutputError): void {
    // Never translate a broken export into a silent zero-assist frame.
    this.#assistNonFinite = true;
    if (!this.#warnedNonFinite) {
      this.#warnedNonFinite = true;
      this.#log(
        `assist model emitted non-finite values (${error.nonFinite}/` +
          `${error.total}, first index ${error.firstIndex}); ` +
          `assists are disabled until the export is fixed`,
      );
    }
  }

  /** Log a worker runtime failure once without crashing live capture. */
  #handleAssistWorkerError(error: Error): void {
    if (!this.#warnedWorkerError) {
      this.#warnedWorkerError = true;
      this.#log(`[assist] worker inference failed: ${error.message}`);
    }
  }

  /** Put one gated marker on the wire, on the analyzer clock. */
  #emitAssist(hit: AssistHit, out: PipelineEvent[]): void {
    this.#assists++;
    out.push({
      type: "assist",
      // The badge happened at this analyzer instant; a pause *after* it must
      // not shift it (the old `resume()` timestamp shift did — D2).
      t: this.#playfield.toWall(hit.startP),
      session_id: this.#fusion.sessions.length
        ? this.#fusion.sessions[this.#fusion.sessions.length - 1].id
        : 0,
      battle_id: this.#battleId,
      victim: null,
      victim_id: 0,
      victim_meaning: null,
      marker: "assist",
      kills: this.#kills,
      assists: this.#assists,
    });
  }

  #mapEvents(events: StepEvent[], t: number): PipelineEvent[] {
    const out: PipelineEvent[] = [];
    for (const event of events) {
      const mapped = this.#mapEvent(event, t);
      if (mapped) out.push(mapped);
    }
    return out;
  }

  /** Special-HUD event to protocol event (adds the current battle id). */
  #mapTactical(event: SpecialEvent): PipelineEvent {
    if (event.type === "death_with_special") {
      return {
        type: "death_with_special",
        t: event.t,
        battle_id: this.#battleId,
        side: event.side,
        slot: event.slot,
        is_self: event.personal,
      };
    }
    return {
      type: event.type,
      t: event.t,
      battle_id: this.#battleId,
      side: event.side,
      slot: event.slot,
    };
  }

  /**
   * Killer for a personal death: the banner text must be fresh (the card stays
   * up ~4-5 s) and must have parsed as a player death.  Null is a valid answer
   * and the field is simply omitted.
   */
  #deathKiller(t: number): string | null {
    const death = this.#cache.death;
    if (death.kind !== "player" && death.kind !== "cause") return null;
    if (t - death.t > 5.5) return null;
    return cleanKiller(death.value, this.#ocr.uiLang);
  }

  #mapEvent(event: StepEvent, t: number): PipelineEvent | null {
    switch (event.type) {
      case "session_start": {
        this.#battleId++;
        this.#battleStart = event.t;
        this.#sessionStart = event.t;
        this.#kills = 0;
        this.#deaths = 0;
        this.#assists = 0;
        this.#playfield.reset();
        this.#assistEvents.reset();
        this.#assistAsync?.reset(this.#battleId);
        this.#stageGate.reset();
        this.#warnedNonFinite = false;
        this.#enemySlots = null;
        this.#warnedNoGate = false;
        this.#noGateSince = -1;
        this.#markerCadence = new MarkerCadence();
        this.#team?.reset();
        this.#enemyReader?.reset();
        this.#lastIconT = -Infinity;
        this.#teamState = null;
        this.#names.reset();
        this.#translations?.reset();
        this.#clock.reset();
        this.#personalSlots = new PersonalSlotTracker();
        this.#special?.reset();
        this.#wipeouts.reset();
        this.#deathLog = [];
        this.#deathHadSpecial = false;
        if (this.#autoLayout && !this.#opts.layoutOffset) {
          this.#layoutAggregator = new HudOffsetAggregator(15);
          this.#layoutDone = false;
        }
        this.#cache.feed = null;
        this.#feedSig = -1;
        this.#lastFeedOcrT = -Infinity;
        this.#cache.death = {
          t: -Infinity,
          visible: false,
          kind: null,
          value: null,
          confidence: 0,
        };
        this.#deathSig = -1;
        this.#cache.respawn = { t: -Infinity, seconds: null, confidence: 0 };
        this.#objective?.reset();
        return {
          type: "session_start",
          t: event.t,
          session_id: event.session_id ?? 0,
          battle_id: this.#battleId,
        };
      }
      case "session_end":
        this.#objective?.reset();
        return {
          type: "session_end",
          t: event.t,
          session_id: event.session_id ?? 0,
          battle_id: this.#battleId,
          kills: this.#kills,
          deaths: this.#deaths,
        };
      case "death_start": {
        this.#deaths++;
        this.#personalSlots.confirm(event.t);
        const killer = this.#deathKiller(event.t);
        const withSpecial = this.#deathHadSpecial || undefined;
        this.#deathLog.push({
          t: event.t,
          ...(killer ? { killer } : {}),
          ...(withSpecial ? { with_special: true } : {}),
        });
        if (this.#deathLog.length > 12) {
          this.#deathLog.splice(0, this.#deathLog.length - 12);
        }
        this.#deathHadSpecial = false;
        return {
          type: "death",
          t: event.t,
          session_id: event.session_id ?? 0,
          battle_id: this.#battleId,
          episode_id: event.episode_id ?? 0,
          deaths: this.#deaths,
          confidence: event.posterior ?? 0,
          killer,
          ...(withSpecial ? { with_special: true } : {}),
        };
      }
      case "death_end":
        return {
          type: "death_end",
          t: event.t,
          session_id: event.session_id ?? null,
          episode_id: event.episode_id ?? 0,
          duration: event.duration ?? 0,
        };
      case "kill_feed": {
        // Assists are out of scope; only a direct kill increments K.  A null
        // victim is not grounds to drop the kill: the visual card plus the
        // verb are the evidence, and the name is best-effort enrichment.
        if (event.marker !== "kill") return null;
        const victim = event.victim?.trim() || null;
        const identity = victim
          ? this.#names.observe(victim, event.confidence ?? 1, event.t)
          : null;
        const rows = (this.#cache.feed?.rows ?? []).filter((row) =>
          row.marker === "kill"
        );
        // A stale OCR label is not a reason to send another player's row
        // from a multi-kill. Only the single-row fallback is unambiguous.
        const card = rows.find((row) => row.victim === victim) ??
          (rows.length === 1 ? rows[0] : undefined);
        if (card && victim && identity) {
          this.#translations?.enqueue(
            identity.id,
            card.card,
            victim,
            card.victim === victim ? card.confidence : undefined,
            this.#battleId,
          );
        }
        this.#kills++;
        // The gate runs on the playfield clock, so map the OCR row's analyzer
        // timestamp once instead of letting two clocks pair a death.
        this.#assistEvents.consumeKill(
          this.#playfield.toPlayfield(wallSec(event.t)),
        );
        // The feed is fast and the enemy icon lags: open the L2 window now so
        // the marker is not skipped while the HUD catches up.
        this.#stageGate.observeKill(event.t);
        return {
          type: "kill",
          t: event.t,
          session_id: event.session_id ?? null,
          battle_id: this.#battleId,
          victim: identity?.name ?? null,
          victim_id: identity?.id ?? -1,
          victim_meaning: identity?.meaning ?? null,
          marker: "kill",
          kills: this.#kills,
        };
      }
      default:
        return {
          type: "session_end",
          t,
          session_id: 0,
          battle_id: this.#battleId,
          kills: this.#kills,
          deaths: this.#deaths,
        };
    }
  }

  #activeNow(): boolean {
    const timer = this.#cache.timer;
    const timerFresh = timer.seconds !== null &&
      timer.confidence >= MIN_TIMER_CONFIDENCE &&
      this.#lastT - timer.t <= 2.5;
    const phase = this.#lastCtx?.cls;
    // The map hides the timer and its fade frames can classify as unknown.
    // While the FSM still says this is live/dead/map/finish, keep the overlay
    // visible instead of flickering off for the duration of the held map.
    const sceneBattle = this.#lastScene === "live" ||
      this.#lastScene === "dead" ||
      this.#lastScene === "map" ||
      this.#lastScene === "dead_map" ||
      this.#lastScene === "finish";
    const battlePhase = timerFresh ||
      sceneBattle ||
      phase === "map_open" ||
      phase === "finish_banner";
    return this.#fusion.sessionOpen &&
      battlePhase &&
      phase !== "menu" &&
      phase !== "result_screen";
  }

  #snapshot(scene?: string): PipelineState {
    const session = this.#fusion.sessions[this.#fusion.sessions.length - 1];
    const active = this.#activeNow();
    const captureReads = this.#captureReads.snapshot();
    return {
      type: "state",
      live: true,
      t: this.#lastT,
      battle_id: this.#battleId,
      kills: this.#kills,
      deaths: this.#deaths,
      assists: this.#assists,
      kills_total: this.#kills + this.#assists,
      assists_filtered: this.#assistEvents.stats.filtered,
      ...(this.#hasAssist ? { assist_l2: this.#stageGate.stats() } : {}),
      alive_self: this.#teamState?.aliveSelf ?? 4,
      alive_enemy: this.#teamState?.aliveEnemy ?? 4,
      team_kills: this.#teamState?.teamKills ?? 0,
      team_deaths: this.#teamState?.teamDeaths ?? 0,
      battle_t: this.#battleTime(this.#lastT, session, active),
      fps: this.#opts.fps ?? 10,
      effective_fps:
        Math.round(this.#frameRate.current(performance.now()) * 10) /
        10,
      frames: this.#frames,
      ...(this.#opts.file ? {} : {
        capture_dropped_frames: this.#captureDrops.total,
        capture_drops_recent: this.#captureDrops.recent(),
        capture_read_ms: captureReads.last_read_ms,
        capture_max_read_ms: captureReads.max_read_ms,
        capture_blocked_reads: captureReads.blocked_reads,
        capture_blocked_recent: captureReads.blocked_recent,
        capture_blocked_consecutive: captureReads.consecutive_blocked,
        capture_blocked_total_ms: captureReads.blocked_total_ms,
        capture_current_block_ms: captureReads.current_block_ms,
        capture_warning: captureReads.warning,
      }),
      source: this.#opts.file ?? this.#opts.device ?? "camera",
      active,
      scene,
      kills_matched: this.#kills,
      kills_unmatched: 0,
      translation: this.#translations?.status,
      slots: this.#teamState?.slots,
      ledger_deaths: this.#teamState?.personalDeaths,
      context: this.#lastCtx?.cls,
      confidence: this.#lastCtx?.confidence,
      signals: this.#lastCtx?.signals,
      timer: this.#cache.timer.seconds,
      timer_box: this.#timerBox,
      timer_source: this.#timerSource,
      timer_confidence: this.#cache.timer.confidence,
      timer_valid: this.#entryTimerValid(),
      entry_state: this.#entryState(),
      entry_suppressed: this.#suppressed,
      hmm: this.#lastScene,
      lag_ms: this.#lagMs(),
      process_ms: Math.round(this.#processMs.value),
      ...(this.#special
        ? {
          special_ready_self: this.#special.state().self,
          special_ready_enemy: this.#special.state().enemy,
          special_ready_self_count: this.#special.state().selfCount,
          special_ready_enemy_count: this.#special.state().enemyCount,
        }
        : {}),
      ...(this.#deathLog.length ? { death_log: [...this.#deathLog] } : {}),
      ...(this.#layoutOffset ? { layout_offset: this.#layoutOffset } : {}),
      objective: active ? this.#objective?.state ?? null : null,
      ...(!this.#opts.file || this.#droppedBase + this.#droppedInRun > 0
        ? { dropped_frames: this.#droppedBase + this.#droppedInRun }
        : {}),
      ...(this.#queueDepth !== undefined
        ? {
          queue_depth: this.#queueDepth,
          queue_ms: Math.round(
            this.#queueDepth * 1000 / (this.#opts.fps ?? 10),
          ),
        }
        : {}),
    };
  }

  #lagMs(): number {
    // Live: compare the last captured frame against the wall clock now, so
    // mailbox drops and slow inference both show up as real picture age.
    if (this.#lastCapturedAtMs !== undefined) {
      return Math.max(
        0,
        Math.round(performance.now() - this.#lastCapturedAtMs),
      );
    }
    // File replay is not a live picture, so there is no wall-clock lag.
    if (this.#opts.file && this.#opts.realtime === false) return 0;
    if (!this.#startWall) return 0;
    return Math.max(
      0,
      Math.round(
        performance.now() - this.#startWall -
          (this.#lastT - this.#startT) * 1000,
      ),
    );
  }

  async *run(): AsyncGenerator<
    { state: PipelineState; events: PipelineEvent[] }
  > {
    // Re-entrant after a live camera restart: preserve the monotonic live
    // clock origin across reconnects so `frame.t` never jumps back to 0 (which
    // would freeze OCR caches, FeedTracker and RosterLedger time deltas).
    this.#startWall = 0;
    this.#startT = 0;
    this.#frameRate.reset();
    this.#droppedBase += this.#droppedInRun;
    this.#droppedInRun = 0;
    this.#assistAsync?.discardCompleted();
    if (!this.#opts.file && this.#liveClockOriginMs === null) {
      this.#liveClockOriginMs = performance.now();
    }
    for await (
      const frame of readCameraFrames({
        ...this.#opts,
        includeTeam: Boolean(this.#opts.teamModels),
        includeHi: this.#opts.specialHud !== false,
        layoutOffset: this.#opts.layoutOffset,
        clockOriginMs: this.#liveClockOriginMs ?? undefined,
        captureDrops: this.#captureDrops,
        captureReads: this.#captureReads,
      })
    ) {
      if (!this.#startWall) {
        this.#startWall = performance.now();
        this.#startT = frame.t;
      }
      const started = performance.now();
      const events = await this.process(frame);
      const finished = performance.now();
      // The first frames pay for model warm-up; averaging them in would show a
      // lag warning for the first seconds of every session.
      if (this.#frames > 3) this.#processMs.push(finished - started);
      this.#frameRate.tick(finished);
      this.#lastFrameDoneAt = finished;
      const capture = this.#captureReads.snapshot(finished);
      if (capture.warning !== this.#captureWarningActive) {
        this.#captureWarningActive = capture.warning;
        if (capture.warning) {
          const blockedMs = Math.max(
            frame.readMs ?? 0,
            capture.current_block_ms,
          );
          this.#log(
            `[capture] blocked read ${Math.round(blockedMs)}ms ` +
              `(blocked=${capture.blocked_reads} recent=${capture.blocked_recent}); ` +
              "capture link stalled, match counts may be incomplete",
          );
        } else {
          this.#log("[capture] read latency recovered");
        }
      }
      yield { state: this.state, events };
    }
    const events = this.finish();
    if (events.length) yield { state: this.state, events };
    // A recording is only useful once its gzip trailer is written.
    await this.#recorder?.close();
  }
}
