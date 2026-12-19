/**
 * Server-side SVG/HTML renderers for the `live_next` verification workbench.
 *
 * The R2 page must work with JavaScript disabled for its *evidence* (the SVG
 * graph, the lanes, the tick buttons and the fuzz result are all in the HTML),
 * while the interaction layer only enriches it:
 *
 *   - `renderStateGraphPanel` draws one SVG from `KERNEL_STATE_GRAPH` and the
 *     baseline diff (added green, removed red, threshold changed amber with
 *     `old -> new`).
 *   - `renderLiveNextWorkbench` expands changed traces into three synchronised
 *     lanes with clickable ticks. When all traces match, it keeps one real
 *     example open with its green verdict.
 *   - `renderFuzzPanel` puts any minimal counterexample at the top, then the
 *     1 000+ stream pass count and the mounted `ab-eval` metrics.
 *
 * No DOM APIs are used here: this module runs in Deno and returns strings.
 */
import type { KernelStateGraph } from "../video-analyzer/live_next/kernel/graph.ts";
import type { KernelEvent } from "../video-analyzer/live_next/replay.ts";
import type {
  LiveNextEvidence,
  LiveNextTraceEvidence,
} from "./live-next-types.ts";
import { escapeHtml, pill } from "./review-shared.ts";

const STATE_COLORS: Record<string, string> = {
  idle: "#64748b",
  live: "#34d399",
  map: "#7dd3fc",
  dead: "#fb7185",
  dead_map: "#f472b6",
  finish: "#fbbf24",
  result: "#a78bfa",
  playfield: "#34d399",
  hidden: "#fbbf24",
  ended: "#64748b",
};

function stateColor(state: string): string {
  return STATE_COLORS[state] ?? "#94a3b8";
}

function num(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return "—";
  return value.toFixed(digits);
}

function clock(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const sign = value < 0 ? "-" : "";
  const absolute = Math.abs(value);
  const minutes = Math.floor(absolute / 60);
  const seconds = absolute - minutes * 60;
  return `${sign}${minutes ? `${minutes}m` : ""}${seconds.toFixed(2)}s`;
}

function shortSha(value: string | null | undefined): string {
  if (!value) return "none";
  return value.slice(0, 12);
}

type Point = { x: number; y: number };

const NODE_POSITIONS: Record<string, Point> = {
  idle: { x: 90, y: 80 },
  live: { x: 250, y: 80 },
  map: { x: 410, y: 80 },
  dead: { x: 570, y: 80 },
  dead_map: { x: 730, y: 80 },
  finish: { x: 890, y: 80 },
  result: { x: 1050, y: 80 },
  __any__: { x: 1210, y: 80 },
  session_closed: { x: 170, y: 220 },
  session_open: { x: 330, y: 220 },
  gate_inactive: { x: 90, y: 360 },
  gate_active: { x: 250, y: 360 },
  episode_open: { x: 410, y: 360 },
  episode_pending: { x: 570, y: 360 },
  enemy_death: { x: 730, y: 360 },
  assist_emitted: { x: 890, y: 360 },
  assist_filtered: { x: 1050, y: 360 },
  assist_deduped: { x: 1210, y: 360 },
  assist_static_hud: { x: 1210, y: 460 },
  assist_weak: { x: 1050, y: 460 },
  feed_empty: { x: 90, y: 560 },
  feed_track: { x: 250, y: 560 },
  feed_confirmed: { x: 410, y: 560 },
  clock_running: { x: 570, y: 560 },
  clock_paused: { x: 730, y: 560 },
  l2_closed: { x: 890, y: 560 },
  l2_open: { x: 1050, y: 560 },
};

const NODE_RADIUS: Record<string, number> = {
  screen: 34,
  session: 32,
  assist: 30,
  feed: 30,
  clock: 30,
  l2: 30,
};

function nodeRadius(machine: string): number {
  return NODE_RADIUS[machine] ?? 30;
}

function trim(a: Point, b: Point, amount: number): { from: Point; to: Point } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy) || 1;
  const ux = dx / length;
  const uy = dy / length;
  return {
    from: { x: a.x + ux * amount, y: a.y + uy * amount },
    to: { x: b.x - ux * amount, y: b.y - uy * amount },
  };
}

/** Deterministic small offset so reciprocal edges do not overlap. */
function edgeOffset(id: string): number {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) % 997;
  return (hash % 2 === 0 ? 1 : -1) * (6 + (hash % 5));
}

