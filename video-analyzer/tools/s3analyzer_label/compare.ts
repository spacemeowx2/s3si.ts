/**
 * Compare s3-analyzer pseudo-labels against the SplatNet 3 truth that
 * `src/ground_truth` synced into `data/ground-truth/truth/`.
 *
 * Only the numeric results screen is compared: kills, deaths, specials and
 * turf inked, per player.  s3-analyzer writes those from the results table,
 * which is language independent; its stage/rule text and its kill feed are
 * not usable on a Simplified-Chinese UI and are reported separately.
 *
 * Usage:
 *   deno run --allow-read --allow-write \
 *     video-analyzer/tools/s3analyzer_label/compare.ts \
 *     --labels video-analyzer/pseudo-labels/s3-analyzer \
 *     --truth data/ground-truth/truth \
 *     --pairs video-analyzer/pseudo-labels/s3-analyzer/pairs.json \
 *     --out video-analyzer/pseudo-labels/s3-analyzer
 */

export type LabelPlayer = {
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

export type LabelSummary = {
  match_id: string;
  video: string;
  outcome: string | null;
  rule: string | null;
  stage_key: string | null;
  scoreboard_s: number | null;
  hud: { kills: number; deaths: number; specials: number };
  self: LabelPlayer | null;
  players: LabelPlayer[];
};

export type TruthPlayer = {
  name: string;
  team: "self" | "enemy";
  is_self: boolean;
  weapon: string;
  kill: number;
  death: number;
  assist: number;
  special: number;
  paint: number;
};

export type Truth = {
  played_at: string;
  rule: string;
  stage: string;
  outcome: string;
  self: {
    kills: number;
    deaths: number;
    assists: number;
    specials: number;
    paint: number;
  };
  teams: TruthPlayer[];
};

type Pairs = Record<string, { truth_played_at: string }>;

const HERE = new URL(".", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1",
);
const REPO = `${HERE}../../..`;

export type FieldName = "kills" | "deaths" | "specials" | "paint";
const FIELDS: FieldName[] = ["kills", "deaths", "specials", "paint"];

const TRUTH_FIELD: Record<FieldName, "kill" | "death" | "special" | "paint"> = {
  kills: "kill",
  deaths: "death",
  specials: "special",
  paint: "paint",
};

export type Row = {
  local: LabelPlayer;
  /** Truth numbers only: player names are deliberately not carried over. */
  truth: Omit<TruthPlayer, "name">;
  values: Record<
    FieldName,
    { local: number | null; truth: number; ok: boolean }
  >;
};

export type Pair = {
  match_id: string;
  truth_played_at: string;
  local_players: number;
  matched: number;
  rows: Row[];
  local_outcome: string | null;
  truth_outcome: string;
  local_stage: string | null;
  truth_stage: string;
  local_rule: string | null;
  truth_rule: string;
  hud: { kills: number; deaths: number; specials: number };
  truth_self: Truth["self"];
};

function parseFlags(args: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (!key.startsWith("--")) throw new Error(`unexpected argument: ${key}`);
    const value = args[i + 1];
    if (value === undefined) throw new Error(`missing value for ${key}`);
    flags.set(key, value);
    i++;
  }
  return flags;
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await Deno.readTextFile(path)) as T;
}

function upper(v: string | null | undefined): string | null {
  return v ? v.trim().toUpperCase() : null;
}

/**
 * Match the two lists on turf inked (an exact per-battle value), falling back
 * to weapon + splat count when two players inked the same amount.
 */
export function pairPlayers(
  local: LabelPlayer[],
  truth: TruthPlayer[],
): Array<[LabelPlayer, TruthPlayer]> {
  const unused = new Set(truth);
  const out: Array<[LabelPlayer, TruthPlayer]> = [];
  for (const p of local) {
    let hit = p.paint === null
      ? undefined
      : [...unused].find((t) => t.paint === p.paint);
    if (!hit) {
      hit = [...unused]
        .filter((t) => t.weapon === p.weapon)
        .sort((a, b) =>
          Math.abs(a.kill - (p.kills ?? 0)) -
            Math.abs(b.kill - (p.kills ?? 0)) ||
          Math.abs(a.death - (p.deaths ?? 0)) -
            Math.abs(b.death - (p.deaths ?? 0))
        )[0];
    }
    if (!hit) continue;
    unused.delete(hit);
    out.push([p, hit]);
  }
  return out;
}

