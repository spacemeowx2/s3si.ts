/**
 * Command line entry point for the ground-truth loop.
 *
 *   deno run -A src/ground_truth/cli.ts sync    --profile ./profile.json
 *   deno run -A src/ground_truth/cli.ts diff    --local video-analyzer/pseudo-labels/sendou-scanner
 *   deno run -A src/ground_truth/cli.ts report  --diffs ./data/ground-truth/diffs
 *   deno run -A src/ground_truth/cli.ts live    --live-events ./live.events.jsonl
 *
 * `sync` and `live` need the user's existing Nintendo session (the same
 * `profile.json` the uploader uses); `diff` and `report` are fully offline.
 */

import { FileStateBackend, Profile } from "../state.ts";
import { Splatnet3 } from "../splatnet3.ts";
import { truthFromEvalTruth, truthFromStatInk } from "./normalize.ts";
import {
  observationFromLiveEvents,
  observationFromScannerLabels,
  startedAtFromMatchId,
} from "./local.ts";
import { fetchStatInkBattles } from "./statink_source.ts";
import { fetchSplatnetTruths, splatnetPort } from "./splatnet_source.ts";
import { LiveAligner } from "./live.ts";
import { runDiff, safeName } from "./pipeline.ts";
import { renderReport, summarize } from "./report.ts";
import type {
  CorrectionSample,
  LocalObservation,
  MatchDiff,
  TruthBattle,
} from "./types.ts";

type Args = {
  command: string;
  flags: Map<string, string>;
  lists: Map<string, string[]>;
  bools: Set<string>;
};

const BOOLEAN_FLAGS = new Set([
  "help",
  "once",
  "disabled",
  "force",
  "quiet",
]);

function parseArgs(argv: string[]): Args {
  const args: Args = {
    command: argv[0] ?? "help",
    flags: new Map(),
    lists: new Map(),
    bools: new Set(),
  };
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const name = token.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      args.bools.add(name);
      continue;
    }
    const value = argv[++i];
    if (value == null) throw new Error(`--${name} needs a value`);
    if (name === "local" || name === "truth") {
      const list = args.lists.get(name) ?? [];
      list.push(value);
      args.lists.set(name, list);
    } else {
      args.flags.set(name, value);
    }
  }
  return args;
}

function flag(args: Args, name: string, fallback = ""): string {
  return args.flags.get(name) ?? fallback;
}

function numberFlag(args: Args, name: string, fallback: number): number {
  const raw = args.flags.get(name);
  if (raw == null) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`--${name} is not a number`);
  return value;
}

function log(args: Args, line: string): void {
  if (args.bools.has("quiet")) return;
  console.log(line);
}

async function readText(path: string): Promise<string> {
  return await Deno.readTextFile(path);
}

async function listJsonFiles(path: string): Promise<string[]> {
  const info = await Deno.stat(path);
  if (info.isFile) return [path];
  const out: string[] = [];
  for await (const entry of Deno.readDir(path)) {
    if (!entry.isFile) continue;
    if (entry.name.endsWith(".json") || entry.name.endsWith(".jsonl")) {
      out.push(`${path}/${entry.name}`);
    }
  }
  return out.sort();
}

function parseDocuments(raw: string): unknown[] {
  const trimmed = raw.trim();
  if (trimmed === "") return [];
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return [JSON.parse(trimmed)];
    } catch {
      // Fall through to JSONL.
    }
  }
  return raw.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"))
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

