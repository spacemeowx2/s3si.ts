/**
 * Deno-native leave-one-match-out evaluation runner.
 *
 * Runs the live pipeline over the four truth recordings with the same models
 * `run_file.ts` uses, so a score can be reproduced without any Python. The
 * truth files carry the result-panel counts; the runner reports both the
 * primary session and the all-session totals.
 *
 *   deno run --allow-read --allow-run --allow-ffi \
 *     video-analyzer/live_next/eval_lomo.ts [--matches m1129,m0536] \
 *     [--no-team] [--auto-layout] [--use-roster] [--out report.json]
 */

import { join } from "node:path";
import type { LayoutOffset } from "./layout.ts";
import { ensureModels } from "./models.ts";
import { LivePipeline, type PipelineEvent } from "./pipeline.ts";

const HERE = import.meta.dirname ?? ".";
const ROOT = join(HERE, "..", "..");
const MODELS = join(HERE, "..", "models_b4");
const RECOGNITION = join(HERE, "..", "recognition", "models");
const CONTEXT = join(
  HERE,
  "..",
  "detect",
  "models",
  "context_mnv3s_512.onnx",
);
const CONTEXT_CALIBRATION = join(
  HERE,
  "..",
  "detect",
  "models",
  "context_small_calibration.json",
);
const HMM = join(HERE, "..", "temporal", "models", "hmm.json");

type Match = {
  id: string;
  file: string;
  truth: string;
  note: string;
};

const MATCHES: Record<string, Match> = {
  m1129: {
    id: "m1129",
    file: join(ROOT, "recordings", "2026-11-29 07-04-37.mkv"),
    truth: join(HERE, "..", "eval", "truth", "2026-11-29_07-04-37.json"),
    note: "in-sample HMM/context",
  },
  m0536: {
    id: "m0536",
    file: join(ROOT, "recordings", "2026-11-27 05-36-09.mkv"),
    truth: join(HERE, "..", "eval", "truth", "2026-11-27_05-36-09.json"),
    note: "held-out context & HMM",
  },
  m0810: {
    id: "m0810",
    file: join(ROOT, "recordings", "2026-11-26 08-10-18.mkv"),
    truth: join(HERE, "..", "eval", "truth", "2026-11-26_08-10-18.json"),
    note: "held-out HMM",
  },
  m0643: {
    id: "m0643",
    file: join(ROOT, "recordings", "2026-11-26 06-43-18.mkv"),
    truth: join(HERE, "..", "eval", "truth", "2026-11-26_06-43-18.json"),
    note: "held-out HMM, shifted/multi-session",
  },
};

type Args = {
  matches: string[];
  team: boolean;
  autoLayout: boolean;
  useRoster: boolean;
  out?: string;
};

function parseArgs(argv: string[]): Args {
  const args: Args = {
    matches: Object.keys(MATCHES),
    team: true,
    autoLayout: false,
    useRoster: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const value = argv[i + 1];
    switch (key) {
      case "--matches":
        if (!value) throw new Error("--matches expects a comma list");
        args.matches = value.split(",").map((item) => item.trim()).filter(
          Boolean,
        );
        i++;
        break;
      case "--no-team":
        args.team = false;
        break;
      case "--auto-layout":
        args.autoLayout = true;
        break;
      case "--use-roster":
        args.useRoster = true;
        break;
      case "--out":
        if (!value) throw new Error("--out expects a path");
        args.out = value;
        i++;
        break;
      case "--help":
      case "-h":
        console.log(
          "deno run --allow-read --allow-run --allow-ffi " +
            "video-analyzer/live_next/eval_lomo.ts " +
            "[--matches m1129,m0536,m0810,m0643] [--no-team] " +
            "[--auto-layout] [--use-roster] [--out report.json]",
        );
        Deno.exit(0);
        break;
      default:
        throw new Error(`unknown option: ${key}`);
    }
  }
  return args;
}

type TruthResult = {
  personal_kills: number;
  personal_deaths: number;
  team_kills: number | null;
  team_deaths: number | null;
};