export function comparePair(
  matchId: string,
  truthAt: string,
  labels: LabelSummary,
  truth: Truth,
): Pair {
  const rows: Row[] = pairPlayers(labels.players, truth.teams).map(
    ([local, t]) => {
      const numbers = {
        team: t.team,
        is_self: t.is_self,
        weapon: t.weapon,
        kill: t.kill,
        death: t.death,
        assist: t.assist,
        special: t.special,
        paint: t.paint,
      };
      return {
        local,
        truth: numbers,
        values: Object.fromEntries(
          FIELDS.map((field) => {
            const localValue = local[field];
            const truthValue = numbers[TRUTH_FIELD[field]] as number;
            return [field, {
              local: localValue,
              truth: truthValue,
              ok: localValue === truthValue,
            }];
          }),
        ) as Row["values"],
      };
    },
  );
  return {
    match_id: matchId,
    truth_played_at: truthAt,
    local_players: labels.players.length,
    matched: rows.length,
    rows,
    local_outcome: upper(labels.outcome),
    truth_outcome: upper(truth.outcome) ?? "",
    local_stage: labels.stage_key,
    truth_stage: truth.stage,
    local_rule: labels.rule,
    truth_rule: truth.rule,
    hud: labels.hud,
    truth_self: truth.self,
  };
}

function pct(ok: number, total: number): string {
  return total === 0 ? "—" : `${((ok / total) * 100).toFixed(1)}%`;
}

function cellsOf(pairs: Pair[]): Array<{ field: FieldName; ok: boolean }> {
  return pairs.flatMap((p) =>
    p.rows.flatMap((r) =>
      FIELDS.map((field) => ({ field, ok: r.values[field].ok }))
    )
  );
}

export function renderMarkdown(pairs: Pair[], generatedAt: string): string {
  const lines: string[] = [];
  lines.push("# s3-analyzer 伪标签交叉验证");
  lines.push("");
  lines.push(`生成：${generatedAt}`);
  lines.push("");
  lines.push(
    "比较对象：`s3-analyzer` 结算表读数 vs SplatNet 3 真值（`data/ground-truth/truth/`）。" +
      "只比较数字栏（击杀 / 死亡 / 大招 / 涂地）；文字栏（规则 / 场地 / 击杀流）只记录、不计分。",
  );
  lines.push("");
  lines.push("## 总计");
  lines.push("");
  lines.push("| 字段 | 一致 | 可比 | 准确率 |");
  lines.push("| --- | ---: | ---: | ---: |");
  const cells = cellsOf(pairs);
  for (const field of FIELDS) {
    const ofField = cells.filter((c) => c.field === field);
    const ok = ofField.filter((c) => c.ok).length;
    lines.push(
      `| ${field} | ${ok} | ${ofField.length} | ${pct(ok, ofField.length)} |`,
    );
  }
  const okAll = cells.filter((c) => c.ok).length;
  lines.push(
    `| **全部** | **${okAll}** | **${cells.length}** | **${
      pct(okAll, cells.length)
    }** |`,
  );
  lines.push("");
  lines.push("## 逐局");
  lines.push("");
  lines.push(
    "| 对局 | 玩家 | 结局 | 场地键（s3）/ 真值 | 模式（s3）/ 真值 | HUD 击杀/死亡/大招 |",
  );
  lines.push("| --- | ---: | --- | --- | --- | --- |");
  for (const p of pairs) {
    const outcome = p.local_outcome === p.truth_outcome
      ? `${p.local_outcome}`
      : `${p.local_outcome ?? "—"} / ${p.truth_outcome} ✗`;
    lines.push(
      `| ${p.match_id} | ${p.matched}/${p.local_players} | ${outcome} | ` +
        `${p.local_stage ?? "—"} / ${p.truth_stage} | ` +
        `${p.local_rule ?? "—"} / ${p.truth_rule} | ` +
        `${p.hud.kills}/${p.hud.deaths}/${p.hud.specials}（真值 ${p.truth_self.kills}/${p.truth_self.deaths}/${p.truth_self.specials}） |`,
    );
  }
  lines.push("");
  lines.push(
    "> 场地是 s3 的内部键（`amabi` = 海女美術大学 / Undertow Spillway），能不能读对取决于 UI 语言；" +
      "规则同理。场地和规则都不参与计分，只记录它读到了什么。",
  );
  lines.push("");
  lines.push("## 逐玩家");
  for (const p of pairs) {
    lines.push("");
    lines.push(`### ${p.match_id}`);
    lines.push("");
    lines.push(
      "| 队伍 | 名次 | 击杀 s3/真值 | 死亡 s3/真值 | 大招 s3/真值 | 涂地 s3/真值 |",
    );
    lines.push("| --- | ---: | --- | --- | --- | --- |");
    for (const row of p.rows) {
      const show = (field: FieldName) => {
        const v = row.values[field];
        return v.ok ? `${v.local}` : `**${v.local} / ${v.truth}**`;
      };
      lines.push(
        `| ${row.local.me ? "self*" : row.local.team} | ${row.local.rank} | ` +
          `${show("kills")} | ${show("deaths")} | ${show("specials")} | ${
            show("paint")
          } |`,
      );
    }
  }
  lines.push("");
  lines.push(
    "> `HUD 击杀/死亡/大招` 是分析器在视频里实时数出来的，不是结算表；文字栏能不能用取决于 UI 语言" +
      "（简中下击杀栏/阵亡横幅失效，日文下可用）。表里的数字才是可用标签。`self*` 是分析器自己定位到的本人行。",
  );
  return lines.join("\n") + "\n";
}