function isTruthBattle(value: unknown): value is TruthBattle {
  if (value == null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.battle_id === "string" &&
    typeof record.source === "string" &&
    "self" in record;
}

function truthFromDocument(value: unknown, now: Date): TruthBattle | null {
  if (isTruthBattle(value)) return value;
  const record = value as Record<string, unknown>;
  try {
    if (typeof record.match_id === "string" && "result" in record) {
      return truthFromEvalTruth(value, now);
    }
    if (record.id != null && "start_at" in record) {
      return truthFromStatInk(value, now);
    }
  } catch {
    return null;
  }
  return null;
}

export async function loadTruths(
  paths: string[],
  now: Date,
): Promise<TruthBattle[]> {
  const byId = new Map<string, TruthBattle>();
  for (const path of paths) {
    for (const file of await listJsonFiles(path)) {
      const docs = parseDocuments(await readText(file));
      const rows = docs.length === 1 && Array.isArray(docs[0]) ? docs[0] : docs;
      for (const doc of rows) {
        const truth = truthFromDocument(doc, now);
        if (truth) byId.set(truth.battle_id, truth);
      }
    }
  }
  return [...byId.values()];
}

export function matchIdOfFile(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path;
  return name
    .replace(/\.events\.jsonl$/, "")
    .replace(/\.jsonl$/, "")
    .replace(/\.json$/, "");
}

export async function loadLocals(
  paths: string[],
  tzOffsetMinutes: number,
): Promise<LocalObservation[]> {
  const out: LocalObservation[] = [];
  for (const path of paths) {
    for (const file of await listJsonFiles(path)) {
      if (!file.endsWith(".jsonl")) continue;
      const raw = await readText(file);
      const matchId = matchIdOfFile(file);
      const startedAt = startedAtFromMatchId(matchId, tzOffsetMinutes);
      const first = raw.split(/\r?\n/).find((line) =>
        line.trim().startsWith("{")
      );
      if (!first) continue;
      if (first.includes('"event_type"')) {
        out.push(observationFromScannerLabels(matchId, raw, startedAt));
      } else if (
        first.includes('"session_start"') || first.includes('"type"')
      ) {
        out.push(observationFromLiveEvents(matchId, raw, startedAt));
      }
    }
  }
  return out;
}

async function splatnetFromProfile(path: string): Promise<Splatnet3> {
  // The GUI's profile/<n>.json is the same state shape the uploader uses, so
  // it can be handed straight to Profile; readState() must run before the
  // first request, otherwise the client has no tokens to send.
  const profile = new Profile({ stateBackend: new FileStateBackend(path) });
  await profile.readState();
  return new Splatnet3({ profile });
}

async function commandSync(args: Args): Promise<void> {
  const source = flag(args, "source", "splatnet3");
  const limit = numberFlag(args, "limit", 5);
  const outDir = flag(args, "out", "./data/ground-truth/truth");
  const now = new Date();
  const truths = source === "stat.ink"
    ? await fetchStatInkBattles({
      screenName: flag(args, "screen-name"),
      limit,
      now,
    })
    : await fetchSplatnetTruths(
      splatnetPort(
        await splatnetFromProfile(flag(args, "profile", "./profile.json")),
      ),
      { limit, now },
    );

  await Deno.mkdir(outDir, { recursive: true });
  for (const truth of truths) {
    await Deno.writeTextFile(
      `${outDir}/${safeName(truth.battle_id)}.json`,
      JSON.stringify(truth, null, 2),
    );
  }
  await Deno.writeTextFile(
    `${outDir}/index.jsonl`,
    truths.map((truth) => JSON.stringify(truth)).join("\n") +
      (truths.length > 0 ? "\n" : ""),
  );
  log(args, `synced ${truths.length} battle(s) from ${source} into ${outDir}`);
}

async function commandDiff(args: Args): Promise<void> {
  const now = new Date();
  const tz = numberFlag(args, "tz", now.getTimezoneOffset());
  const truthPaths = args.lists.get("truth") ?? ["./data/ground-truth/truth"];
  const localPaths = args.lists.get("local") ?? [];
  if (localPaths.length === 0) {
    throw new Error("diff needs at least one --local <file|dir>");
  }

  const truths = await loadTruths(truthPaths, now);
  const locals = await loadLocals(localPaths, tz);
  if (truths.length === 0) {
    log(args, "warning: no truth records were loaded");
  }

  const outDir = flag(args, "out", "./data/ground-truth");
  const result = await runDiff({
    truths,
    locals,
    outDir,
    now,
    options: {
      diff: {
        event_tolerance_s: numberFlag(args, "event-tolerance", 3),
        min_event_f1: 0.8,
      },
    },
    truthSources: [...new Set(truths.map((truth) => truth.source))],
    localSources: [...new Set(locals.map((local) => local.source))],
    notes: [
      "Diffs are generated offline from stored truth; no network call was made.",
    ],
  });

  log(
    args,
    `compared ${result.diffs.length} recording(s): ` +
      `${result.summary.confirmed} confirmed, ` +
      `${result.summary.needs_review} needs review, ` +
      `${result.summary.ambiguous} ambiguous, ` +
      `${result.summary.unaligned} unaligned`,
  );
  log(args, `wrote ${outDir}/REPORT.md and ${outDir}/corrections.jsonl`);
}

async function commandReport(args: Args): Promise<void> {
  const now = new Date();
  const diffsDir = flag(args, "diffs", "./data/ground-truth/diffs");
  const outPath = flag(args, "out", "./data/ground-truth/REPORT.md");
  const diffs: MatchDiff[] = [];
  const indexPath = `${diffsDir}/index.jsonl`;
  let raw = "";
  try {
    raw = await readText(indexPath);
  } catch {
    for (const file of await listJsonFiles(diffsDir)) {
      if (!file.endsWith(".json")) continue;
      const docs = parseDocuments(await readText(file));
      for (const doc of docs) diffs.push(doc as MatchDiff);
    }
  }
  if (raw) {
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      diffs.push(JSON.parse(line) as MatchDiff);
    }
  }

  const corrections: CorrectionSample[] = [];
  try {
    const lines = (await readText(
      flag(args, "corrections", "./data/ground-truth/corrections.jsonl"),
    )).split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      corrections.push(JSON.parse(line) as CorrectionSample);
    }
  } catch {
    // Corrections are optional when only re-rendering.
  }

  const report = renderReport({
    diffs,
    corrections,
    generated_at: now.toISOString(),
    truth_sources: [...new Set(diffs.map((diff) => diff.truth_source ?? "—"))],
    local_sources: [diffsDir],
    notes: ["Re-rendered offline from stored diffs."],
  });
  await Deno.writeTextFile(outPath, report);
  const summary = summarize(diffs, corrections);
  log(args, `wrote ${outPath} (${summary.matches} match(es))`);
}