function edgePath(from: Point, to: Point, id: string): string {
  if (Math.abs(from.x - to.x) < 1 && Math.abs(from.y - to.y) < 1) {
    // Self loop above the node.
    return `M ${from.x - 14} ${from.y - 26} C ${from.x - 42} ${from.y - 84}, ${
      from.x + 42
    } ${from.y - 84}, ${from.x + 14} ${from.y - 26}`;
  }
  const trimmed = trim(from, to, 36);
  const dx = trimmed.to.x - trimmed.from.x;
  const dy = trimmed.to.y - trimmed.from.y;
  const length = Math.hypot(dx, dy) || 1;
  const nx = -dy / length;
  const ny = dx / length;
  const offset = edgeOffset(id);
  const mx = (trimmed.from.x + trimmed.to.x) / 2 + nx * offset;
  const my = (trimmed.from.y + trimmed.to.y) / 2 + ny * offset;
  return `M ${trimmed.from.x.toFixed(1)} ${trimmed.from.y.toFixed(1)} Q ${
    mx.toFixed(1)
  } ${my.toFixed(1)} ${trimmed.to.x.toFixed(1)} ${trimmed.to.y.toFixed(1)}`;
}

type EdgeRender = {
  id: string;
  machine: string;
  from: string;
  to: string;
  condition: string;
  fromPoint: Point;
  toPoint: Point;
  tone: "added" | "removed" | "changed" | "same";
  label?: string;
};

function edgeRenders(
  current: KernelStateGraph,
  diff: LiveNextEvidence["stateGraph"]["diff"],
): EdgeRender[] {
  const added = new Set(diff.addedEdges.map((change) => change.id));
  const changed = new Map(
    diff.changedEdges.map((change) => [change.id, change]),
  );
  const out: EdgeRender[] = [];
  for (const edge of current.edges) {
    const from = edge.from === "*" ? "__any__" : edge.from;
    const fromPoint = NODE_POSITIONS[from];
    const toPoint = NODE_POSITIONS[edge.to];
    if (!fromPoint || !toPoint) continue;
    const change = changed.get(edge.id);
    const tone: EdgeRender["tone"] = added.has(edge.id)
      ? "added"
      : change
      ? "changed"
      : "same";
    let label: string | undefined;
    if (
      change && change.kind === "threshold-changed" &&
      change.oldValue !== undefined && change.newValue !== undefined
    ) {
      label = `${change.oldValue} → ${change.newValue}${
        edge.threshold ? ` ${edge.threshold.unit}` : ""
      }`;
    }
    out.push({
      id: edge.id,
      machine: edge.machine,
      from,
      to: edge.to,
      condition: edge.condition +
        (edge.threshold
          ? ` (${edge.threshold.name} = ${edge.threshold.value} ${edge.threshold.unit})`
          : ""),
      fromPoint,
      toPoint,
      tone,
      label,
    });
  }
  // Removed edges only exist in the baseline graph.
  for (const change of diff.removedEdges) {
    const edge = change.edge;
    const from = edge.from === "*" ? "__any__" : edge.from;
    const fromPoint = NODE_POSITIONS[from];
    const toPoint = NODE_POSITIONS[edge.to];
    if (!fromPoint || !toPoint) continue;
    out.push({
      id: edge.id,
      machine: edge.machine,
      from,
      to: edge.to,
      condition: edge.condition,
      fromPoint,
      toPoint,
      tone: "removed",
    });
  }
  return out;
}

