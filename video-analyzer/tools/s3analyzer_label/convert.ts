/**
 * Convert an ikuto32/s3-analyzer `s3 analyze` battle file into s3si.ts
 * pseudo-labels.
 *
 * s3-analyzer is a separate, independently written Splatoon 3 capture
 * analyzer (Rust; no licence declared at the time of writing).  This tool is a
 * clean-room converter written from the JSON it writes: it contains none of
 * that project's source, models, templates or asset files, and it only reads
 * the file the user produced from their own recording.  Player names are
 * dropped on purpose; the labels keep team + slot only.
 *
 * Input:  the `--out` JSON of `s3 analyze <recording>`:
 *         { source, battles: [{ ..., scoreboard: { top, bottom } }] }
 * Output: <out>/<match_id>.jsonl         one PseudoLabel per line
 *         <out>/<match_id>.summary.json  per-match capability summary
 *         <out>/manifest.json            aggregate inventory + hashes
 *
 * Usage:
 *   deno run --allow-read --allow-write \
 *     video-analyzer/tools/s3analyzer_label/convert.ts \
 *     --dir "$TEMP/opencode/s3out" \
 *     --out video-analyzer/pseudo-labels/s3-analyzer
 */

const HERE = new URL(".", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1",
);
const REPO = `${HERE}../../..`;

export type CaptureRow = {
  team?: string;
  rank_in_team?: number;
  name?: string;
  weapon?: string | null;
  weapon_score?: number;
  kill_or_assist?: number | null;
  assist?: number | null;
  death?: number | null;
  special?: number | null;
  inked?: number | null;
  me?: boolean;
};

export type CaptureBattle = {
  index?: number;
  t_intro?: number | null;
  t_start?: number | null;
  t_end?: number | null;
  t_result?: number | null;
  t_scoreboard?: number | null;
  rule?: string | null;
  stage?: string | null;
  result?: string | null;
  knockout?: boolean | null;
  my_kills?: number;
  my_deaths?: number;
  specials_used?: number;
  slot_deaths_l?: number[];
  slot_deaths_r?: number[];
  scoreboard?: {
    t?: number;
    top?: CaptureRow[];
    bottom?: CaptureRow[];
  } | null;
};

export type CaptureFile = {
  source?: string;
  battles?: CaptureBattle[];
};

/** The UI language of the recording the labels were read from. */
export type UiLang = "zh-Hans" | "zh-Hant" | "ja" | "en";

export const UI_LANGS: readonly UiLang[] = ["zh-Hans", "zh-Hant", "ja", "en"];

export const isUiLang = (value: string): value is UiLang =>
  (UI_LANGS as readonly string[]).includes(value);

/** One normalised pseudo-label row. `video_t` is the recording clock. */
export type PseudoLabel = {
  match_id: string;
  video_t: number;
  event_type: "match_start" | "match_end" | "hud_deaths" | "result";
  payload: Record<string, unknown>;
  source: "s3-analyzer";
  ui_lang: UiLang;
};

export type NormalizedPlayer = {
  team: "self" | "enemy";
  side: "top" | "bottom";
  rank: number;
  me: boolean;
  kills: number | null;
  deaths: number | null;
  specials: number | null;
  paint: number | null;
  weapon: string | null;
};

export type MatchSummary = {
  match_id: string;
  video: string;
  source: "s3-analyzer";
  ui_lang: UiLang;
  start_s: number | null;
  end_s: number | null;
  scoreboard_s: number | null;
  stage_key: string | null;
  outcome: string | null;
  rule: string | null;
  knockout: boolean | null;
  /** Counts the analyzer tracked from the live HUD (video), not the table. */
  hud: { kills: number; deaths: number; specials: number };
  self: NormalizedPlayer | null;
  players: NormalizedPlayer[];
  counts: Record<string, number>;
};

export type ManifestEntry = {
  match_id: string;
  video: string;
  scoreboard: boolean;
  players: number;
};

export type Manifest = {
  version: 1;
  source: "s3-analyzer";
  tool: "video-analyzer/tools/s3analyzer_label/convert.ts";
  generated_at: string;
  ui_lang: UiLang;
  matches: ManifestEntry[];
  files: Record<string, { bytes: number; sha256: string }>;
};

const round = (n: number, digits = 3): number => {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
};