async function commandLive(args: Args): Promise<void> {
  const source = flag(args, "source", "splatnet3");
  const outDir = flag(args, "out", "./data/ground-truth");
  const eventsPath = flag(args, "live-events");
  if (!eventsPath) throw new Error("live needs --live-events <file>");
  const tz = numberFlag(args, "tz", new Date().getTimezoneOffset());
  const now = () => new Date();

  const fetchTruths = async (since: string | null) => {
    const limit = numberFlag(args, "limit", 3);
    const truths = source === "stat.ink"
      ? await fetchStatInkBattles({
        screenName: flag(args, "screen-name"),
        limit,
        now: now(),
      })
      : await fetchSplatnetTruths(
        splatnetPort(
          await splatnetFromProfile(flag(args, "profile", "./profile.json")),
        ),
        { limit, now: now() },
      );
    if (!since) return truths;
    const cutoff = Date.parse(since);
    return truths.filter((truth) => {
      const played = Date.parse(truth.played_at);
      return Number.isNaN(played) || Number.isNaN(cutoff) || played >= cutoff;
    });
  };

  const readLocal = async () => {
    const raw = await readText(eventsPath);
    const local = observationFromLiveEvents(
      matchIdOfFile(eventsPath),
      raw,
      null,
    );
    void tz;
    return local.events.kills.length + local.events.deaths.length > 0
      ? local
      : null;
  };

  const aligner = new LiveAligner({
    fetchTruths,
    readLocal,
    outDir,
    intervalS: numberFlag(args, "interval", 120),
    windowS: numberFlag(args, "window", 900),
    enabled: !args.bools.has("disabled"),
    once: args.bools.has("once"),
    log: (line) => log(args, line),
  });

  if (args.bools.has("once")) {
    const result = await aligner.pollOnce();
    log(args, JSON.stringify(result));
    return;
  }

  const controller = new AbortController();
  const stop = () => controller.abort();
  Deno.addSignalListener("SIGINT", stop);
  try {
    await aligner.run(controller.signal);
  } finally {
    Deno.removeSignalListener("SIGINT", stop);
  }
}

const HELP = `ground-truth loop

  sync    --profile ./profile.json [--source splatnet3|stat.ink] [--screen-name NAME]
          [--limit 5] [--out ./data/ground-truth/truth]
  diff    --local <file|dir> [--local ...] [--truth <file|dir>]
          [--out ./data/ground-truth] [--tz <minutes>] [--event-tolerance 3]
  report  [--diffs ./data/ground-truth/diffs] [--out ./data/ground-truth/REPORT.md]
  live    --live-events <file.events.jsonl> [--profile ./profile.json]
          [--interval 120] [--window 900] [--once] [--disabled]
          [--out ./data/ground-truth]

  diff/report are offline. sync/live reuse the existing Nintendo session in
  profile.json and never log in or write a token.
`;

async function main(): Promise<void> {
  const args = parseArgs(Deno.args);
  if (args.command === "help" || args.bools.has("help")) {
    console.log(HELP);
    return;
  }
  switch (args.command) {
    case "sync":
      await commandSync(args);
      return;
    case "diff":
      await commandDiff(args);
      return;
    case "report":
      await commandReport(args);
      return;
    case "live":
      await commandLive(args);
      return;
    default:
      console.error(`unknown command: ${args.command}`);
      console.log(HELP);
      Deno.exitCode = 2;
  }
}

if (import.meta.main) {
  await main();
}
