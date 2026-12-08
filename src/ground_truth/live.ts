/**
 * Live alignment: fetch the newest battle Nintendo has published, compare it
 * with what the live pipeline just produced, and queue the differences.
 *
 * A live session has no recording filename, so there is no wall clock to
 * match on. The fallback is deliberately weak and explicit: the latest
 * truth record is paired with the latest local session only when their
 * durations agree within a few seconds. Anything less certain is written as
 * `ambiguous`, and an ambiguous diff never yields an auto-applied correction.
 *
 * The loop is optional (`enabled: false` is a hard stop), bounded (`once`,
 * `maxPolls`) and every output lands on disk, so a run can be replayed
 * offline with the `diff` / `report` commands.
 */

import { alignLocalMatch, DEFAULT_ALIGN_OPTIONS } from "./align.ts";
import { correctionsFromDiff, correctionsToJsonl } from "./corrections.ts";
import { DEFAULT_DIFF_OPTIONS, diffMatch } from "./diff.ts";
import { denoFs, type GroundTruthFs } from "./fs.ts";
import { safeName } from "./pipeline.ts";
import type {
  AlignResult,
  LocalObservation,
  MatchDiff,
  TruthBattle,
} from "./types.ts";

export type LiveAlignerOptions = {
  /** Polls the truth source; receives the newest processed start time. */
  fetchTruths: (since: string | null) => Promise<TruthBattle[]>;
  /** Returns the session the live pipeline is on, or null when idle. */
  readLocal: () => Promise<LocalObservation | null>;
  outDir: string;
  fs?: GroundTruthFs;
  intervalS?: number;
  windowS?: number;
  /** Hard off switch: false means `pollOnce` does nothing at all. */
  enabled?: boolean;
  once?: boolean;
  maxPolls?: number;
  now?: () => Date;
  log?: (line: string) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

export type PollResult = {
  polled: boolean;
  new_truths: number;
  queued: number;
  skipped_reason: string | null;
  error: string | null;
};

type LiveState = {
  processed: string[];
  last_poll_at: string | null;
  last_error: string | null;
};

const DEFAULT_INTERVAL_S = 120;

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      return reject(new DOMException("aborted", "AbortError"));
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Pair the newest truth with the newest live session when there is no clock.
 * Duration is the only independent signal; a grossly different battle length
 * means the session belongs to another game, and an unknown length means the
 * pairing cannot be proven.
 */
export function liveAlign(
  local: LocalObservation,
  truth: TruthBattle,
  options: { windowS: number; durationToleranceS?: number } = {
    windowS: DEFAULT_ALIGN_OPTIONS.window_s,
  },
): AlignResult {
  const durationToleranceS = options.durationToleranceS ?? 20;
  if (local.started_at != null) {
    return alignLocalMatch(local, [truth], {
      ...DEFAULT_ALIGN_OPTIONS,
      window_s: options.windowS,
    });
  }

  const localDuration = local.duration_s;
  const truthDuration = truth.duration_s;
  if (localDuration == null || truthDuration == null) {
    return {
      status: "ambiguous",
      battle_id: null,
      score: 0,
      seconds: null,
      reasons: ["live session has no clock and no duration to compare"],
      candidates: [],
    };
  }

  const delta = Math.abs(localDuration - truthDuration);
  if (delta > durationToleranceS) {
    return {
      status: "ambiguous",
      battle_id: null,
      score: 0,
      seconds: null,
      reasons: [
        `live session is ${localDuration.toFixed(1)}s and truth is ` +
        `${truthDuration.toFixed(1)}s (delta ${delta.toFixed(1)}s)`,
      ],
      candidates: [],
    };
  }

  return {
    status: "matched",
    battle_id: truth.battle_id,
    score: 50,
    seconds: null,
    reasons: [`latest live session, duration delta ${delta.toFixed(1)}s`],
    candidates: [{
      battle_id: truth.battle_id,
      score: 50,
      reasons: [`duration delta ${delta.toFixed(1)}s`],
      seconds: null,
    }],
  };
}

export class LiveAligner {
  readonly #options: Required<
    Pick<LiveAlignerOptions, "intervalS" | "windowS" | "enabled">
  >;
  readonly #raw: LiveAlignerOptions;
  readonly #log: (line: string) => void;
  #state: LiveState = { processed: [], last_poll_at: null, last_error: null };
  #loaded = false;
  readonly #fs: GroundTruthFs;

  constructor(options: LiveAlignerOptions) {
    this.#raw = options;
    this.#log = options.log ?? (() => {});
    this.#fs = options.fs ?? denoFs;
    this.#options = {
      intervalS: options.intervalS ?? DEFAULT_INTERVAL_S,
      windowS: options.windowS ?? DEFAULT_ALIGN_OPTIONS.window_s,
      enabled: options.enabled ?? true,
    };
  }

  get statePath(): string {
    return `${this.#raw.outDir}/live-state.json`;
  }

  async #load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    try {
      const text = await this.#fs.readTextFile(this.statePath);
      const parsed = JSON.parse(text) as Partial<LiveState>;
      this.#state = {
        processed: Array.isArray(parsed.processed) ? parsed.processed : [],
        last_poll_at: parsed.last_poll_at ?? null,
        last_error: parsed.last_error ?? null,
      };
    } catch {
      // First run: no state file yet.
    }
  }

  async #save(): Promise<void> {
    await this.#fs.mkdir(this.#raw.outDir);
    await this.#fs.writeTextFile(
      this.statePath,
      JSON.stringify(this.#state, null, 2),
    );
  }

  async pollOnce(): Promise<PollResult> {
    if (!this.#options.enabled) {
      return {
        polled: false,
        new_truths: 0,
        queued: 0,
        skipped_reason: "disabled",
        error: null,
      };
    }
    await this.#load();
    const now = this.#raw.now?.() ?? new Date();

    let truths: TruthBattle[];
    try {
      truths = await this.#raw.fetchTruths(
        this.#state.last_poll_at,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#state.last_error = message;
      this.#state.last_poll_at = now.toISOString();
      await this.#save();
      this.#log(`truth fetch failed: ${message}`);
      return {
        polled: true,
        new_truths: 0,
        queued: 0,
        skipped_reason: null,
        error: message,
      };
    }

    const fresh = truths.filter((truth) =>
      !this.#state.processed.includes(truth.battle_id)
    );
    if (fresh.length === 0) {
      this.#state.last_poll_at = now.toISOString();
      this.#state.last_error = null;
      await this.#save();
      return {
        polled: true,
        new_truths: 0,
        queued: 0,
        skipped_reason: "no new battle",
        error: null,
      };
    }

    const local = await this.#raw.readLocal();
    if (!local) {
      this.#state.last_poll_at = now.toISOString();
      this.#state.last_error = null;
      await this.#save();
      this.#log("new truth but no live session is available");
      return {
        polled: true,
        new_truths: fresh.length,
        queued: 0,
        skipped_reason: "no live session",
        error: null,
      };
    }

    let queued = 0;
    for (const truth of fresh) {
      const alignment = liveAlign(local, truth, {
        windowS: this.#options.windowS,
      });
      const diff = alignment.status === "matched"
        ? diffMatch(
          local,
          truth,
          alignment,
          DEFAULT_DIFF_OPTIONS,
          now,
        )
        : this.#unpaired(local, alignment, now);

      await writeQueuedDiff(this.#fs, this.#raw.outDir, diff, now);
      queued++;
      this.#state.processed.push(truth.battle_id);
      this.#log(
        `${truth.battle_id}: ${diff.verdict} (${alignment.reasons.join("; ")})`,
      );
    }

    this.#state.last_poll_at = now.toISOString();
    this.#state.last_error = null;
    await this.#save();
    return {
      polled: true,
      new_truths: fresh.length,
      queued,
      skipped_reason: null,
      error: null,
    };
  }

  #unpaired(
    local: LocalObservation,
    alignment: AlignResult,
    now: Date,
  ): MatchDiff {
    return {
      match_id: local.match_id,
      truth_battle_id: alignment.battle_id,
      truth_source: null,
      verdict: "ambiguous",
      alignment,
      fields: [],
      events: [],
      notes: ["live session could not be pinned to this battle"],
      generated_at: now.toISOString(),
    };
  }

  async run(signal: AbortSignal): Promise<void> {
    const sleep = this.#raw.sleep ?? defaultSleep;
    let polls = 0;
    while (!signal.aborted) {
      if (!this.#options.enabled) {
        this.#log("live alignment is disabled");
        return;
      }
      try {
        await this.pollOnce();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.#log(`live poll failed: ${message}`);
      }
      polls++;
      if (this.#raw.once) return;
      if (this.#raw.maxPolls != null && polls >= this.#raw.maxPolls) return;
      try {
        await sleep(this.#options.intervalS * 1000, signal);
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
    }
  }
}

async function writeQueuedDiff(
  fs: GroundTruthFs,
  outDir: string,
  diff: MatchDiff,
  now: Date,
): Promise<void> {
  const diffsDir = `${outDir}/diffs`;
  await fs.mkdir(diffsDir);
  await fs.writeTextFile(
    `${diffsDir}/${safeName(diff.match_id)}.json`,
    JSON.stringify(diff, null, 2),
  );
  await fs.writeTextFile(
    `${diffsDir}/index.jsonl`,
    JSON.stringify(diff) + "\n",
    { append: true },
  );

  const corrections = correctionsFromDiff(diff, now);
  if (corrections.length > 0) {
    await fs.writeTextFile(
      `${outDir}/corrections.jsonl`,
      correctionsToJsonl(corrections),
      { append: true },
    );
  }
}