export function renderStateGraphSvg(
  current: KernelStateGraph,
  diff: LiveNextEvidence["stateGraph"]["diff"],
): string {
  const edges = edgeRenders(current, diff);
  const nodeIds = new Set(current.nodes.map((node) => node.id));
  const edgeSvg = edges.map((edge) => {
    const stroke = edge.tone === "added"
      ? "#34d399"
      : edge.tone === "removed"
      ? "#fb7185"
      : edge.tone === "changed"
      ? "#fbbf24"
      : "#334155";
    const dash = edge.tone === "removed" ? ` stroke-dasharray="6 5"` : "";
    const width = edge.tone === "same" ? 1.2 : 2.4;
    const path = edgePath(edge.fromPoint, edge.toPoint, edge.id);
    const midX = (edge.fromPoint.x + edge.toPoint.x) / 2;
    const midY = (edge.fromPoint.y + edge.toPoint.y) / 2;
    return `<g data-edge="${escapeHtml(edge.id)}" data-tone="${edge.tone}">
      <title>${escapeHtml(`${edge.id}: ${edge.condition}`)}</title>
      <path d="${path}" fill="none" stroke="${stroke}" stroke-width="${width}"${dash} marker-end="url(#arrow-${edge.tone})"/>
      ${
      edge.label
        ? `<rect x="${(midX - 30).toFixed(1)}" y="${
          (midY - 22).toFixed(1)
        }" width="60" height="14" rx="4" fill="#0b0e14" stroke="#fbbf24" stroke-width="0.8"/>
           <text x="${midX.toFixed(1)}" y="${
          (midY - 12).toFixed(1)
        }" text-anchor="middle" font-size="9" fill="#fbbf24">${
          escapeHtml(edge.label)
        }</text>`
        : ""
    }
    </g>`;
  }).join("");

  const nodeSvg = current.nodes.map((node) => {
    const point = NODE_POSITIONS[node.id];
    if (!point) return "";
    const radius = nodeRadius(node.machine);
    const changedNode = diff.addedNodes.some((change) => change.id === node.id);
    return `<g data-node="${escapeHtml(node.id)}" data-machine="${
      escapeHtml(node.machine)
    }">
      <title>${escapeHtml(`${node.machine}: ${node.label}`)}</title>
      <rect x="${point.x - radius}" y="${point.y - 16}" width="${
      radius * 2
    }" height="32" rx="9" fill="#0c111b" stroke="${
      changedNode ? "#34d399" : stateColor(node.id)
    }" stroke-width="${changedNode ? 2.4 : 1.2}"/>
      <text x="${point.x}" y="${
      point.y + 4
    }" text-anchor="middle" font-size="10" fill="#e8eef8">${
      escapeHtml(node.label)
    }</text>
    </g>`;
  }).join("");

  // Legend row uses the pseudo node's position for the "*" source.
  const anyNode = nodeIds.has("__any__")
    ? ""
    : `<g data-node="__any__" data-machine="screen">
      <title>any state</title>
      <rect x="1168" y="64" width="84" height="32" rx="9" fill="#0c111b" stroke="#475569" stroke-width="1.2"/>
      <text x="1210" y="84" text-anchor="middle" font-size="10" fill="#94a3b8">any state</text>
    </g>`;

  return `<svg class="ln-graph" viewBox="0 0 1280 620" role="img" aria-label="Recognition state chart diff">
    <defs>
      ${
    ["added", "removed", "changed", "same"].map((tone) => {
      const color = tone === "added"
        ? "#34d399"
        : tone === "removed"
        ? "#fb7185"
        : tone === "changed"
        ? "#fbbf24"
        : "#334155";
      return `<marker id="arrow-${tone}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="${color}"/></marker>`;
    }).join("")
  }
    </defs>
    ${edgeSvg}
    ${nodeSvg}
    ${anyNode}
  </svg>`;
}

export function renderStateGraphPanel(evidence: LiveNextEvidence): string {
  const { current, baseline, diff } = evidence.stateGraph;
  const summary = diff.summary;
  const baselineNote = baseline
    ? `baseline graph: ${baseline.nodes.length} nodes · ${baseline.edges.length} edges`
    : "baseline graph unavailable for this base ref (the branch predates `kernel/`; thresholds still compare)";
  return `<section class="card ln-panel" data-panel="live-next-state-chart">
  <div class="ln-head">
    <h2>State-chart diff</h2>
    <span class="muted">${baselineNote}</span>
    <span class="spacer"></span>
    <span class="ln-chip ln-chip-add">+${summary.added} new</span>
    <span class="ln-chip ln-chip-del">−${summary.removed} removed</span>
    <span class="ln-chip ln-chip-warn">~${summary.changed} threshold</span>
    <span class="ln-chip">${summary.unchanged} unchanged</span>
  </div>
  <p class="ln-note">Generated from <code>KERNEL_STATE_GRAPH</code> — the same constants the machines use, so this chart cannot drift from the code. Dashed red = edge removed; amber = threshold/hysteresis changed with <code>old → new</code>.</p>
  <div class="ln-scroll">${renderStateGraphSvg(current, diff)}</div>
  <div class="ln-legend">
    <span><i class="ln-line ln-line-add"></i>added</span>
    <span><i class="ln-line ln-line-del"></i>removed</span>
    <span><i class="ln-line ln-line-warn"></i>changed</span>
    <span><i class="ln-line"></i>unchanged</span>
    <span class="muted">${current.thresholds.episodeMaxGapSeconds}s max gap · ${current.thresholds.enemyDeathPairSeconds}s death pairing · ${current.thresholds.episodeDedupeSeconds}s dedupe</span>
  </div>