type TruthFile = {
  match_id?: string;
  result?: {
    personal_kills?: number;
    personal_deaths?: number;
    team_kills?: number | null;
    team_deaths?: number | null;
    deaths?: number;
  };
  events?: Array<{ event?: string }>;
};

async function readTruth(path: string): Promise<TruthResult> {
  const payload = JSON.parse(await Deno.readTextFile(path)) as TruthFile;
  const events = payload.events ?? [];
  const result = payload.result ?? {};
  return {
    personal_kills: result.personal_kills ??
      events.filter((event) => event.event === "kill").length,
    personal_deaths: result.personal_deaths ?? result.deaths ??
      events.filter((event) => event.event === "death").length,
    team_kills: result.team_kills ?? null,
    team_deaths: result.team_deaths ?? null,
  };
}

type SessionRun = {
  battle_id: number;
  start: number;
  end: number;
  kills: number;
  deaths: number;
  team_kills: number;
  team_deaths: number;
};

type MatchReport = {
  match: string;
  note: string;
  file: string;
  truth_path: string;
  sessions: SessionRun[];
  primary_session: SessionRun | null;
  total: {
    kills: number;
    deaths: number;
    team_kills: number;
    team_deaths: number;
  };
  truth: TruthResult;
  delta: {
    personal_kills: number;
    personal_deaths: number;
    team_kills: number | null;
    team_deaths: number | null;
  };
  layout_offset: LayoutOffset | null;
  elapsed_s: number;
  frames: number;
  fps: number;
};

function compare(
  actual: number,
  truth: number | null,
): number | null {
  return truth === null ? null : actual - truth;
}

async function runMatch(
  match: Match,
  args: Args,
  rosters: Record<string, string[]>,
): Promise<MatchReport> {
  const truth = await readTruth(match.truth);
  const pipeline = await LivePipeline.create({
    file: match.file,
    realtime: false,
    fps: 10,
    models: MODELS,
    recognitionModels: RECOGNITION,
    contextModel: CONTEXT,
    contextCalibration: CONTEXT_CALIBRATION,
    hmm: HMM,
    roster: args.useRoster ? rosters[match.id] ?? null : null,
    teamModels: args.team ? MODELS : undefined,
    autoLayout: args.autoLayout,
    log: (line) => console.error(`[${match.id}] ${line}`),
  });

  console.error(`[${match.id}] start: ${match.file} (${match.note})`);
  const started = performance.now();
  const sessions: SessionRun[] = [];
  let current: SessionRun | null = null;
  let frames = 0;
  let layoutOffset: LayoutOffset | null = null;

  const finishSession = (session: SessionRun) => {
    sessions.push({ ...session });
  };

  for await (const { state, events } of pipeline.run()) {
    frames++;
    if (state.layout_offset) layoutOffset = state.layout_offset;
    for (const event of events as PipelineEvent[]) {
      switch (event.type) {
        case "session_start":
          if (current) finishSession(current);
          current = {
            battle_id: event.battle_id,
            start: event.t,
            end: event.t,
            kills: 0,
            deaths: 0,
            team_kills: 0,
            team_deaths: 0,
          };
          break;
        case "kill":
          if (current) current.kills++;
          break;
        case "death":
          if (current) current.deaths++;
          break;
        case "session_end":
          if (current) {
            current.end = event.t;
            current.kills = event.kills;
            current.deaths = event.deaths;
            if (state.battle_id === current.battle_id) {
              current.team_kills = state.team_kills;
              current.team_deaths = state.team_deaths;
            }
            finishSession(current);
            current = null;
          }
          break;
        default:
          break;
      }
    }
    if (current && state.battle_id === current.battle_id) {
      current.end = Math.max(current.end, state.t);
      current.team_kills = state.team_kills;
      current.team_deaths = state.team_deaths;
    }
  }
  if (current) finishSession(current);
  const elapsed_s = (performance.now() - started) / 1000;

  const total = sessions.reduce(
    (sum, session) => {
      sum.kills += session.kills;
      sum.deaths += session.deaths;
      sum.team_kills += session.team_kills;
      sum.team_deaths += session.team_deaths;
      return sum;
    },
    { kills: 0, deaths: 0, team_kills: 0, team_deaths: 0 },
  );

  const primary = sessions.length
    ? [...sessions].sort((a, b) => {
      const loadA = a.kills + a.deaths;
      const loadB = b.kills + b.deaths;
      if (loadA !== loadB) return loadB - loadA;
      return (b.end - b.start) - (a.end - a.start);
    })[0]
    : null;

  return {
    match: match.id,
    note: match.note,
    file: match.file,
    truth_path: match.truth,
    sessions,
    primary_session: primary,
    total,
    truth,
    delta: {
      personal_kills: (primary?.kills ?? 0) - truth.personal_kills,
      personal_deaths: (primary?.deaths ?? 0) - truth.personal_deaths,
      team_kills: compare(primary?.team_kills ?? 0, truth.team_kills),
      team_deaths: compare(primary?.team_deaths ?? 0, truth.team_deaths),
    },
    layout_offset: layoutOffset,
    elapsed_s,
    frames,
    fps: elapsed_s > 0 ? frames / elapsed_s : 0,
  };
}

