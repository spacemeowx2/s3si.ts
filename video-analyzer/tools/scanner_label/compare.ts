/**
 * Cross-check scanner pseudo-labels against the s3si.ts live_next output, the
 * hand-checked truth in `video-analyzer/eval/truth/`, and the scanner's own
 * results screen.
 *
 *   deno run --allow-read --allow-write \
 *     video-analyzer/tools/scanner_label/compare.ts \
 *     --labels-dir video-analyzer/pseudo-labels/sendou-scanner \
 *     --s3si-dir "$TEMP/scanner-lab/s3si" \
 *     --out video-analyzer/pseudo-labels/comparison.json \
 *     --md video-analyzer/pseudo-labels/COMPARISON.md
 *
 * Three independent oracles are used, because none of them covers everything:
 *
 *   results screen   the scanner read it itself; per-slot death counts can be
 *                    compared with the `player_dead` edges.  This is the only
 *                    oracle available for matches without manual truth.
 *   eval/truth       manually verified event onsets; gives timing error.
 *   s3si live_next   the pipeline under development; gives the overlap metric.
 *
 * The scoreboard oracle is self-consistent only in the sense that both sides
 * come out of the same export; it still catches a status matrix that drifts
 * from the table (a real failure mode: the matrix counts every HUD flap).
 */

import type { MatchSummary, PseudoLabel } from "./schema.ts";

const HERE = new URL(".", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1",
);
const REPO = `${HERE}../../..`;

type Flags = Map<string, string | true>;
const BOOLEAN = new Set(["--force"]);

function parseFlags(args: string[]): Flags {
  const flags: Flags = new Map();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (!key.startsWith("--")) throw new Error(`unexpected argument: ${key}`);
    if (BOOLEAN.has(key)) {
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

const flag = (f: Flags, key: string): string | undefined => {
  const v = f.get(key);
  return typeof v === "string" ? v : undefined;
};

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await Deno.readTextFile(path)) as T;
}

async function readJsonl<T>(path: string): Promise<T[]> {
  const text = await Deno.readTextFile(path);
  return text.split(/\r?\n/).filter((line) => line.trim()).map((line) =>
    JSON.parse(line) as T
  );
}

const exists = async (path: string): Promise<boolean> => {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
};

export type MatchResult = {
  tp: number;
  fp: number;
  fn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  mean_abs_delta_s: number | null;
  max_abs_delta_s: number | null;
  /** Signed mean, so a systematic lead/lag is visible. */
  mean_delta_s: number | null;
};

/** One-to-one, tolerance-bounded matching of predicted to true onsets. */
export function matchTimes(
  pred: number[],
  truth: number[],
  tol: number,
): MatchResult {
  const p = [...pred].sort((a, b) => a - b);
  const t = [...truth].sort((a, b) => a - b);
  const used = new Set<number>();
  const deltas: number[] = [];
  let tp = 0;
  for (const time of t) {
    let best = -1;
    let bestDelta = Infinity;
    for (let i = 0; i < p.length; i++) {
      if (used.has(i)) continue;
      const delta = p[i] - time;
      if (Math.abs(delta) < Math.abs(bestDelta)) {
        bestDelta = delta;
        best = i;
      }
    }
    if (best >= 0 && Math.abs(bestDelta) <= tol) {
      used.add(best);
      tp++;
      deltas.push(bestDelta);
    }
  }
  const fp = p.length - tp;
  const fn = t.length - tp;
  const precision = p.length ? tp / p.length : null;
  const recall = t.length ? tp / t.length : null;
  const f1 = precision != null && recall != null && precision + recall > 0
    ? 2 * precision * recall / (precision + recall)
    : null;
  const mean = deltas.length
    ? deltas.reduce((a, b) => a + b, 0) / deltas.length
    : null;
  const round3 = (n: number) => Math.round(n * 1000) / 1000;
  return {
    tp,
    fp,
    fn,
    precision,
    recall,
    f1,
    mean_abs_delta_s: deltas.length
      ? round3(deltas.reduce((a, b) => a + Math.abs(b), 0) / deltas.length)
      : null,
    max_abs_delta_s: deltas.length
      ? round3(Math.max(...deltas.map(Math.abs)))
      : null,
    mean_delta_s: mean == null ? null : round3(mean),
  };
}