</section>`;
}

function segments<T extends { t: number }>(
  points: readonly T[],
  t0: number,
  t1: number,
  stateOf: (point: T) => string,
): Array<{ start: number; end: number; state: string }> {
  if (points.length === 0 || !(t1 > t0)) return [];
  const out: Array<{ start: number; end: number; state: string }> = [];
  for (let i = 0; i < points.length; i++) {
    const start = Math.max(t0, points[i].t);
    const end = i + 1 < points.length ? Math.min(t1, points[i + 1].t) : t1;
    if (!(end > start)) continue;
    const state = stateOf(points[i]);
    const last = out[out.length - 1];
    if (last && last.state === state && Math.abs(last.end - start) < 1e-9) {
      last.end = end;
    } else {
      out.push({ start, end, state });
    }
  }
  return out;
}

function lane<T extends { t: number }>(
  points: readonly T[],
  t0: number,
  t1: number,
  stateOf: (point: T) => string,
  label: string,
): string {
  const width = 100 / Math.max(1e-9, t1 - t0);
  return `<div class="ln-lane" aria-label="${escapeHtml(label)}">${
    segments(points, t0, t1, stateOf).map((segment) =>
      `<span class="ln-seg" style="left:${
        ((segment.start - t0) * width).toFixed(3)
      }%;width:${
        ((segment.end - segment.start) * width).toFixed(3)
      }%;background:${stateColor(segment.state)}" title="${
        escapeHtml(
          `${label}: ${segment.state} ${clock(segment.start)} → ${
            clock(segment.end)
          }`,
        )
      }"></span>`
    ).join("")
  }</div>`;
}

function tick(
  kind:
    | "common"
    | "added"
    | "removed"
    | "moved"
    | "input-death"
    | "input-feed"
    | "input-assist"
    | "input-map",
  t: number,
  t0: number,
  t1: number,
  label: string,
  detail: string,
): string {
  const left = ((t - t0) / Math.max(1e-9, t1 - t0)) * 100;
  const symbol = kind === "added"
    ? "+"
    : kind === "removed"
    ? "−"
    : kind === "moved"
    ? "~"
    : kind === "input-death"
    ? "☠"
    : kind === "input-feed"
    ? "▤"
    : kind === "input-assist"
    ? "◎"
    : kind === "input-map"
    ? "◈"
    : "•";
  return `<button type="button" class="ln-tick ln-tick-${kind}" style="left:${
    left.toFixed(3)
  }%" data-tick data-t="${t}" data-kind="${kind}" data-detail="${
    escapeHtml(encodeURIComponent(detail))
  }" title="${escapeHtml(label)}">${symbol}<span class="ln-tick-label">${
    escapeHtml(label)
  }</span></button>`;
}

function eventSummary(event: KernelEvent): string {
  const detail = event.detail
    ? Object.entries(event.detail).map(([key, value]) => `${key}=${value}`)
      .join(
        ", ",
      )
    : "";
  return `${event.type} ${event.key} @ ${clock(event.t)}${
    detail ? ` (${detail})` : ""
  }`;
}

function tickDetail(
  kind: string,
  label: string,
  events: KernelEvent[],
  trace: LiveNextTraceEvidence,
  t: number,
): string {
  const reasons = trace.transitions
    .filter((transition) => Math.abs(transition.t - t) <= 0.3)
    .slice(0, 6)
    .map((transition) =>
      `${transition.machine}: ${transition.from} → ${transition.to} — ${transition.reason}`
    );
  const lines = [
    `${kind.toUpperCase()} tick @ ${clock(t)}: ${label}`,
    ...events.map(eventSummary),
    ...(reasons.length ? ["", "transitions:", ...reasons] : []),
  ];
  return lines.join("\n");
}

function traceTicks(
  trace: LiveNextTraceEvidence,
  t0: number,
  t1: number,
): string {
  const added = [...trace.added];
  const removed = [...trace.removed];
  const movedKeys = new Set(
    trace.moved.map((move) => `${move.type}|${move.key}`),
  );
  const ticks: string[] = [];

  // Sensor-input dots: the signals the kernel saw, independent of state.
  for (const point of trace.input) {
    if (point.death === 1) {
      ticks.push(tick(
        "input-death",
        point.t,
        t0,
        t1,
        `death @ ${clock(point.t)}`,
        `death_banner=1 · hud=${point.hud} · scene=${point.scene}`,
      ));
    }
    if (point.map === 1) {
      ticks.push(tick(
        "input-map",
        point.t,
        t0,
        t1,
        `map @ ${clock(point.t)}`,
        `map_open=1 @ ${clock(point.t)} · scene=${point.scene}`,
      ));
    }
    if (point.feedRows > 0 || point.feedCards > 0) {
      ticks.push(tick(
        "input-feed",
        point.t,
        t0,
        t1,
        `feed @ ${clock(point.t)}`,
        `feed @ ${
          clock(point.t)
        } · rows=${point.feedRows} · cards=${point.feedCards}`,
      ));
    }
    if (point.assists > 0) {
      ticks.push(tick(
        "input-assist",
        point.t,
        t0,
        t1,
        `marker @ ${clock(point.t)}`,
        `assist boxes=${point.assists} · slots=${point.slots}`,
      ));
    }
  }

  const entries: Array<{
    event: KernelEvent;
    kind: "common" | "added" | "moved";
  }> = [];
  for (const event of trace.eventsAll) {
    const key = `${event.type}|${event.key}`;
    const addedIndex = added.findIndex((candidate) =>
      candidate.type === event.type && candidate.key === event.key
    );
    if (addedIndex >= 0) {
      added.splice(addedIndex, 1);
      entries.push({ event, kind: "added" });
      continue;
    }
    entries.push({
      event,
      kind: movedKeys.has(key) ? "moved" : "common",
    });
  }
  for (const entry of entries) {
    const detail = tickDetail(
      entry.kind,
      `${entry.event.type} ${entry.event.key}`,
      [entry.event],
      trace,
      entry.event.t,
    );
    ticks.push(tick(
      entry.kind,
      entry.event.t,
      t0,
      t1,
      `${entry.event.type} @ ${clock(entry.event.t)}`,
      detail,
    ));
  }
  for (const event of removed) {
    const detail = tickDetail(
      "removed",
      `${event.type} ${event.key}`,
      [event],
      trace,
      event.t,
    );
    ticks.push(tick(
      "removed",
      event.t,
      t0,
      t1,
      `− ${event.type} @ ${clock(event.t)}`,
      detail,
    ));
  }
  return ticks.join("");
}

function renderTraceTimeline(trace: LiveNextTraceEvidence): string {
  const times = [
    ...trace.input.map((point) => point.t),
    ...trace.currentTrack.map((point) => point.t),
    ...trace.baselineTrack.map((point) => point.t),
  ];
  const t0 = times.length ? Math.min(...times) : 0;
  const t1 = times.length ? Math.max(...times) : 1;
  const baselineLane = trace.baselineAvailable && trace.baselineTrack.length
    ? lane(
      trace.baselineTrack,
      t0,
      t1,
      (point) => point.screen,
      "baseline screen",
    )
    : `<div class="ln-lane ln-lane-missing"><span class="ln-missing">baseline unavailable</span></div>`;
  return `<div class="ln-timeline" data-timeline data-trace-id="${
    escapeHtml(trace.id)
  }">
    <div class="ln-axis"><span>${clock(t0)}</span><span>${
    clock(t1)
  }</span></div>
    <div class="ln-track">
      <div class="ln-track-label">input signals</div>
      ${
    lane(
      trace.input,
      t0,
      t1,
      (point) => point.scene,
      "scene",
    )
  }
    </div>
    <div class="ln-track">
      <div class="ln-track-label">baseline state</div>
      ${baselineLane}
    </div>
    <div class="ln-track">
      <div class="ln-track-label">PR state</div>
      ${
    lane(
      trace.currentTrack,
      t0,
      t1,
      (point) => point.screen,
      "PR screen",
    )
  }
    </div>
    <div class="ln-track ln-track-events">
      <div class="ln-track-label">events</div>
      <div class="ln-lane ln-event-lane">${traceTicks(trace, t0, t1)}</div>
    </div>
    <div class="ln-detail muted">Click any event tick to see the state transition reason and the event delta.</div>
  </div>`;
}

function minimalStream(frames: unknown[], limit = 10): string {
  const shown = frames.slice(0, limit);
  return `<ol class="ln-minimal">${
    shown.map((raw) => {
      const frame = raw as {
        t?: number;
        screen?: {
          scene?: string;
          active?: boolean;
          map_open?: boolean | null;
          menu?: boolean | null;
        };
        death_banner?: boolean | null;
        enemy?: { slots?: boolean[] | null };
        assists?: unknown[];
        feed?: { rows?: unknown[] };
      };
      const slots = frame.enemy?.slots
        ? frame.enemy.slots.map((alive) => alive ? "A" : "D").join("")
        : "-";
      return `<li><code>t=${num(frame.t ?? 0, 2)}s</code> ${
        escapeHtml(frame.screen?.scene ?? "?")
      } hud=${escapeHtml(String(frame.screen?.active ?? "?"))} death=${
        escapeHtml(String(frame.death_banner))
      } slots=${slots} det=${frame.assists?.length ?? 0} rows=${
        frame.feed?.rows?.length ?? 0
      }</li>`;
    }).join("")
  }${
    frames.length > limit
      ? `<li class="muted">… ${frames.length - limit} more frame(s)</li>`
      : ""
  }</ol>`;
}

export function renderFuzzPanel(evidence: LiveNextEvidence): string {
  const fuzz = evidence.fuzz;
  const failures = fuzz.failures.length > 0
    ? `<div class="ln-failures">${
      fuzz.failures.slice(0, 3).map((failure) =>
        `<article class="ln-failure">
          <div><strong>${escapeHtml(failure.invariant)}</strong> ${
          pill("fail")
        } <code>${escapeHtml(failure.category)}</code></div>
          <p>${escapeHtml(failure.message)}</p>
          <p class="muted">minimal counterexample: ${failure.minimalFrames} frame(s) (from ${failure.originalFrames}) · seed ${failure.seed} · stream ${failure.streamIndex}</p>
          ${minimalStream(failure.minimal as unknown[])}
        </article>`
      ).join("")
    }</div>`
    : `<div class="ln-pass">${
      pill("pass")
    } <strong>${fuzz.passed}/${fuzz.streams}</strong> streams · ${fuzz.frames} frames · ${
      num(fuzz.timing.msPerFrame, 4)
    } ms/frame · ${fuzz.timing.framesPerSecond.toFixed(0)} frames/s</div>`;
  const categories = Object.entries(fuzz.categories).map(([category, stat]) =>
    `<tr><td>${
      escapeHtml(category)
    }</td><td>${stat.streams}</td><td>${stat.frames}</td></tr>`
  ).join("");
  const invariants = evidence.invariants.map((item) =>
    `<li><code>${escapeHtml(item.id)}</code> ${
      pill(item.status)
    } <span class="muted">${escapeHtml(item.detail)}</span></li>`
  ).join("");
  const freshness = evidence.observation;
  const freshnessBlock = `<div class="ln-fresh ln-fresh-${freshness.status}">
    <div><strong>Observation freshness: ${
    escapeHtml(freshness.status)
  }</strong> ${pill(freshness.status === "stale" ? "fail" : "pass")}</div>
    <div class="muted">model recorded ${
    escapeHtml(shortSha(freshness.recordedModelSha256))
  } · active ${escapeHtml(shortSha(freshness.activeModelSha256))} · sensor ${
    escapeHtml(shortSha(freshness.recordedSensorFingerprint))
  } → ${escapeHtml(shortSha(freshness.activeSensorFingerprint))}</div>
    ${
    freshness.reasons.length > 0
      ? `<ul>${
        freshness.reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`)
          .join("")
      }</ul>`
      : ""
  }
  </div>`;
  return `<section class="card ln-panel" data-panel="live-next-fuzz">
  <div class="ln-head">
    <h2>Fuzzing &amp; invariants</h2>
    <span class="muted">deterministic corpus · seed ${fuzz.seed}</span>
    <span class="spacer"></span>
    ${pill(fuzz.failed === 0 ? "pass" : "fail")}
  </div>
  ${failures}
  ${freshnessBlock}
  <div class="ln-grid">
    <div>
      <h3>Property-based streams</h3>
      <table class="ln-table"><thead><tr><th>category</th><th>streams</th><th>frames</th></tr></thead><tbody>${categories}</tbody></table>
      <p class="muted" style="margin-top:8px">Shrinker: on failure the corpus delta-debugs to the shortest reproducing frame sequence; the timeline above is that sequence.</p>
    </div>
    <div>
      <h3>Kernel invariants</h3>
      <ul class="ln-invariants">${invariants}</ul>
    </div>
  </div>
  ${renderAbCard(evidence)}
</section>`;
}

