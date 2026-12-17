/**
 * Baseline replay plumbing shared by `replay:kernel` and the R2 evidence job.
 *
 * A baseline is always *the old code running the same frames*, never a
 * hand-written table of old numbers.  The probe script lives in the current
 * repository but executes against a detached worktree of the base ref, so it
 * can import that branch's `temporal.ts` / `assist_events.ts` (or its
 * `kernel/`, once it has one) by absolute URL.
 */
import { join, resolve } from "node:path";
import type { KernelReplayResult } from "../video-analyzer/live_next/replay.ts";
import type { KernelState } from "../video-analyzer/live_next/kernel/kernel.ts";

export async function runCmd(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const output = await new Deno.Command(cmd, {
    args,
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    ok: output.success,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

export interface BaselineWorktree {
  dir: string;
  sha: string;
  cleanup: () => Promise<void>;
}

export async function createBaselineWorktree(
  repo: string,
  ref: string,
): Promise<BaselineWorktree> {
  const resolved = await runCmd("git", ["rev-parse", ref], repo);
  if (!resolved.ok) {
    throw new Error(`cannot resolve baseline ref ${ref}: ${resolved.stderr}`);
  }
  const sha = resolved.stdout.trim();
  const artifacts = join(repo, "artifacts");
  await Deno.mkdir(artifacts, { recursive: true });
  const dir = await Deno.makeTempDir({
    dir: artifacts,
    prefix: "kernel-baseline-",
  });
  const added = await runCmd(
    "git",
    ["worktree", "add", "--detach", dir, sha],
    repo,
  );
  if (!added.ok) {
    throw new Error(`git worktree add failed: ${added.stderr.slice(-800)}`);
  }
  return {
    dir,
    sha,
    cleanup: async () => {
      await runCmd("git", ["worktree", "remove", "--force", dir], repo);
    },
  };
}

export type BaselineProbeScenario = {
  trace: string;
  frames: number;
  events: KernelReplayResult["events"];
  transitions?: KernelReplayResult["transitions"];
  track?: KernelReplayResult["track"];
  final: {
    screen: string;
    scene: string;
    playfield: number;
    assist_pending: number;
    frame?: number;
    t?: number;
    session_id?: number | null;
    session_open?: boolean;
    playfield_paused?: boolean;
    kills?: number;
    assists?: number;
    deaths?: number;
    enemy_deaths?: number;
    sessions?: number;
    assist_open?: number;
    assist_filtered?: number;
    gate_active?: boolean;
    l2_open?: boolean;
  };
  counters: KernelReplayResult["counters"];
  timing: KernelReplayResult["timing"];
  legacy: boolean;
};

export type BaselineProbePayload = {
  kind?: string;
  root?: string;
  graph?: unknown;
  scenarios: BaselineProbeScenario[];
};

function emptyState(
  partial: BaselineProbeScenario["final"],
): KernelState {
  return {
    frame: 0,
    t: 0,
    screen: partial.screen as KernelState["screen"],
    session_id: null,
    session_open: false,
    scene: partial.scene as KernelState["scene"],
    playfield: partial.playfield,
    playfield_paused: false,
    kills: 0,
    assists: 0,
    deaths: 0,
    enemy_deaths: 0,
    sessions: 0,
    assist_open: 0,
    assist_pending: partial.assist_pending,
    assist_filtered: 0,
    gate_active: false,
    l2_open: false,
  };
}

/** Normalise a probe result into the same shape as a current replay. */
export function normaliseProbe(
  scenario: BaselineProbeScenario,
): KernelReplayResult {
  // Kernel probes carry the complete final `KernelState`; legacy probes only
  // report the four fields they know about. Preserve every field that exists
  // instead of throwing away counters/flags from the baseline's own state.
  const final = emptyState(scenario.final);
  for (const [key, value] of Object.entries(scenario.final)) {
    if (value !== undefined) {
      (final as unknown as Record<string, unknown>)[key] = value;
    }
  }
  return {
    version: 1,
    trace: scenario.trace,
    kind: "trace",
    frames: scenario.frames,
    events: scenario.events,
    transitions: scenario.transitions ?? [],
    track: scenario.track ?? [],
    final,
    counters: scenario.counters,
    timing: scenario.timing,
  };
}

export type BaselineFile = {
  scenarios?: Array<{
    id?: string;
    trace?: string;
    result?: KernelReplayResult;
    current?: KernelReplayResult;
  }>;
} & Partial<KernelReplayResult>;

export async function loadBaselineFile(
  path: string,
): Promise<Map<string, KernelReplayResult>> {
  const raw = JSON.parse(
    await Deno.readTextFile(resolve(path)),
  ) as BaselineFile;
  const out = new Map<string, KernelReplayResult>();
  if (Array.isArray(raw.scenarios)) {
    for (const entry of raw.scenarios) {
      const result = entry.result ?? entry.current;
      const id = entry.id ?? entry.trace ?? result?.trace;
      if (id && result) out.set(id, result);
    }
    return out;
  }
  if (raw.trace && Array.isArray(raw.events) && raw.timing) {
    out.set(raw.trace, raw as KernelReplayResult);
  }
  return out;
}

/** Run the probe inside `worktree` over pre-expanded frames. */
export async function runBaselineProbe(
  repo: string,
  worktreeDir: string,
  scenarios: ReadonlyArray<{ id: string; frames: readonly unknown[] }>,
): Promise<BaselineProbePayload> {
  const framesPath = join(worktreeDir, "kernel-frames.json");
  await Deno.writeTextFile(framesPath, JSON.stringify({ scenarios }));
  const probe = await runCmd(
    "deno",
    [
      "run",
      "-A",
      join(repo, "scripts", "live-next-baseline-probe.ts"),
      "--root",
      worktreeDir,
      "--frames",
      framesPath,
      "--json",
    ],
    repo,
  );
  if (!probe.ok) {
    throw new Error(`baseline probe failed: ${probe.stderr.slice(-1200)}`);
  }
  const line = probe.stdout.trim().split("\n").at(-1) ?? "{}";
  return JSON.parse(line) as BaselineProbePayload;
}

async function fileAt(
  repo: string,
  ref: string,
  path: string,
): Promise<boolean> {
  const result = await runCmd(
    "git",
    ["cat-file", "-e", `${ref}:${path}`],
    repo,
  );
  return result.ok;
}

/**
 * Pick the closest ancestor ref that already has the assist state machine.
 *
 * A stacked PR is based on a feature branch, not `main`; comparing the kernel
 * against `origin/main` would report "no baseline" for code that has existed
 * for several PRs.  The closest ancestor that ships `assist_events.ts` is the
 * honest baseline, and it is still computed from git, never supplied by hand.
 */
export async function detectBaselineRef(repo: string): Promise<string | null> {
  const head = (await runCmd("git", ["rev-parse", "HEAD"], repo)).stdout.trim();
  const refs = await runCmd(
    "git",
    ["for-each-ref", "--format=%(refname:short)", "refs/remotes", "refs/heads"],
    repo,
  );
  if (!refs.ok) return null;
  const candidates: Array<{ ref: string; distance: number }> = [];
  for (const ref of refs.stdout.split("\n").map((line) => line.trim())) {
    if (!ref || ref.endsWith("/HEAD")) continue;
    if (
      !(await fileAt(repo, ref, "video-analyzer/live_next/assist_events.ts"))
    ) {
      continue;
    }
    const sha = (await runCmd("git", ["rev-parse", ref], repo)).stdout.trim();
    if (sha === head) continue;
    const base = await runCmd("git", ["merge-base", ref, "HEAD"], repo);
    if (!base.ok) continue;
    const baseSha = base.stdout.trim();
    // Only ancestors of HEAD are valid baselines for a "what changed" diff.
    if (baseSha !== sha) continue;
    const count = await runCmd(
      "git",
      ["rev-list", "--count", `${sha}..HEAD`],
      repo,
    );
    const distance = Number(count.stdout.trim());
    if (!Number.isFinite(distance)) continue;
    candidates.push({ ref, distance });
  }
  candidates.sort((a, b) =>
    a.distance - b.distance || a.ref.localeCompare(b.ref)
  );
  return candidates[0]?.ref ?? null;
}
