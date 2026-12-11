import {
  DEFAULT_OVERLAY_CHART_STYLE,
  defaultOverlayLayout,
  MAX_OVERLAY_SCALE,
  MIN_OVERLAY_SCALE,
  normalizeOverlayChartStyle,
  OVERLAY_CHART_STYLES,
  OVERLAY_MODULE_IDS,
  parseOverlayLayout,
  sanitizeOverlayLayout,
} from "./overlay-layout.ts";

Deno.test("default layout has every module at rest", () => {
  const layout = defaultOverlayLayout();
  if (layout.postMatchLingerSec !== 15) {
    throw new Error(`unexpected linger default: ${layout.postMatchLingerSec}`);
  }
  if (layout.chartStyle !== DEFAULT_OVERLAY_CHART_STYLE) {
    throw new Error(`unexpected chart default: ${layout.chartStyle}`);
  }
  if (DEFAULT_OVERLAY_CHART_STYLE !== "advantage") {
    throw new Error("the shipped zero-axis chart must stay the default");
  }
  for (const id of OVERLAY_MODULE_IDS) {
    const mod = layout.modules[id];
    if (!mod) throw new Error(`missing module ${id}`);
    if (mod.x !== 0 || mod.y !== 0 || mod.scale !== 1 || !mod.visible) {
      throw new Error(`unexpected default for ${id}: ${JSON.stringify(mod)}`);
    }
  }
});

Deno.test("chart style keeps both renderers and rejects garbage", () => {
  for (const style of OVERLAY_CHART_STYLES) {
    if (normalizeOverlayChartStyle(style) !== style) {
      throw new Error(`chart style ${style} not preserved`);
    }
    if (sanitizeOverlayLayout({ chartStyle: style }).chartStyle !== style) {
      throw new Error(`sanitize dropped chart style ${style}`);
    }
  }
  for (const input of [undefined, null, "", "bar", 42, {}, ["classic"]]) {
    if (normalizeOverlayChartStyle(input) !== DEFAULT_OVERLAY_CHART_STYLE) {
      throw new Error(`garbage chart style ${String(input)} not defaulted`);
    }
  }
});

Deno.test("sanitize clamps offsets and scale and keeps visibility", () => {
  const layout = sanitizeOverlayLayout({
    version: 1,
    modules: {
      score: { x: -99999, y: 99999, scale: 99, visible: false },
      team: { x: 12.6, y: -8.4, scale: 1.234 },
      victims: { scale: 0.01 },
      // unknown module ids are ignored
      hacker: { x: 100, y: 100, scale: 2 },
    },
  });
  const score = layout.modules.score;
  if (
    score.x !== -1920 || score.y !== 1080 || score.scale !== MAX_OVERLAY_SCALE
  ) {
    throw new Error(`score not clamped: ${JSON.stringify(score)}`);
  }
  if (score.visible) throw new Error("visible=false was dropped");
  const team = layout.modules.team;
  if (team.x !== 13 || team.y !== -8 || team.scale !== 1.23) {
    throw new Error(`team not rounded: ${JSON.stringify(team)}`);
  }
  if (team.visible !== true) {
    throw new Error("visibility should default to true");
  }
  if (layout.modules.victims.scale !== MIN_OVERLAY_SCALE) {
    throw new Error("victims scale not clamped to minimum");
  }
  if ("hacker" in layout.modules) throw new Error("unknown module leaked");
  if (layout.postMatchLingerSec !== 15) {
    throw new Error("missing linger value did not default to 15");
  }
});

Deno.test("sanitize clamps the post-match linger window", () => {
  const cases: Array<[unknown, number]> = [
    [0, 0],
    [12.6, 13],
    [-5, 0],
    [999, 60],
    [undefined, 15],
  ];
  for (const [input, want] of cases) {
    const layout = sanitizeOverlayLayout({ postMatchLingerSec: input });
    if (layout.postMatchLingerSec !== want) {
      throw new Error(
        `linger ${String(input)} -> ${layout.postMatchLingerSec}, want ${want}`,
      );
    }
  }
});

Deno.test("sanitize tolerates garbage and fills missing modules", () => {
  for (const input of [null, "text", 42, [], { modules: null }]) {
    const layout = sanitizeOverlayLayout(input);
    if (Object.keys(layout.modules).length !== OVERLAY_MODULE_IDS.length) {
      throw new Error(`modules incomplete for ${String(input)}`);
    }
  }
  const partial = sanitizeOverlayLayout({ modules: { chart: { x: 5 } } });
  if (partial.modules.chart.x !== 5 || partial.modules.chart.scale !== 1) {
    throw new Error("partial module not merged with defaults");
  }
  if (partial.modules.score.x !== 0) {
    throw new Error("missing module not defaulted");
  }
});

Deno.test("parse falls back to defaults for empty or corrupt files", () => {
  for (const text of [null, "", "{not json", JSON.stringify({ version: 9 })]) {
    const layout = parseOverlayLayout(text);
    if (layout.modules.score.scale !== 1 || !layout.modules.chart.visible) {
      throw new Error(`corrupt layout did not fall back: ${text}`);
    }
  }
  const parsed = parseOverlayLayout(JSON.stringify({
    modules: { multi: { x: -40, y: 90, scale: 1.5, visible: false } },
  }));
  if (
    parsed.modules.multi.x !== -40 || parsed.modules.multi.y !== 90 ||
    parsed.modules.multi.scale !== 1.5 || parsed.modules.multi.visible
  ) {
    throw new Error("valid layout not preserved");
  }
});