type Slot = { team: number; slot: number; times: number[] };

/** Group `player_dead` / `special_used` rows by the slot they belong to. */
function bySlot(labels: PseudoLabel[], type: string): Slot[] {
  const map = new Map<string, Slot>();
  for (const label of labels) {
    if (label.event_type !== type) continue;
    const team = Number(label.payload.team);
    const slot = Number(label.payload.slot);
    if (!Number.isFinite(team) || !Number.isFinite(slot)) continue;
    const key = `${team}:${slot}`;
    const entry = map.get(key) ?? { team, slot, times: [] };
    entry.times.push(label.video_t);
    map.set(key, entry);
  }
  return [...map.values()].sort((a, b) => a.team - b.team || a.slot - b.slot);
}

type SlotScore = Slot & MatchResult;

function scoreSlots(slots: Slot[], truth: number[], tol: number): SlotScore[] {
  return slots.map((slot) => ({
    ...slot,
    ...matchTimes(slot.times, truth, tol),
  }));
}

function bestSlot(scores: SlotScore[]): SlotScore | null {
  const ranked = scores.filter((s) => s.tp > 0).sort((a, b) =>
    (b.f1 ?? 0) - (a.f1 ?? 0) ||
    (a.mean_abs_delta_s ?? Infinity) - (b.mean_abs_delta_s ?? Infinity)
  );
  return ranked[0] ?? null;
}

type S3siEvent = {
  event: string;
  t: number;
  victim?: string | null;
  kills?: number;
  deaths?: number;
  [key: string]: unknown;
};

type TruthEvent = { event: string; t: number; victim?: string };
type Truth = {
  match_id: string;
  result?: Record<string, unknown> | null;
  events?: TruthEvent[];
};

/** Count how many slots have identical status-matrix and table death counts. */
function scoreboardAgreement(summary: MatchSummary): {
  comparable: boolean;
  slots: number;
  exact: number;
  mismatches: {
    team: number;
    slot: number;
    matrix: number;
    table: number | null;
  }[];
} {
  const table = summary.scoreboard_deaths ?? [];
  const matrix = summary.status_deaths ?? [];
  const flat = table.flat();
  if (!flat.length || flat.every((v) => v == null)) {
    return { comparable: false, slots: 0, exact: 0, mismatches: [] };
  }
  let slots = 0;
  let exact = 0;
  const mismatches: {
    team: number;
    slot: number;
    matrix: number;
    table: number | null;
  }[] = [];
  for (let team = 0; team < table.length; team++) {
    for (let slot = 0; slot < (table[team] ?? []).length; slot++) {
      const expected = table[team][slot];
      if (expected == null) continue;
      slots++;
      const got = matrix[team]?.[slot] ?? 0;
      if (got === expected) exact++;
      else mismatches.push({ team, slot, matrix: got, table: expected });
    }
  }
  return { comparable: true, slots, exact, mismatches };
}

function selfStats(summary: MatchSummary) {
  if (summary.self_team == null || summary.self_slot == null) return null;
  const player = summary.result.teams?.[summary.self_team]?.players?.[
    summary.self_slot
  ];
  if (!player) return null;
  return {
    name: player.name,
    weapon_id: player.weaponId,
    ka: player.ka,
    d: player.d,
    s: player.s,
    paint: player.paint,
  };
}