const clean = (n: number | null | undefined): number | null =>
  typeof n === "number" && Number.isFinite(n) ? n : null;

/** `2026-12-04 14-25-56` -> `2026-12-04_14-25-56` (the repo's recording id). */
export function matchIdFor(video: string): string {
  const file = video.split(/[\\/]/).pop() ?? video;
  const stem = file.replace(/\.[^.]+$/, "");
  return stem.trim().replace(/\s+/g, "_");
}

/** `Lose` / `WIN` / null -> `LOSE` / `WIN`. */
export function normalizeOutcome(
  value: string | null | undefined,
): string | null {
  if (!value) return null;
  const v = value.trim().toUpperCase();
  if (v === "WIN" || v === "LOSE" || v === "DRAW") return v;
  return v || null;
}

/**
 * The rows of both sides, with the side that holds the POV player renamed
 * `self`.  Names are intentionally not copied.
 */
export function normalizePlayers(battle: CaptureBattle): NormalizedPlayer[] {
  const board = battle.scoreboard;
  if (!board) return [];
  const sides: Array<["top" | "bottom", CaptureRow[]]> = [
    ["top", board.top ?? []],
    ["bottom", board.bottom ?? []],
  ];
  const meSide = sides.find(([, rows]) => rows.some((r) => r.me))?.[0];
  const out: NormalizedPlayer[] = [];
  for (const [side, rows] of sides) {
    for (const row of rows) {
      const me = row.me === true;
      out.push({
        team: meSide && side === meSide ? "self" : "enemy",
        side,
        rank: clean(row.rank_in_team) ?? out.length + 1,
        me,
        kills: clean(row.kill_or_assist),
        deaths: clean(row.death),
        specials: clean(row.special),
        paint: clean(row.inked),
        weapon: row.weapon ?? null,
      });
    }
  }
  return out;
}

export function normalizeBattle(
  battle: CaptureBattle,
  matchId: string,
  video: string,
  uiLang: UiLang = "zh-Hans",
): { labels: PseudoLabel[]; summary: MatchSummary } {
  const players = normalizePlayers(battle);
  const start = clean(battle.t_start) ?? clean(battle.t_intro);
  const end = clean(battle.t_end);
  const boardAt = clean(battle.t_scoreboard) ??
    clean(battle.scoreboard?.t) ?? end ?? 0;
  const outcome = normalizeOutcome(battle.result);
  const counts: Record<string, number> = {};

  const labels: PseudoLabel[] = [];
  labels.push({
    match_id: matchId,
    video_t: round(start ?? 0),
    event_type: "match_start",
    payload: {
      t_intro: clean(battle.t_intro),
      t_start: start,
      t_end: end,
      t_result: clean(battle.t_result),
      t_scoreboard: clean(battle.t_scoreboard),
      stage_key: battle.stage ?? null,
      outcome,
      rule: battle.rule ?? null,
      knockout: battle.knockout ?? null,
    },
    source: "s3-analyzer",
    ui_lang: uiLang,
  });
  counts.match_start = 1;

  // The HUD ledger is ordered by the top bar, not by the results table, so it
  // stays a separate event instead of being merged into the player rows.
  const left = battle.slot_deaths_l ?? [];
  const right = battle.slot_deaths_r ?? [];
  if (left.length || right.length) {
    labels.push({
      match_id: matchId,
      video_t: round(start ?? 0),
      event_type: "hud_deaths",
      payload: {
        self: left,
        enemy: right,
        note:
          "top-bar slot order, 1 Hz state matrix; compare with result.deaths",
      },
      source: "s3-analyzer",
      ui_lang: uiLang,
    });
    counts.hud_deaths = 1;
  }

  for (const player of players) {
    labels.push({
      match_id: matchId,
      video_t: round(boardAt),
      event_type: "result",
      payload: { ...player },
      source: "s3-analyzer",
      ui_lang: uiLang,
    });
  }
  if (players.length) counts.result = players.length;

  labels.push({
    match_id: matchId,
    video_t: round(end ?? boardAt),
    event_type: "match_end",
    payload: { scoreboard: players.length > 0, players: players.length },
    source: "s3-analyzer",
    ui_lang: uiLang,
  });
  counts.match_end = 1;

  const summary: MatchSummary = {
    match_id: matchId,
    video,
    source: "s3-analyzer",
    ui_lang: uiLang,
    start_s: start,
    end_s: end,
    scoreboard_s: clean(battle.t_scoreboard),
    stage_key: battle.stage ?? null,
    outcome,
    rule: battle.rule ?? null,
    knockout: battle.knockout ?? null,
    hud: {
      kills: battle.my_kills ?? 0,
      deaths: battle.my_deaths ?? 0,
      specials: battle.specials_used ?? 0,
    },
    self: players.find((p) => p.me) ?? null,
    players,
    counts,
  };
  return { labels, summary };
}