export function renderAbCard(evidence: LiveNextEvidence): string {
  const ab = evidence.ab;
  if (!ab.available) {
    return `<div class="ln-ab ln-ab-empty"><strong>Cross-machine AB</strong> <span class="muted">${
      escapeHtml(ab.note ?? "no ab-eval evidence mounted")
    }</span></div>`;
  }
  const metrics = Object.entries(ab.metrics);
  const value = (key: string): string | undefined => {
    const entry = metrics.find(([name]) => name === key);
    return entry ? String(entry[1]) : undefined;
  };
  const kd = [
    ["kills", "K", "ref_kills", "new_kills", "kills"],
    ["assists", "A", "ref_assists", "new_assists", "assists"],
    ["deaths", "D", "ref_deaths", "new_deaths", "deaths"],
  ].map(([, letter, refKey, newKey, fallback]) => {
    const before = value(refKey);
    const after = value(newKey) ?? value(fallback);
    if (before === undefined && after === undefined) return "";
    return `<tr><td>${letter}</td><td>${escapeHtml(before ?? "—")}</td><td>${
      escapeHtml(after ?? "—")
    }</td></tr>`;
  }).join("");
  const other = metrics.filter(([key]) =>
    !key.startsWith("ref_") && !key.startsWith("new_") &&
    !["kills", "assists", "deaths"].includes(key)
  ).map(([key, metric]) =>
    `<tr><td>${escapeHtml(key)}</td><td colspan="2">${
      escapeHtml(String(metric))
    }</td></tr>`
  ).join("");
  return `<div class="ln-ab">
    <div class="ln-head"><h3>Cross-machine AB evidence</h3><span class="muted">${
    escapeHtml(ab.machine ?? "machine")
  } · head ${escapeHtml((ab.headSha ?? "").slice(0, 12))}</span></div>
    <table class="ln-table"><thead><tr><th></th><th>baseline</th><th>PR</th></tr></thead><tbody>${kd}${other}</tbody></table>
  </div>`;
}