function compareMatch(
  summary: MatchSummary,
  labels: PseudoLabel[],
  s3si: S3siEvent[],
  truth: Truth | null,
  deathTol: number,
  killTol: number,
) {
  const deathSlots = bySlot(labels, "player_dead");
  const specialSlots = bySlot(labels, "special_used");
  const truthDeaths = (truth?.events ?? [])
    .filter((e) => e.event === "death")
    .map((e) => e.t)
    .sort((a, b) => a - b);
  const truthKills = (truth?.events ?? [])
    .filter((e) => e.event === "kill")
    .map((e) => e.t)
    .sort((a, b) => a - b);

  const slotScores = scoreSlots(deathSlots, truthDeaths, deathTol);
  let resolved: SlotScore | null = null;
  let resolution: "scoreboard" | "resolved-by-truth" | "none" = "none";
  if (summary.self_reliable && summary.self_team != null) {
    resolved = slotScores.find((s) =>
      s.team === summary.self_team && s.slot === summary.self_slot
    ) ?? null;
    resolution = resolved ? "scoreboard" : "none";
  } else if (truthDeaths.length) {
    resolved = bestSlot(slotScores);
    resolution = resolved ? "resolved-by-truth" : "none";
  }

  const s3siDeaths = s3si.filter((e) => e.event === "death").map((e) => e.t);
  const s3siKills = s3si.filter((e) => e.event === "kill").map((e) => e.t);
  const s3siTicks = s3si.filter((e) =>
    e.event === "session_start" || e.event === "session_end"
  );

  const selfSpecialUsed = resolved
    ? specialSlots.find((s) =>
      s.team === resolved!.team && s.slot === resolved!.slot
    )?.times.length ?? 0
    : null;

  // The personal result screen also reports how many specials the POV used.
  // A slot whose special-edge count equals it is a second, independent vote on
  // which slot is the POV player; disagreement means the slot is unknowable.
  const specialsExpected = typeof truth?.result?.specials === "number"
    ? truth.result.specials as number
    : null;
  const specialsSlots = specialsExpected == null ? [] : specialSlots
    .filter((s) => s.times.length === specialsExpected)
    .map((s) => `t${s.team}s${s.slot}`);
  const slotAgreesWithSpecials = resolved == null || specialsExpected == null
    ? null
    : specialsSlots.includes(`t${resolved.team}s${resolved.slot}`);

  return {
    match_id: summary.match_id,
    video: summary.video,
    ui_lang: summary.ui_lang,
    scanner: {
      stage_id: summary.stage_id,
      stage_name: summary.stage_name,
      mode: summary.mode,
      objective_mode: summary.objective_mode,
      lobby: summary.lobby,
      starts_at: summary.starts_at,
      ends_at: summary.ends_at,
      has_scoreboard: summary.has_scoreboard,
      has_objective: summary.has_objective,
      self_team: summary.self_team,
      self_slot: summary.self_slot,
      self_reliable: summary.self_reliable,
      self_name: summary.self_name,
      self_weapon_id: summary.self_weapon_id,
      self_stats: selfStats(summary),
      replay_code: summary.result.replay_code,
      winner: summary.result.winner,
      match_scores: summary.result.match_scores,
      counts: summary.counts,
      objective_samples: summary.counts.objective ?? 0,
      player_status_samples: summary.counts.player_status ?? 0,
      objective_points: (summary.status_deaths?.flat().length ?? 0) *
        (summary.counts.objective ?? 0),
    },
    scoreboard_check: scoreboardAgreement(summary),
    slot_scores: slotScores.map((s) => ({
      team: s.team,
      slot: s.slot,
      table_deaths: summary.scoreboard_deaths?.[s.team]?.[s.slot] ?? null,
      predicted: s.times.length,
      tp: s.tp,
      fp: s.fp,
      fn: s.fn,
      f1: s.f1,
      mean_abs_delta_s: s.mean_abs_delta_s,
      mean_delta_s: s.mean_delta_s,
    })),
    truth: {
      available: Boolean(truth),
      deaths: truthDeaths.length,
      kills: truthKills.length,
      result: truth?.result ?? null,
      slot_resolution: resolution,
      resolved_team: resolved?.team ?? null,
      resolved_slot: resolved?.slot ?? null,
      self_deaths: resolved ? resolved.times.length : null,
      death_metrics: resolved && truthDeaths.length
        ? {
          tp: resolved.tp,
          fp: resolved.fp,
          fn: resolved.fn,
          precision: resolved.precision,
          recall: resolved.recall,
          f1: resolved.f1,
          mean_abs_delta_s: resolved.mean_abs_delta_s,
          max_abs_delta_s: resolved.max_abs_delta_s,
          mean_delta_s: resolved.mean_delta_s,
        }
        : null,
      self_special_used: selfSpecialUsed,
      specials_expected: specialsExpected,
      specials_slots: specialsSlots,
      slot_agrees_with_specials: slotAgreesWithSpecials,
    },
    s3si: {
      available: s3si.length > 0,
      events: s3si.length,
      deaths: s3siDeaths.length,
      kills: s3siKills.length,
      sessions: s3siTicks.map((e) => ({ event: e.event, t: e.t })),
      vs_truth_death: truthDeaths.length
        ? matchTimes(s3siDeaths, truthDeaths, deathTol)
        : null,
      vs_truth_kill: truthKills.length
        ? matchTimes(s3siKills, truthKills, killTol)
        : null,
      vs_scanner_death: resolved
        ? matchTimes(s3siDeaths, resolved.times, deathTol)
        : null,
    },
    gap: {
      special_ready: summary.counts.special_ready ?? 0,
      special_used: summary.counts.special_used ?? 0,
      player_dead: summary.counts.player_dead ?? 0,
      player_alive: summary.counts.player_alive ?? 0,
      objective: summary.counts.objective ?? 0,
      weapon_seen: summary.counts.weapon_seen ?? 0,
      roster: summary.counts.roster ?? 0,
      minimap_roster: summary.counts.minimap_roster ?? 0,
      result: summary.counts.result ?? 0,
      replay_code: summary.counts.replay_code ?? 0,
      kill: summary.counts.kill ?? 0,
    },
  };
}