async function main(): Promise<void> {
  const flags = parseFlags(Deno.args);
  const labelsDir = flags.get("--labels") ??
    `${REPO}/video-analyzer/pseudo-labels/s3-analyzer`;
  const truthDir = flags.get("--truth") ?? `${REPO}/data/ground-truth/truth`;
  const pairsPath = flags.get("--pairs") ?? `${labelsDir}/pairs.json`;
  const out = flags.get("--out") ?? labelsDir;

  const pairs = await readJson<Pairs>(pairsPath);
  const truthFiles: Truth[] = [];
  for await (const entry of Deno.readDir(truthDir)) {
    if (!entry.isFile || !entry.name.endsWith(".json")) continue;
    truthFiles.push(await readJson<Truth>(`${truthDir}/${entry.name}`));
  }

  const results: Pair[] = [];
  for (const [matchId, { truth_played_at: at }] of Object.entries(pairs)) {
    const truth = truthFiles.find((t) => t.played_at === at);
    if (!truth) throw new Error(`no truth for ${matchId} at ${at}`);
    const labels = await readJson<LabelSummary>(
      `${labelsDir}/${matchId}.summary.json`,
    );
    results.push(comparePair(matchId, at, labels, truth));
  }

  const generatedAt = new Date().toISOString();
  const cells = cellsOf(results);
  const ok = cells.filter((c) => c.ok).length;
  const report = {
    generated_at: generatedAt,
    source: "s3-analyzer",
    fields: FIELDS,
    totals: {
      cells: cells.length,
      ok,
      accuracy: cells.length ? ok / cells.length : null,
    },
    matches: results,
  };
  await Deno.mkdir(out, { recursive: true });
  await Deno.writeTextFile(
    `${out}/comparison.json`,
    JSON.stringify(report, null, 2) + "\n",
  );
  await Deno.writeTextFile(
    `${out}/COMPARISON.md`,
    renderMarkdown(results, generatedAt),
  );
  console.log(
    `s3-analyzer vs truth: ${ok}/${cells.length} cells exact ` +
      `(${pct(ok, cells.length)}) over ${results.length} match(es)`,
  );
}

if (import.meta.main) {
  await main();
}