export function renderLiveNextWorkbench(evidence: LiveNextEvidence): string {
  const changedTraces = evidence.traces.filter((trace) => !trace.identical);
  const identical = evidence.traces.filter((trace) => trace.identical);
  const example = changedTraces.length === 0
    ? identical.find((trace) => trace.eventsAll.length > 0) ??
      identical.find((trace) =>
        trace.input.some((p) =>
          p.death === 1 || p.map === 1 || p.feedRows > 0 ||
          p.feedCards > 0 || p.assists > 0
        )
      )
    : undefined;
  const traceHtml =
    changedTraces.map((trace) => traceArticle(trace, true)).join(
      "",
    ) +
    identical.map((trace) => traceArticle(trace, trace === example)).join("");
  return `<div class="ln-workbench" data-panel-group="live-next">
  ${renderStateGraphPanel(evidence)}
  <section class="card ln-panel" data-panel="live-next-trace">
    <div class="ln-head">
      <h2>Trace replay behaviour diff</h2>
      <span class="muted">${changedTraces.length} changed · ${identical.length} identical · baseline ${
    escapeHtml(evidence.baseRef ?? "none")
  } vs this PR</span>
      <span class="spacer"></span>
      <span class="ln-chip ln-chip-add">${changedTraces.length} diff</span>
      <span class="ln-chip">${identical.length} green</span>
    </div>
    <p class="ln-note">The same recorded frames drive the baseline worktree and this PR. Three synchronised lanes: the sensor input, the baseline screen state and the PR screen state; click a tick for the transition reason and event delta.</p>
    ${traceHtml}
  </section>
  ${renderFuzzPanel(evidence)}
</div>`;
}