type Compared = Awaited<ReturnType<typeof compareMatch>>;

const fmt = (n: number | null | undefined, digits = 2): string =>
  n == null || Number.isNaN(n) ? "—" : n.toFixed(digits);

function toMarkdown(results: Compared[]): string {
  const lines: string[] = [];
  lines.push("# Scanner pseudo-labels vs s3si.ts");
  lines.push("");
  lines.push(
    "Generated by `video-analyzer/tools/scanner_label/compare.ts`. All times " +
      "are video seconds. Death matching is one-to-one with a 3.0 s " +
      "tolerance: the scanner stamps the moment the HUD icon drops, while the " +
      "manual truth stamps the death banner, which trails it by 1–3 s, so a " +
      "1 s window measures that offset instead of accuracy. The signed mean Δ " +
      "reports the offset itself.",
  );
  lines.push("");

  lines.push("## 1. Results-screen cross-check (independent oracle)");
  lines.push("");
  lines.push(
    "`player_dead` edges counted from the 1 Hz status matrix vs the death " +
      "column of the results table the scanner itself read.",
  );
  lines.push("");
  lines.push("| match | table slots | exact | mismatches |");
  lines.push("| --- | ---: | ---: | --- |");
  for (const r of results) {
    const check = r.scoreboard_check;
    lines.push(
      `| ${r.match_id} | ${check.comparable ? check.slots : "no table"} | ${
        check.comparable ? check.exact : "—"
      } | ${
        check.mismatches.length
          ? check.mismatches.map((m) =>
            `t${m.team}s${m.slot} ${m.matrix}≠${m.table}`
          ).join(", ")
          : "none"
      } |`,
    );
  }
  lines.push("");

  lines.push("## 2. Self-death timing vs manual truth");
  lines.push("");
  lines.push(
    "`slot_resolution` says how the POV slot was identified: `scoreboard` " +
      "when the results table pinned the roster order, `resolved-by-truth` " +
      "when only a manual anchor can name the slot (an upper bound on " +
      "accuracy, reported so the numbers are not over-claimed). The last two " +
      "columns add a second, independent vote on the slot: the personal " +
      "result screen's special count. That vote can only rule slots out, and " +
      'it is often not decisive — read `no` as "the slot cannot be confirmed", ' +
      "which is why no `self` flag is published when the export has no `pov` " +
      "pointer.",
  );
  lines.push("");
  lines.push(
    "| match | resolution | slot | scanner D | truth D | P | R | F1 | mean Δ | max Δ | mean signed Δ | slot by specials | agrees |",
  );
  lines.push(
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |",
  );
  for (const r of results) {
    const m = r.truth.death_metrics;
    lines.push(
      `| ${r.match_id} | ${r.truth.slot_resolution} | ${
        r.truth.resolved_team == null
          ? "—"
          : `t${r.truth.resolved_team}s${r.truth.resolved_slot}`
      } | ${r.truth.self_deaths ?? "—"} | ${r.truth.deaths || "—"} | ${
        fmt(m?.precision)
      } | ${fmt(m?.recall)} | ${fmt(m?.f1)} | ${fmt(m?.mean_abs_delta_s)} | ${
        fmt(m?.max_abs_delta_s)
      } | ${fmt(m?.mean_delta_s)} | ${
        r.truth.specials_slots.join(", ") || "—"
      } | ${
        r.truth.slot_agrees_with_specials == null
          ? "—"
          : r.truth.slot_agrees_with_specials
          ? "yes"
          : "**no**"
      } |`,
    );
  }
  lines.push("");

  lines.push("## 3. s3si.ts live_next vs the same truth");
  lines.push("");
  lines.push(
    "Run on the same recording with the same clock, so the deltas are " +
      "comparable with section 2.",
  );
  lines.push("");
  lines.push(
    "| match | s3si D | truth D | death P/R/F1 | death mean Δ | s3si K | truth K | kill P/R/F1 |",
  );
  lines.push("| --- | ---: | ---: | --- | ---: | ---: | ---: | --- |");
  for (const r of results) {
    if (!r.s3si.available) {
      lines.push(
        `| ${r.match_id} | no run | ${
          r.truth.deaths || "—"
        } | — | — | — | — | — |`,
      );
      continue;
    }
    const d = r.s3si.vs_truth_death;
    const k = r.s3si.vs_truth_kill;
    lines.push(
      `| ${r.match_id} | ${r.s3si.deaths} | ${r.truth.deaths || "—"} | ${
        d ? `${fmt(d.precision)}/${fmt(d.recall)}/${fmt(d.f1)}` : "—"
      } | ${fmt(d?.mean_abs_delta_s)} | ${r.s3si.kills} | ${
        r.truth.kills || "—"
      } | ${k ? `${fmt(k.precision)}/${fmt(k.recall)}/${fmt(k.f1)}` : "—"} |`,
    );
  }
  lines.push("");

  lines.push("## 4. Capabilities the scanner adds");
  lines.push("");
  lines.push(
    "`specials used (self)` is the falling edge of the top-HUD special glow. " +
      "It is compared with the results table's SP column, the only independent " +
      "count available; a ±1 difference is the noise level seen here.",
  );
  lines.push("");
  lines.push(
    "| match | mode | stage | self (reliable?) | specials used (self / table) | objective samples | weapon changes | results table | replay code |",
  );
  lines.push(
    "| --- | --- | --- | --- | --- | ---: | ---: | --- | --- |",
  );
  for (const r of results) {
    const s = r.scanner;
    const tableSp = r.scanner.self_stats?.s ?? null;
    lines.push(
      `| ${r.match_id} | ${
        [s.mode, s.objective_mode].filter(Boolean).join(" / ") || "?"
      } | ${s.stage_name ?? s.stage_id ?? "?"} | ${s.self_name ?? "?"} ${
        s.self_reliable ? "✓" : "✗"
      } | ${r.truth.self_special_used ?? "—"} / ${
        tableSp ?? "—"
      } | ${s.objective_samples} | ${s.counts.weapon_seen ?? 0} | ${
        s.has_scoreboard ? "yes" : "no"
      } | ${s.replay_code ?? "no"} |`,
    );
  }
  lines.push("");

  lines.push("## 5. Results-table fields read by the scanner");
  lines.push("");
  lines.push(
    "| match | self | K+A | D | SP | turf | winner | scores | truth result |",
  );
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |");
  for (const r of results) {
    const st = r.scanner.self_stats;
    lines.push(
      `| ${r.match_id} | ${st?.name ?? "—"} | ${st?.ka ?? "—"} | ${
        st?.d ?? "—"
      } | ${st?.s ?? "—"} | ${st?.paint ?? "—"} | ${
        r.scanner.winner ?? "—"
      } | ${
        Array.isArray(r.scanner.match_scores)
          ? r.scanner.match_scores.join("-")
          : "—"
      } | ${r.truth.result ? JSON.stringify(r.truth.result) : "—"} |`,
    );
  }
  return lines.join("\n") + "\n";
}