function signed(value: number | null): string {
  if (value === null) return "–";
  return value > 0 ? `+${value}` : String(value);
}

function optional(value: number | null): string {
  return value === null ? "–" : String(value);
}

function offsetLabel(offset: LayoutOffset | null): string {
  return offset ? `${offset.dx},${offset.dy}` : "0,0";
}

function reportTable(reports: MatchReport[]): string {
  const lines = [
    "| match | primary session | span (s) | K | D | TK | TD | truth K/D/TK/TD | Δ K/D/TK/TD | total K/D | offset | time (s) | frames | fps |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- | --- | ---: | ---: | ---: |",
  ];
  for (const report of reports) {
    const primary = report.primary_session;
    const truth = report.truth;
    lines.push(
      `| ${report.match} | ${primary ? `#${primary.battle_id}` : "–"} | ${
        primary ? `${primary.start.toFixed(1)}–${primary.end.toFixed(1)}` : "–"
      } | ${primary?.kills ?? 0} | ${primary?.deaths ?? 0} | ${
        primary?.team_kills ?? 0
      } | ${
        primary?.team_deaths ?? 0
      } | ${truth.personal_kills}/${truth.personal_deaths}/${
        optional(truth.team_kills)
      }/${optional(truth.team_deaths)} | ${
        signed(report.delta.personal_kills)
      }/${signed(report.delta.personal_deaths)}/${
        signed(report.delta.team_kills)
      }/${
        signed(report.delta.team_deaths)
      } | ${report.total.kills}/${report.total.deaths} | ${
        offsetLabel(report.layout_offset)
      } | ${report.elapsed_s.toFixed(1)} | ${report.frames} | ${
        report.fps.toFixed(2)
      } |`,
    );
  }
  return lines.join("\n");
}

const args = parseArgs(Deno.args);
await ensureModels();
const selected = args.matches.map((id) => {
  const match = MATCHES[id];
  if (!match) throw new Error(`unknown match: ${id}`);
  return match;
});

let rosters: Record<string, string[]> = {};
if (args.useRoster) {
  rosters = JSON.parse(
    await Deno.readTextFile(
      join(HERE, "..", "recognition", "gold", "rosters.json"),
    ),
  ) as Record<string, string[]>;
}

const reports: MatchReport[] = [];
for (const match of selected) {
  reports.push(await runMatch(match, args, rosters));
}

console.log(reportTable(reports));
if (args.out) {
  await Deno.writeTextFile(
    args.out,
    JSON.stringify(
      {
        generated_at: new Date().toISOString(),
        options: args,
        matches: reports,
      },
      null,
      2,
    ) + "\n",
  );
}
// onnxruntime-node keeps its native worker threads alive; exit explicitly.
Deno.exit(0);