function traceArticle(trace: LiveNextTraceEvidence, expanded: boolean): string {
  const stats = `<span class="ln-stat">${trace.frames} frames</span>
    <span class="ln-stat">${trace.events.current} events${
    trace.baselineAvailable ? ` / ${trace.events.baseline} baseline` : ""
  }</span>
    <span class="ln-stat">${num(trace.timing.msPerFrame, 4)} ms/frame</span>
    <span class="ln-stat">${trace.stateDivergences} state divergence(s)</span>
    <span class="ln-stat">+${trace.added.length} −${trace.removed.length} ~${trace.moved.length}</span>`;
  if (trace.identical) {
    return `<div class="ln-trace ln-trace-ok" data-trace="${
      escapeHtml(trace.id)
    }">
      <div class="ln-trace-head"><strong>${escapeHtml(trace.id)}</strong> ${
      pill("pass")
    } <span class="ln-green">identical to baseline</span> ${stats}</div>
      ${expanded ? renderTraceTimeline(trace) : ""}
    </div>`;
  }
  return `<article class="ln-trace ln-trace-diff" data-trace="${
    escapeHtml(trace.id)
  }">
    <div class="ln-trace-head"><strong>${escapeHtml(trace.id)}</strong> ${
    pill("warn")
  } <span class="muted">behaviour changed</span> ${stats}</div>
    ${renderTraceTimeline(trace)}
  </article>`;
}

/** One-line summary for the review page narrative. */
export function liveNextSummary(evidence: LiveNextEvidence): string {
  const graph = evidence.stateGraph.diff.summary;
  const changed = evidence.traces.filter((trace) => !trace.identical).length;
  return `live_next: ${
    evidence.kernel.msPerFrame.toFixed(4)
  } ms/frame · graph +${graph.added}/−${graph.removed}/~${graph.changed} · ${changed}/${evidence.traces.length} traces changed · fuzz ${evidence.fuzz.passed}/${evidence.fuzz.streams} pass`;
}