async function main(): Promise<void> {
  const flags = parseFlags(Deno.args);
  const labelsDir = flag(flags, "--labels-dir") ??
    `${REPO}/video-analyzer/pseudo-labels/sendou-scanner`;
  const s3siDir = flag(flags, "--s3si-dir") ??
    `${Deno.env.get("TEMP") ?? "/tmp"}/scanner-lab/s3si`;
  const truthDir = flag(flags, "--truth-dir") ??
    `${REPO}/video-analyzer/eval/truth`;
  const out = flag(flags, "--out") ??
    `${REPO}/video-analyzer/pseudo-labels/comparison.json`;
  const md = flag(flags, "--md") ??
    `${REPO}/video-analyzer/pseudo-labels/COMPARISON.md`;
  const only = flag(flags, "--match")?.split(",").map((s) => s.trim());
  const deathTol = Number(flag(flags, "--death-tolerance") ?? "3.0");
  const killTol = Number(flag(flags, "--kill-tolerance") ?? "3.0");

  const manifest = await readJson<{ matches: MatchSummary[] }>(
    `${labelsDir}/manifest.json`,
  );
  const results: Compared[] = [];
  for (const summary of manifest.matches) {
    if (only && !only.includes(summary.match_id)) continue;
    const labelsPath = `${labelsDir}/${summary.match_id}.jsonl`;
    if (!await exists(labelsPath)) continue;
    const labels = await readJsonl<PseudoLabel>(labelsPath);
    const s3siPath = `${s3siDir}/${summary.match_id}.events.jsonl`;
    const s3si = await exists(s3siPath)
      ? await readJsonl<S3siEvent>(s3siPath)
      : [];
    const truthPath = `${truthDir}/${summary.match_id}.json`;
    const truth = await exists(truthPath)
      ? await readJson<Truth>(truthPath)
      : null;
    results.push(
      compareMatch(summary, labels, s3si, truth, deathTol, killTol),
    );
  }

  const totals = {
    matches: results.length,
    with_truth: results.filter((r) => r.truth.available).length,
    with_s3si: results.filter((r) => r.s3si.available).length,
    scoreboard_slots_checked: results.reduce(
      (a, r) => a + r.scoreboard_check.slots,
      0,
    ),
    scoreboard_slots_exact: results.reduce(
      (a, r) => a + r.scoreboard_check.exact,
      0,
    ),
    self_deaths_scanner: results.reduce(
      (a, r) => a + (r.truth.self_deaths ?? 0),
      0,
    ),
    self_deaths_truth: results.reduce((a, r) => a + r.truth.deaths, 0),
    self_deaths_s3si: results.reduce((a, r) => a + r.s3si.deaths, 0),
    special_used_scanner: results.reduce(
      (a, r) => a + (r.scanner.counts.special_used ?? 0),
      0,
    ),
    objective_samples: results.reduce(
      (a, r) => a + r.scanner.objective_samples,
      0,
    ),
    matches_with_results_table: results.filter((r) => r.scanner.has_scoreboard)
      .length,
    matches_with_mode:
      results.filter((r) => Boolean(r.scanner.mode ?? r.scanner.objective_mode))
        .length,
    matches_with_stage:
      results.filter((r) => Boolean(r.scanner.stage_name ?? r.scanner.stage_id))
        .length,
  };

  const report = {
    generated_at: new Date().toISOString(),
    tolerance_s: { death: deathTol, kill_feed: killTol },
    totals,
    matches: results,
  };
  await Deno.writeTextFile(out, JSON.stringify(report, null, 2) + "\n");
  await Deno.writeTextFile(md, toMarkdown(results));
  console.error(
    `wrote ${out} and ${md} (${results.length} matches, ` +
      `${totals.scoreboard_slots_exact}/${totals.scoreboard_slots_checked} ` +
      `status slots agree with the table)`,
  );
}

if (import.meta.main) await main();