export function battleFiles(
  file: CaptureFile,
  video: string,
): Array<{ matchId: string; battle: CaptureBattle }> {
  const battles = file.battles ?? [];
  const base = matchIdFor(video);
  return battles.map((battle, i) => ({
    matchId: battles.length > 1 ? `${base}#${i + 1}` : base,
    battle,
  }));
}

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function parseFlags(args: string[]): Map<string, string | true> {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (!key.startsWith("--")) throw new Error(`unexpected argument: ${key}`);
    if (key === "--force") {
      flags.set(key, true);
      continue;
    }
    const value = args[i + 1];
    if (value === undefined) throw new Error(`missing value for ${key}`);
    flags.set(key, value);
    i++;
  }
  return flags;
}

const flag = (
  f: Map<string, string | true>,
  key: string,
): string | undefined => {
  const v = f.get(key);
  return typeof v === "string" ? v : undefined;
};

async function listBattles(
  args: string[],
  flags: Map<string, string | true>,
): Promise<string[]> {
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--battle" && args[i + 1]) files.push(args[++i]);
  }
  const dir = flag(flags, "--dir");
  if (dir) {
    for await (const entry of Deno.readDir(dir)) {
      if (entry.isFile && entry.name.endsWith(".json")) {
        files.push(`${dir.replace(/[\\/]$/, "")}/${entry.name}`);
      }
    }
  }
  if (files.length === 0) {
    throw new Error("pass --battle <file> or --dir <dir>");
  }
  return files.sort();
}

async function main(): Promise<void> {
  const flags = parseFlags(Deno.args);
  const langFlag = flag(flags, "--ui-lang") ?? "zh-Hans";
  if (!isUiLang(langFlag)) {
    throw new Error(
      `--ui-lang must be one of ${UI_LANGS.join(", ")}, got ${langFlag}`,
    );
  }
  const uiLang: UiLang = langFlag;
  const out = flag(flags, "--out") ??
    `${REPO}/video-analyzer/pseudo-labels/s3-analyzer`;
  await Deno.mkdir(out, { recursive: true });

  const manifest: Manifest = {
    version: 1,
    source: "s3-analyzer",
    tool: "video-analyzer/tools/s3analyzer_label/convert.ts",
    generated_at: new Date().toISOString(),
    ui_lang: uiLang,
    matches: [],
    files: {},
  };

  for (const path of await listBattles(Deno.args, flags)) {
    const raw = await Deno.readTextFile(path);
    const file = JSON.parse(raw) as CaptureFile;
    const video = file.source ?? path;
    for (const { matchId, battle } of battleFiles(file, video)) {
      const { labels, summary } = normalizeBattle(
        battle,
        matchId,
        video,
        uiLang,
      );
      const body = labels.map((l) => JSON.stringify(l)).join("\n") + "\n";
      await Deno.writeTextFile(`${out}/${matchId}.jsonl`, body);
      await Deno.writeTextFile(
        `${out}/${matchId}.summary.json`,
        JSON.stringify(summary, null, 2) + "\n",
      );
      manifest.matches.push({
        match_id: matchId,
        video,
        scoreboard: summary.players.length > 0,
        players: summary.players.length,
      });
      manifest.files[`${matchId}.jsonl`] = {
        bytes: new TextEncoder().encode(body).length,
        sha256: await sha256(body),
      };
    }
  }

  await Deno.writeTextFile(
    `${out}/manifest.json`,
    JSON.stringify(manifest, null, 2) + "\n",
  );
  console.log(
    `s3-analyzer labels -> ${out}: ${manifest.matches.length} match(es), ` +
      `${
        manifest.matches.filter((m) => m.scoreboard).length
      } with a results table`,
  );
}

if (import.meta.main) {
  await main();
}