export const LIVE_NEXT_CSS = `
.ln-workbench { display:grid; gap:18px; }
.ln-panel { padding:0; overflow:hidden; }
.ln-head { display:flex; gap:10px; align-items:center; flex-wrap:wrap; padding:14px 16px; border-bottom:1px solid var(--line); background:#0f1521; }
.ln-head h2, .ln-head h3 { margin:0; }
.ln-head .spacer { flex:1; }
.ln-note { margin:10px 16px 0; font-size:12px; color:var(--muted); }
.ln-chip { font-size:10px; font-weight:800; letter-spacing:.04em; padding:2px 8px; border-radius:999px; background:#0e1420; border:1px solid var(--line); }
.ln-chip-add { color:var(--pass); border-color:rgba(52,211,153,.4); }
.ln-chip-del { color:var(--fail); border-color:rgba(251,113,133,.4); }
.ln-chip-warn { color:var(--warn); border-color:rgba(251,191,36,.4); }
.ln-scroll { overflow-x:auto; padding:8px 10px 4px; }
.ln-graph { width:100%; min-width:900px; height:auto; display:block; background:radial-gradient(600px 260px at 30% 0, #101a2c 0, transparent 70%); border-radius:10px; }
.ln-legend { display:flex; gap:14px; flex-wrap:wrap; padding:10px 16px 14px; font-size:11px; color:var(--muted); }
.ln-legend i { display:inline-block; width:18px; height:3px; margin-right:5px; vertical-align:middle; background:#334155; border-radius:2px; }
.ln-legend .ln-line-add { background:var(--pass); }
.ln-legend .ln-line-del { background:var(--fail); }
.ln-legend .ln-line-warn { background:var(--warn); }
.ln-trace { border-top:1px solid var(--line); padding:12px 16px 16px; }
.ln-trace-ok { background:rgba(52,211,153,.05); }
.ln-trace-head { display:flex; gap:8px; align-items:center; flex-wrap:wrap; font-size:12px; }
.ln-stat { color:var(--muted); font-size:11px; }
.ln-green { color:var(--pass); font-weight:700; font-size:11px; }
.ln-timeline { margin-top:10px; border:1px solid var(--line); border-radius:10px; padding:8px 10px; background:#080c14; overflow-x:auto; }
.ln-axis { display:flex; justify-content:space-between; font-size:10px; color:var(--muted); margin:0 0 4px 96px; min-width:520px; }
.ln-track { display:flex; align-items:center; gap:8px; margin:5px 0; min-width:620px; }
.ln-track-label { width:88px; flex:none; text-align:right; font-size:10px; color:var(--muted); text-transform:uppercase; letter-spacing:.06em; }
.ln-lane { position:relative; flex:1; height:14px; background:#0e1420; border-radius:4px; overflow:hidden; }
.ln-lane-missing { display:flex; align-items:center; justify-content:center; }
.ln-missing { font-size:10px; color:var(--muted); }
.ln-seg { position:absolute; top:0; bottom:0; opacity:.9; }
.ln-track-events .ln-event-lane { height:34px; overflow:visible; }
.ln-tick { position:absolute; top:2px; transform:translateX(-50%); width:16px; height:16px; border-radius:50%; border:1px solid #1b2333; background:#1e293b; color:#e8eef8; font-size:9px; line-height:1; cursor:pointer; padding:0; z-index:2; }
.ln-tick-added { background:rgba(52,211,153,.25); border-color:var(--pass); color:var(--pass); }
.ln-tick-removed { background:rgba(251,113,133,.25); border-color:var(--fail); color:var(--fail); }
.ln-tick-moved { background:rgba(251,191,36,.25); border-color:var(--warn); color:var(--warn); }
.ln-tick-input-death, .ln-tick-input-feed, .ln-tick-input-assist, .ln-tick-input-map { width:11px; height:11px; top:19px; font-size:7px; background:#0b0e14; color:#7dd3fc; border-color:#334155; }
.ln-tick-label { display:none; }
.ln-tick:hover .ln-tick-label, .ln-tick[aria-pressed="true"] .ln-tick-label { display:block; position:absolute; left:50%; bottom:20px; transform:translateX(-50%); white-space:nowrap; background:#0b0e14; border:1px solid var(--line); border-radius:4px; padding:2px 6px; font-size:10px; color:var(--text); }
.ln-tick[aria-pressed="true"] { box-shadow:0 0 0 2px #fff; }
.ln-detail { margin-top:8px; min-height:20px; font-size:12px; white-space:pre-wrap; font-family:ui-monospace,monospace; }
.ln-failures { padding:12px 16px 0; display:grid; gap:10px; }
.ln-failure { border:1px solid rgba(251,113,133,.5); background:rgba(251,113,133,.06); border-radius:10px; padding:10px 12px; }
.ln-failure p { margin:4px 0; font-size:12px; }
.ln-minimal { margin:6px 0 0; padding-left:18px; font-size:11px; max-height:180px; overflow:auto; }
.ln-pass { margin:12px 16px 0; padding:10px 12px; border:1px solid rgba(52,211,153,.35); background:rgba(52,211,153,.06); border-radius:10px; font-size:13px; }
.ln-fresh { margin:12px 16px 0; padding:9px 12px; border-radius:10px; border:1px solid var(--line); background:#0c111b; font-size:11px; }
.ln-fresh ul { margin:5px 0 0; padding-left:18px; color:var(--muted); }
.ln-fresh-fresh { border-color:rgba(52,211,153,.4); }
.ln-fresh-stale { border-color:rgba(251,113,133,.55); background:rgba(251,113,133,.06); }
.ln-fresh-unpinned { border-color:rgba(251,191,36,.45); background:rgba(251,191,36,.05); }
.ln-grid { display:grid; grid-template-columns:1fr 1fr; gap:18px; padding:14px 16px 16px; }
@media (max-width:800px) { .ln-grid { grid-template-columns:1fr; } }
.ln-table { width:100%; border-collapse:collapse; font-size:11px; }
.ln-table th, .ln-table td { text-align:left; padding:4px 6px; border-bottom:1px solid #1b2333; }
.ln-table th { color:var(--muted); font-weight:600; }
.ln-invariants { list-style:none; margin:0; padding:0; display:grid; gap:5px; font-size:11px; }
.ln-ab { margin:0 16px 16px; border:1px solid var(--line); border-radius:10px; padding:10px 12px; background:#0c111b; }
.ln-ab-empty { font-size:12px; }
.ln-ab .ln-head { padding:0 0 8px; background:none; border-bottom:1px solid #1b2333; }
`;
