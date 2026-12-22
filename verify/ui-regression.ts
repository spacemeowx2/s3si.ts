import { join, resolve } from "node:path";
import { CdpPage, findChromiumBinary } from "./cdp.ts";
import { isUiFile } from "./risk.ts";
import type { CheckStatus, VisualScenario } from "./types.ts";
import { loadFeatureMap, runCmd } from "./worktree.ts";

export interface UiScenarioResult {
  id: string;
  title: string;
  featureId: string;
  status: CheckStatus;
  durationMs: number;
  details: string;
  afterPath?: string;
  beforePath?: string;
  diffPath?: string;
  diffRatio?: number;
  threshold: number;
  caption?: string;
}

export interface UiRegressionReport {
  schemaVersion: number;
  generatedAt: string;
  status: CheckStatus;
  touchesUi: boolean;
  skippedReason?: string;
  changedFiles: string[];
  scenarios: UiScenarioResult[];
  consoleErrors: string[];
  pageErrors: string[];
}

export interface UiRegressionOptions {
  targetDir?: string;
  outDir?: string;
  changedFiles?: string[];
  force?: boolean;
  buildGui?: boolean;
  browserPath?: string;
  baseRef?: string;
  noBase?: boolean;
  captureOnly?: boolean;
}

const GUI_ROOT = "gui";
const FREEZE_EPOCH = 1768000000000; // 2026-01-10T02:26:40Z, stable screenshot clock

const FREEZE_SCRIPT = `(() => {
  const NativeDate = Date;
  const fixed = ${FREEZE_EPOCH};
  class FixedDate extends NativeDate {
    constructor(...args) { if (args.length === 0) super(fixed); else super(...args); }
    static now() { return fixed; }
  }
  Object.setPrototypeOf(FixedDate, NativeDate);
  globalThis.Date = FixedDate;
})();`;

/**
 * The companion page ticks a wall clock *and* decrements the battle countdown
 * every second (`setInterval(tick, 1000)`), so two captures of identical code
 * can differ by one second — a 0.039% pixel diff that surfaces as a false
 * "changed" scenario in the review page. Freezing `Date` alone is not enough:
 * the overlay also polls `/layout.json` every 1.5 s and recomputes a latency
 * badge every 0.5 s. Verification captures therefore stop *every* repeating
 * timer, and pin `performance.now()` because the overlay's multi-kill banner
 * chains kills by monotonically increasing timestamps.
 */
const FREEZE_TIMERS = `(() => {
  // Every repeating timer is decorative in these fixtures: wall clocks,
  // countdowns, latency badges, /layout.json polling. The fixture's last
  // WebSocket message supplies the state instead.
  window.setInterval = function () { return 0; };
  // No frame callbacks: a capture must never race an in-flight animation tick.
  window.requestAnimationFrame = function () { return 0; };
  window.cancelAnimationFrame = function () {};
  const nativeNow = performance.now.bind(performance);
  const startedAt = nativeNow();
  performance.now = function () { return startedAt; };
})();`;

/**
 * Overlay/companion charts draw labels through Canvas2D, and the overlay bitmap
 * (1000x520) is displayed at 448 CSS px, so one canvas pixel is ~0.45 device
 * pixels. Chromium rasterizes glyphs at fractional origins with a per-process
 * subpixel/hinting state; `Y(±3)` lands on 139.5/342.5 in that bitmap, so two
 * separate browser launches could snap the same label one device pixel apart —
 * 910 px of anti-aliasing fringe, measured as a 0.005 % diff and reported as a
 * "changed" scenario for a PR that touched no UI (see PR #152).
 *
 * Verification captures therefore render every Canvas2D glyph at a whole-pixel
 * origin (`geometricPrecision` also disables hinting-driven snapping). The
 * patch is applied to the baseline *and* the PR capture — the baseline is
 * captured with this same harness — so it can never mask a real UI change.
 */
const DETERMINISTIC_CANVAS_TEXT = `(() => {
  const proto = HTMLCanvasElement.prototype;
  const nativeGetContext = proto.getContext;
  const snapshot = (value) => {
    const nativeFill = value.fillText.bind(value);
    const nativeStroke = value.strokeText.bind(value);
    const snap = (n) =>
      typeof n === "number" && isFinite(n) ? Math.round(n) : n;
    try { value.textRendering = "geometricPrecision"; } catch {}
    value.fillText = function (text, x, y, maxWidth) {
      return maxWidth === undefined
        ? nativeFill(text, snap(x), snap(y))
        : nativeFill(text, snap(x), snap(y), maxWidth);
    };
    value.strokeText = function (text, x, y, maxWidth) {
      return maxWidth === undefined
        ? nativeStroke(text, snap(x), snap(y))
        : nativeStroke(text, snap(x), snap(y), maxWidth);
    };
  };
  const seen = new WeakSet();
  proto.getContext = function (type, ...rest) {
    const ctx = nativeGetContext.call(this, type, ...rest);
    // Canvas2D only: WebGL/WebGPU contexts have no fillText to pin.
    if (
      ctx && ctx.canvas && typeof ctx.fillText === "function" &&
      !seen.has(ctx)
    ) {
      seen.add(ctx);
      snapshot(ctx);
    }
    return ctx;
  };
})();`;

const NO_MOTION_CSS = `  *, *::before, *::after {
    animation: none !important;
    transition: none !important;
    caret-color: transparent !important;
    scroll-behavior: auto !important;
  }
  html { scrollbar-width: none; }
  ::-webkit-scrollbar { display: none !important; }
  #cursor, .cursor, [data-cursor] { display: none !important; }
`;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function listChangedFiles(
  targetDir: string,
  baseRef = "origin/main",
): Promise<string[]> {
  const set = new Set<string>();
  const mb = await runCmd("git", ["merge-base", "HEAD", baseRef], targetDir);
  if (mb.ok) {
    const diff = await runCmd(
      "git",
      ["diff", "--name-only", `${mb.stdout.trim()}..HEAD`],
      targetDir,
    );
    if (diff.ok) {
      for (const line of diff.stdout.split("\n")) {
        if (line.trim()) set.add(line.trim());
      }
    }
  }
  const status = await runCmd(
    "git",
    ["status", "--porcelain", "-uall"],
    targetDir,
  );
  if (status.ok) {
    for (const line of status.stdout.split("\n")) {
      const file = line.slice(3).trim();
      if (file) set.add(file);
    }
  }
  return Array.from(set).sort();
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

function startDirServer(dir: string): {
  url: string;
  close: () => Promise<void>;
} {
  let port = 0;
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen: (addr) => {
      port = addr.port;
    },
  }, async (req) => {
    const pathname = new URL(req.url).pathname;
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    try {
      const filePath = join(dir, rel);
      return new Response(await Deno.readFile(filePath), {
        headers: {
          "content-type": MIME[filePath.slice(filePath.lastIndexOf("."))] ??
            "application/octet-stream",
          "cache-control": "no-store",
        },
      });
    } catch {
      return new Response("not found", { status: 404 });
    }
  });
  return { url: `http://127.0.0.1:${port}/`, close: () => server.shutdown() };
}

function startPageServer(
  htmlPath: string,
  pagePath: string,
  wsPath: string,
  messages: unknown[],
  layout?: Record<string, unknown>,
): { url: string; close: () => Promise<void> } {
  let port = 0;
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen: (addr) => {
      port = addr.port;
    },
  }, async (req) => {
    const pathname = new URL(req.url).pathname;
    if (pathname === "/layout.json") {
      // The overlay polls this endpoint, so a variant is captured exactly like
      // a real OBS browser source: no DOM poking, no query-string shortcuts.
      if (!layout) return new Response("not found", { status: 404 });
      return Response.json(layout, {
        headers: { "cache-control": "no-store" },
      });
    }
    if (pathname === wsPath) {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onopen = () => {
        let i = 0;
        const sendNext = () => {
          if (i >= messages.length) return;
          try {
            socket.send(JSON.stringify(messages[i++]));
          } catch {
            return;
          }
          setTimeout(sendNext, 25);
        };
        setTimeout(sendNext, 30);
      };
      return response;
    }
    if (pathname === pagePath || pathname === "/") {
      try {
        return new Response(await Deno.readTextFile(htmlPath), {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      } catch {
        return new Response("not found", { status: 404 });
      }
    }
    return new Response("not found", { status: 404 });
  });
  return {
    url: `http://127.0.0.1:${port}${pagePath}`,
    close: () => server.shutdown(),
  };
}

/** Deterministic live telemetry shared by the overlay and companion fixtures. */
function liveMessages(): unknown[] {
  const states = [
    {
      battle_t: 30,
      kills: 2,
      deaths: 0,
      alive_self: 4,
      alive_enemy: 4,
      team_kills: 3,
      team_deaths: 1,
    },
    {
      battle_t: 40,
      kills: 3,
      deaths: 1,
      alive_self: 3,
      alive_enemy: 3,
      team_kills: 6,
      team_deaths: 3,
    },
    {
      battle_t: 52,
      kills: 4,
      deaths: 1,
      alive_self: 3,
      alive_enemy: 2,
      team_kills: 9,
      team_deaths: 5,
    },
    {
      battle_t: 64,
      kills: 5,
      deaths: 1,
      alive_self: 2,
      alive_enemy: 2,
      team_kills: 11,
      team_deaths: 6,
    },
  ];
  const messages: unknown[] = states.map((state) => ({
    type: "state",
    live: true,
    active: true,
    battle_id: 42,
    lag_ms: 28,
    ...state,
  }));
  for (
    const [t, victim, weapon] of [
      [40, "SquidPro", "Splattershot"],
      [52, "OctoFan", "Aerospray MG"],
      [64, "TakoTail", "Splat Dualies"],
    ] as const
  ) {
    const state = states.find((s) => s.battle_t === t)!;
    messages.push({
      type: "event",
      event: "kill",
      t,
      battle_id: 42,
      victim,
      victim_id: t,
      victim_meaning: weapon,
      ...state,
    });
  }
  return messages;
}

function companionMessages(): unknown[] {
  return [
    {
      type: "state",
      live: true,
      active: true,
      battle_id: 42,
      battle_t: 64,
      kills: 5,
      deaths: 1,
      assists: 2,
      alive_self: 2,
      alive_enemy: 2,
      team_kills: 11,
      team_deaths: 6,
      timer: 118,
      lag_ms: 24,
    },
    ...liveMessages(),
  ];
}

/** Ranked objective telemetry for the FeatureMap objective scenarios. */
const OBJECTIVE_FIXTURE = {
  myRemaining: 34,
  enemyRemaining: 68,
  myLead: 34,
  mode: "tower",
  myPenalty: 12,
};

function withObjective(messages: unknown[]): unknown[] {
  return messages.map((message) => {
    const msg = message as { type?: string; objective?: unknown };
    return msg.type === "state" || msg.type === "event"
      ? { ...msg, objective: OBJECTIVE_FIXTURE }
      : msg;
  });
}

function objectiveLiveMessages(): unknown[] {
  return withObjective(liveMessages());
}

function objectiveCompanionMessages(): unknown[] {
  return [
    ...withObjective(companionMessages()),
    {
      type: "hydrate",
      battle_id: 42,
      victims: [],
      chartPoints: [
        { t: 0, k: 0, d: 0, tk: 0, td: 0 },
        { t: 64, k: 5, d: 1, tk: 11, td: 6 },
      ],
      objectivePoints: [
        { t: 0, myRemaining: 100, enemyRemaining: 100, myLead: 0 },
        { t: 30, myRemaining: 72, enemyRemaining: 100, myLead: 28 },
        { t: 64, myRemaining: 34, enemyRemaining: 68, myLead: 34 },
      ],
    },
  ];
}

interface GuiUpload {
  phase: string;
  target: string;
  current: number;
  total: number;
  percent: number;
  message?: string;
}

const GUI_UPLOADS: Record<string, GuiUpload> = {
  "upload:auth": {
    phase: "auth",
    target: "nintendo",
    current: 0,
    total: 0,
    percent: 0,
  },
  "upload:fetching": {
    phase: "fetching",
    target: "splatnet",
    current: 0,
    total: 0,
    percent: 0,
  },
  "upload:checking": {
    phase: "checking",
    target: "splatnet",
    current: 0,
    total: 0,
    percent: 0,
  },
  "upload:exporting_file": {
    phase: "exporting_file",
    target: "file",
    current: 4,
    total: 12,
    percent: 33,
    message: "2026-01-10T00-00-00.json",
  },
  "upload:uploading_stat_ink": {
    phase: "uploading_stat_ink",
    target: "stat.ink",
    current: 7,
    total: 12,
    percent: 58,
    message: "https://stat.ink/@inkling",
  },
  "upload:uploading_coop": {
    phase: "uploading_coop",
    target: "stat.ink",
    current: 2,
    total: 4,
    percent: 50,
    message: "https://stat.ink/@inkling/salmon",
  },
};

/**
 * `/healthz.health` fixtures for the Live-page screenshots. Each one reproduces
 * a state the old pill got wrong: a freshly bound server with no frame yet, a
 * CPU-starved run (empty queue, no pipeline drops, but a stale picture), and
 * upstream dshow drops counted from ffmpeg's stderr.
 */
function liveHealthFixture(state: string): Record<string, unknown> {
  const base = {
    active: true,
    battleId: 9042,
    kills: 4,
    deaths: 2,
    assists: 1,
    aliveSelf: 3,
    aliveEnemy: 2,
    teamKills: 12,
    teamDeaths: 9,
    battleT: 180,
    timer: 120,
    hasTimer: true,
    fps: 10,
    scene: "battle",
    context: "battle",
    hmm: "battle",
    confidence: 0.93,
    queueDepth: 0,
    queueMs: 0,
    processMs: 42,
    droppedFrames: 0,
    lagMs: 80,
    status: "smooth",
    reason: "",
    frameBudgetMs: 100,
    targetFps: 10,
    fpsActual: 9.8,
    framesTotal: 900,
    lastFrameAgeMs: 90,
    captureDroppedFrames: 0,
    captureDropsRecent: 0,
  };
  switch (state) {
    case "live:lagging":
      return {
        ...base,
        lagMs: 2400,
        processMs: 268,
        fpsActual: 3.7,
        status: "lagging",
        reason: "lag",
      };
    case "live:capture":
      // SpaceI5-950: dshow dropped 1546+12148 frames before the app saw them,
      // so queue_depth and droppedFrames stayed 0.
      return {
        ...base,
        lagMs: 60,
        fpsActual: 3.7,
        captureDroppedFrames: 13694,
        captureDropsRecent: 250,
        status: "dropping",
        reason: "capture",
      };
    case "live:waiting":
      return {
        ...base,
        active: false,
        kills: 0,
        deaths: 0,
        assists: 0,
        battleT: 0,
        timer: 0,
        hasTimer: false,
        scene: "lobby",
        context: "",
        hmm: "",
        confidence: 0,
        processMs: 0,
        lagMs: 0,
        fpsActual: 0,
        framesTotal: 0,
        lastFrameAgeMs: -1,
        status: "waiting",
      };
    default:
      return base;
  }
}

async function applyGuiState(page: CdpPage, state: string): Promise<void> {
  await page.eval(
    `window.__verifyBridge.setProfileRunning("prof-main", false)`,
  );
  await page.eval(`(() => {
    Array.from(document.querySelectorAll(".profile-list .profile-item"))
      .find((el) => (el.textContent || "").includes("Main Inkling"))?.click();
  })()`);
  await sleep(120);

  const upload = GUI_UPLOADS[state];
  if (upload) {
    await page.eval(`(() => {
      Array.from(document.querySelectorAll("nav.tabs button.tab"))
        .find((el) => (el.textContent || "").includes("概览"))?.click();
    })()`);
    await page.eval(
      `window.__verifyBridge.setProfileRunning("prof-main", true)`,
    );
    await page.eval(`window.__verifyBridge.setUploadProgress(${
      JSON.stringify({
        profileId: "prof-main",
        ...upload,
        message: upload.message ?? "",
        active: true,
        updatedAt: "2026-01-10T00:00:00.000Z",
      })
    })`);
    await page.waitFor(
      `Boolean(document.querySelector(".upload-progress"))`,
      5000,
      "upload progress strip",
    );
    return;
  }

  if (state === "history") {
    await page.eval(`(() => {
      Array.from(document.querySelectorAll("nav.tabs button.tab"))
        .find((el) => (el.textContent || "").includes("战绩"))?.click();
    })()`);
    await page.waitFor(
      `Boolean(document.querySelector(".battle-row"))`,
      5000,
      "battle history rows",
    );
    return;
  }

  if (state === "consent:first-run") {
    await page.waitFor(
      `Boolean(document.querySelector(".experience-consent"))`,
      5000,
      "experience program consent",
    );
    return;
  }

  if (state === "live:language") {
    await page.eval(`document.querySelector(".live-entry")?.click()`);
    await page.waitFor(
      `Boolean(document.querySelector(".live-lang-grid"))`,
      5000,
      "game UI language field",
    );
    await page.eval(
      `document.querySelector(".live-lang-grid")?.scrollIntoView({ block: "center" })`,
    );
    await sleep(200);
    return;
  }

  if (
    state === "live:recent" || state === "live:feedback" ||
    state === "live:lagging" || state === "live:capture" ||
    state === "live:waiting" || state === "live:layout"
  ) {
    await page.eval(`window.__verifyBridge.setLiveStatus({
      state: "running",
      running: true,
      url: "http://127.0.0.1:8765/",
      sourceKind: "live",
      source: "OBS Virtual Camera",
      health: ${JSON.stringify(liveHealthFixture(state))}
    })`);
    await page.eval(`document.querySelector(".live-entry")?.click()`);
    if (
      state === "live:lagging" || state === "live:capture" ||
      state === "live:waiting"
    ) {
      // The whole point of these three fixtures: the pill must not be green.
      const tone = state === "live:waiting" ? "tone-run" : "tone-warn";
      await page.waitFor(
        `Boolean(document.querySelector(".live-health-strip .live-health-pill.${tone}"))`,
        5000,
        `${state} health pill`,
      );
      await page.eval(
        `document.querySelector(".live-health-strip")?.scrollIntoView({ block: "center" })`,
      );
      await sleep(200);
      return;
    }
    if (state === "live:layout") {
      await page.waitFor(
        `Boolean(document.querySelector(".live-layout-card"))`,
        5000,
        "overlay layout card",
      );
      await page.eval(
        `document.querySelector(".live-layout-card")?.scrollIntoView({ block: "start" })`,
      );
      await page.eval(
        `document.querySelector(".live-layout-actions button:last-child")?.click()`,
      );
      await page.waitFor(
        `Boolean(document.querySelector(".live-layout-chart-style"))`,
        6000,
        "chart style control",
      );
      await page.eval(
        `document.querySelector(".live-layout-card")?.scrollIntoView({ block: "start" })`,
      );
      await sleep(400);
      return;
    }
    await page.waitFor(
      `Boolean(document.querySelector(".live-recent-card"))`,
      5000,
      "recent matches card",
    );
    await page.eval(
      `document.querySelector(".live-recent-card")?.scrollIntoView({ block: "start" })`,
    );
    await sleep(200);
    if (state === "live:feedback") {
      await page.eval(
        `document.querySelector(".live-recent-feedback")?.click()`,
      );
      await page.waitFor(
        `Boolean(document.querySelector(".feedback-dialog"))`,
        4000,
        "feedback dialog",
      );
      await page.eval(`(() => {
        const set = (el, value) => {
          if (!el) return;
          const proto = el instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, "value");
          if (desc && desc.set) desc.set.call(el, value);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        set(document.querySelector(".feedback-dialog textarea"), "第三个击杀漏算了");
        set(
          document.querySelector('.feedback-vod input[type="url"]'),
          "https://www.bilibili.com/video/BV1xx411c7mD",
        );
        set(document.querySelector(".feedback-time input"), "12:34");
        return true;
      })()`);
      await sleep(250);
    }
    return;
  }

  if (state === "settings:match-data") {
    await page.eval(
      `document.querySelector(".titlebar-actions .icon-btn")?.click()`,
    );
    await page.waitFor(
      `Boolean(document.querySelector(".match-data-settings"))`,
      5000,
      "match data settings",
    );
    await page.eval(
      `document.querySelector(".match-data-settings")?.scrollIntoView({ block: "center" })`,
    );
    await sleep(200);
  }
}

interface CanvasDiff {
  ratio: number;
  differentPixels: number;
  totalPixels: number;
  diffDataUrl: string;
  error?: string;
}

/** Pixel diff runs inside Chromium's canvas, so no PNG codec ships in the repo. */
async function canvasDiff(
  page: CdpPage,
  beforePath: string,
  afterPath: string,
  tolerance: number,
): Promise<CanvasDiff> {
  const before = toBase64(await Deno.readFile(beforePath));
  const after = toBase64(await Deno.readFile(afterPath));
  await page.navigate("about:blank");
  return await page.eval<CanvasDiff>(`(async () => {
    const load = (b64) => new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = "data:image/png;base64," + b64;
    });
    const a = await load(${JSON.stringify(before)});
    const b = await load(${JSON.stringify(after)});
    if (a.naturalWidth !== b.naturalWidth || a.naturalHeight !== b.naturalHeight) {
      return { ratio: 1, differentPixels: 0, totalPixels: 0, diffDataUrl: "",
        error: "dimensions " + a.naturalWidth + "x" + a.naturalHeight + " vs " + b.naturalWidth + "x" + b.naturalHeight };
    }
    const w = a.naturalWidth, h = a.naturalHeight;
    const read = (img) => {
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, w, h);
    };
    const da = read(a), db = read(b);
    const out = document.createElement("canvas");
    out.width = w; out.height = h;
    const octx = out.getContext("2d");
    const image = octx.createImageData(w, h);
    let different = 0;
    for (let i = 0; i < w * h; i++) {
      const p = i * 4;
      let changed = false;
      for (let c = 0; c < 3; c++) {
        if (Math.abs(da.data[p + c] - db.data[p + c]) > ${tolerance}) changed = true;
      }
      if (changed) {
        different++;
        image.data[p] = 255; image.data[p + 1] = 0; image.data[p + 2] = 170; image.data[p + 3] = 255;
      } else {
        image.data[p] = Math.round(da.data[p] * 0.22);
        image.data[p + 1] = Math.round(da.data[p + 1] * 0.22);
        image.data[p + 2] = Math.round(da.data[p + 2] * 0.22);
        image.data[p + 3] = 255;
      }
    }
    octx.putImageData(image, 0, 0);
    return { ratio: different / (w * h), differentPixels: different, totalPixels: w * h,
      diffDataUrl: out.toDataURL("image/png") };
  })()`);
}

export type BaselineMode =
  | "capture-only"
  | "compare"
  | "new-optional"
  | "missing";

/**
 * Decide what a scenario's baseline means.
 *
 * The old code returned `skip` for every `baseline: "optional"` scenario in
 * the `captureOnly` pass, so a scenario that *does* exist on `origin/main` was
 * never captured there.  The PR comment then rendered an empty
 * `Before (main): —` / `Diff: —` row and called it "diff new".
 *
 * A scenario may only degrade to `new-optional` when the baseline pass really
 * ran and produced no screenshot for it.  `captureOnly` never skips: it tries
 * every scenario and leaves the missing ones to the comparison step.
 */
export function baselineMode(
  scenario: Pick<VisualScenario, "baseline">,
  hasBefore: boolean,
  captureOnly: boolean,
): BaselineMode {
  if (captureOnly) return "capture-only";
  if (hasBefore) return "compare";
  return scenario.baseline === "optional" ? "new-optional" : "missing";
}

export type NativeBaselinePlan =
  | "captured"
  | "compare"
  | "new-scenario"
  | "no-native-ui"
  | "missing";

/**
 * Decide what a native scenario's baseline means.
 *
 * Native screenshots come from `TestNativeVisualGate` running in the *base*
 * checkout, so the base ref can only have an image for a state its own code
 * knows.  The base checkout keeps its own FeatureMap for exactly that reason:
 * a scenario this branch adds is a new optional capture, while a scenario the
 * base map *does* list but did not render means the baseline pass itself
 * failed and must stay red instead of silently passing. First launch is
 * renderable without any profile fixture, even on older native checkouts.
 */
export function nativeBaselinePlan(opts: {
  hasBefore: boolean;
  captureOnly: boolean;
  baseNativeUI: boolean;
  baseListsScenario: boolean;
  state?: string;
}): NativeBaselinePlan {
  if (opts.captureOnly) return "captured";
  if (opts.hasBefore) return "compare";
  if (!opts.baseNativeUI) return "no-native-ui";
  if (opts.baseListsScenario || opts.state === "profile:empty") {
    return "missing";
  }
  return "new-scenario";
}

async function compareOrRecord(
  page: CdpPage,
  scenario: VisualScenario,
  afterPath: string,
  outDir: string,
  beforeSourcePath: string | undefined,
  threshold: number,
  tolerance: number,
  captureOnly: boolean,
): Promise<
  Pick<
    UiScenarioResult,
    "status" | "details" | "beforePath" | "diffPath" | "diffRatio"
  >
> {
  const hasBefore = beforeSourcePath != null &&
    await fileExists(beforeSourcePath);
  const mode = baselineMode(scenario, hasBefore, captureOnly);
  if (mode === "capture-only") {
    return {
      status: "pass",
      details: "Captured baseline-only screenshot for main-branch comparison",
    };
  }
  if (mode === "new-optional") {
    return {
      status: "pass",
      details: "New UI scenario captured; no origin/main baseline yet",
    };
  }
  if (mode === "missing") {
    return {
      status: "fail",
      details:
        `Missing visual baseline for ${scenario.id}. Run \`deno task verify:ui --update-baseline\` or provide --base-ref.`,
    };
  }
  // `compare` implies the baseline file exists; narrow it for the copy/diff.
  if (!beforeSourcePath) {
    return {
      status: "fail",
      details: `Missing visual baseline file for ${scenario.id}.`,
    };
  }

  const beforeCopy = join(outDir, "screenshots", `${scenario.id}.before.png`);
  await Deno.copyFile(beforeSourcePath, beforeCopy);
  const diff = await canvasDiff(page, beforeSourcePath, afterPath, tolerance);
  if (diff.error) {
    return {
      status: "fail",
      details: `Screenshot dimensions changed: ${diff.error}`,
      beforePath: beforeCopy,
    };
  }
  const diffPath = join(outDir, "screenshots", `${scenario.id}.diff.png`);
  if (diff.diffDataUrl) {
    const raw = Uint8Array.from(
      atob(diff.diffDataUrl.split(",")[1]),
      (c) => c.charCodeAt(0),
    );
    await Deno.writeFile(diffPath, raw);
  }
  const pass = diff.ratio <= threshold;
  return {
    status: pass ? "pass" : "fail",
    details: `Visual diff ${
      (diff.ratio * 100).toFixed(3)
    }% (${diff.differentPixels}/${diff.totalPixels} px) ${
      pass ? "within" : "exceeds"
    } ${(threshold * 100).toFixed(3)}%`,
    beforePath: beforeCopy,
    diffPath,
    diffRatio: diff.ratio,
  };
}

async function buildGuiIfNeeded(
  targetDir: string,
  buildGui: boolean,
): Promise<string | null> {
  const guiDir = join(targetDir, GUI_ROOT);
  try {
    await Deno.stat(join(guiDir, "dist", "index.html"));
    return null;
  } catch {
    // fall through
  }
  if (!buildGui) {
    return `gui/dist/index.html is missing at ${
      join(guiDir, "dist")
    }. Build it or pass --build-gui.`;
  }
  try {
    await Deno.stat(join(guiDir, "node_modules"));
  } catch {
    const install = await runCmd(
      "npm",
      ["ci", "--no-audit", "--no-fund"],
      guiDir,
    );
    if (!install.ok) {
      return `npm ci failed in gui/: ${install.stderr.slice(-1200)}`;
    }
  }
  const build = await runCmd("npm", ["run", "build:web"], guiDir);
  if (!build.ok) {
    return `npm run build:web failed: ${
      (build.stderr || build.stdout).slice(-1200)
    }`;
  }
  return null;
}

async function captureScenario(
  scenario: VisualScenario,
  opts: {
    targetDir: string;
    outDir: string;
    beforeSourcePath?: string;
    browserPath: string;
    guiUrl?: string;
    captureReplay: () => Promise<string>;
    overlayHtml: string;
    companionHtml: string;
    captureOnly: boolean;
    threshold: number;
    tolerance: number;
  },
): Promise<UiScenarioResult> {
  const t0 = performance.now();
  const afterPath = join(
    opts.outDir,
    "screenshots",
    `${scenario.id}.after.png`,
  );
  let server: { url: string; close: () => Promise<void> } | null = null;
  let page: CdpPage | null = null;
  let url = "";

  try {
    if (scenario.kind === "replay") {
      const state = scenario.state;
      if (
        state !== "analyzing" && state !== "complete" && state !== "list-narrow"
      ) {
        throw new Error("Unknown replay capture: " + state);
      }
      const dir = await opts.captureReplay();
      await Deno.mkdir(join(opts.outDir, "screenshots"), { recursive: true });
      await Deno.copyFile(join(dir, `timeline-${state}.png`), afterPath);
      page = await CdpPage.launch({
        executablePath: opts.browserPath,
        ...scenario.viewport,
      });
      const comparison = await compareOrRecord(
        page,
        scenario,
        afterPath,
        opts.outDir,
        opts.beforeSourcePath,
        opts.threshold,
        opts.tolerance,
        opts.captureOnly,
      );
      return {
        id: scenario.id,
        title: scenario.title,
        featureId: scenario.featureId,
        durationMs: Math.round(performance.now() - t0),
        afterPath,
        threshold: opts.threshold,
        caption: scenario.caption,
        ...comparison,
      };
    }
    if (scenario.kind === "gui") {
      if (!opts.guiUrl) throw new Error("GUI bundle is unavailable");
      url = opts.guiUrl;
      if (scenario.state === "consent:first-run") {
        url += `${url.includes("?") ? "&" : "?"}consent=unset`;
      }
    } else if (scenario.kind === "overlay") {
      server = startPageServer(
        join(opts.targetDir, "video-analyzer", "live_next", "overlay.html"),
        "/",
        "/ws",
        scenario.state === "objective"
          ? objectiveLiveMessages()
          : liveMessages(),
        scenario.layout,
      );
      url = server.url;
    } else {
      server = startPageServer(
        join(opts.targetDir, "video-analyzer", "live_next", "companion.html"),
        "/companion",
        "/companion/ws",
        scenario.state === "objective"
          ? objectiveCompanionMessages()
          : companionMessages(),
      );
      url = `${server.url}?t=verify`;
    }

    page = await CdpPage.launch({
      executablePath: opts.browserPath,
      width: scenario.viewport.width,
      height: scenario.viewport.height,
    });
    await page.setViewport(scenario.viewport.width, scenario.viewport.height);
    await page.addInitScript(FREEZE_SCRIPT);
    await page.addInitScript(DETERMINISTIC_CANVAS_TEXT);
    if (scenario.kind !== "gui") {
      await page.addInitScript(FREEZE_TIMERS);
    }
    await page.addInitScript(
      `document.addEventListener("DOMContentLoaded", () => {
        const style = document.createElement("style");
        style.textContent = ${JSON.stringify(NO_MOTION_CSS)};
        document.head.appendChild(style);
      });`,
    );

    if (scenario.kind === "gui") {
      const bridge = await Deno.readTextFile(
        join(import.meta.dirname ?? resolve("."), "mygo-bridge.js"),
      );
      await page.addInitScript(bridge);
      await page.addInitScript(
        `globalThis.__VERIFY_OVERLAY_HTML = ${
          JSON.stringify(opts.overlayHtml)
        };`,
      );
    }

    await page.navigate(url);
    if (scenario.kind === "gui") {
      await page.waitFor(
        "Boolean(document.querySelector('aside.sidebar'))",
        10_000,
        "GUI sidebar mount",
      );
      await applyGuiState(page, scenario.state);
    } else if (scenario.kind === "overlay") {
      await page.waitFor(
        "document.querySelector('#kbox b')?.textContent === '5'",
        6000,
        "overlay K/D fixture",
      );
    } else {
      await page.waitFor(
        "Boolean(document.querySelector('#conn.online'))",
        6000,
        "companion online",
      );
      await page.waitFor(
        "document.querySelector('#kd-k')?.textContent === '5'",
        6000,
        "companion K/D fixture",
      );
    }

    if (scenario.waitFor) {
      await page.waitFor(
        `Boolean(document.querySelector(${JSON.stringify(scenario.waitFor)}))`,
        6000,
        scenario.waitFor,
      );
    }
    if (scenario.kind === "companion" && scenario.state === "objective") {
      await page.eval(`(() => {
        const button = document.querySelector('button[data-view="objective"]');
        if (button && !button.hidden) button.click();
        return true;
      })()`);
      await sleep(250);
    }
    await page.eval(
      "(async () => { await document.fonts.ready; return true; })()",
    );
    if (scenario.kind === "overlay") {
      // The OBS page is transparent; a dark game-like backdrop makes the HUD
      // readable in the visual evidence without changing the page layout.
      await page.eval('document.body.style.background = "#182030"');
    }
    await sleep(scenario.kind === "gui" ? 450 : 750);

    await Deno.mkdir(join(opts.outDir, "screenshots"), { recursive: true });
    await page.screenshot(afterPath);

    const comparison = await compareOrRecord(
      page,
      scenario,
      afterPath,
      opts.outDir,
      opts.beforeSourcePath,
      opts.threshold,
      opts.tolerance,
      opts.captureOnly,
    );

    const runtimeErrors = [...page.consoleErrors, ...page.pageErrors];
    return {
      id: scenario.id,
      title: scenario.title,
      featureId: scenario.featureId,
      status: runtimeErrors.length ? "fail" : comparison.status,
      durationMs: Math.round(performance.now() - t0),
      details: comparison.details +
        (runtimeErrors.length
          ? ` Page errors: ${runtimeErrors.slice(0, 3).join(" | ")}`
          : ""),
      afterPath,
      beforePath: comparison.beforePath,
      diffPath: comparison.diffPath,
      diffRatio: comparison.diffRatio,
      threshold: opts.threshold,
      caption: scenario.caption,
    };
  } catch (err) {
    return {
      id: scenario.id,
      title: scenario.title,
      featureId: scenario.featureId,
      status: "fail",
      durationMs: Math.round(performance.now() - t0),
      details: `Capture failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
      afterPath,
      threshold: opts.threshold,
      caption: scenario.caption,
    };
  } finally {
    await page?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
  }
}

/**
 * Capture a scenario, retrying once when the capture itself failed (CDP launch,
 * websocket fixture or `waitFor` timeout). A *visual* difference is never
 * retried: that is the gate doing its job. The baseline pass used to fail the
 * whole gate when the first browser scenario flaked after a cold `go test`.
 */
async function captureScenarioWithRetry(
  scenario: VisualScenario,
  opts: Parameters<typeof captureScenario>[1],
): Promise<UiScenarioResult> {
  const first = await captureScenario(scenario, opts);
  if (first.status !== "fail" || !first.details.startsWith("Capture failed")) {
    return first;
  }
  return await captureScenario(scenario, opts);
}

/**
 * Copy the current harness code into the base-ref worktree so both passes run
 * the same rules, but keep the base checkout's own `feature-map.json`: the map
 * is data about *that* UI. Overwriting it made the base pass render scenarios
 * its code has never heard of, so a PR that adds a scenario (for example the
 * send-logs dialog) crashed the baseline capture instead of producing a
 * `new-optional` screenshot.
 */
export async function copyVerifySupport(
  targetDir: string,
  workDir: string,
): Promise<void> {
  const sourceDir = join(targetDir, "verify");
  const destDir = join(workDir, "verify");
  await Deno.mkdir(destDir, { recursive: true });
  for await (const entry of Deno.readDir(sourceDir)) {
    if (!entry.isFile || !/\.(?:ts|json|js)$/.test(entry.name)) continue;
    if (entry.name === "feature-map.json") {
      // The base checkout already has its own map; only fill in a missing one
      // (a ref that predates the FeatureMap, where nothing else would run).
      if (await fileExists(join(destDir, entry.name))) continue;
    }
    await Deno.copyFile(
      join(sourceDir, entry.name),
      join(destDir, entry.name),
    );
  }
}

/** What the `origin/main` capture pass could see. */
export interface BaseCapture {
  /** Screenshot dir with `<id>.png` baselines, or null when no base ran. */
  screenshots: string | null;
  /** Whether the base checkout has the native Go UI at all. */
  nativeUI: boolean;
  /** Scenario ids the base checkout's own FeatureMap lists. */
  scenarioIds: Set<string>;
}

async function readBaseScenarioIds(workDir: string): Promise<Set<string>> {
  try {
    const raw = JSON.parse(
      await Deno.readTextFile(join(workDir, "verify", "feature-map.json")),
    ) as { visualGate?: { scenarios?: Array<{ id?: string }> } };
    return new Set(
      (raw.visualGate?.scenarios ?? [])
        .map((scenario) => scenario.id)
        .filter((id): id is string => typeof id === "string"),
    );
  } catch {
    return new Set();
  }
}

/**
 * Capture the current origin/main checkout on this exact machine. This is the
 * cross-platform-safe alternative to committed PNG baselines.
 */
async function captureBaseRef(
  targetDir: string,
  outDir: string,
  baseRef: string,
  scenarios: VisualScenario[],
): Promise<BaseCapture> {
  const unchanged: BaseCapture = {
    screenshots: null,
    nativeUI: false,
    scenarioIds: new Set(),
  };
  const resolved = await runCmd("git", ["rev-parse", baseRef], targetDir);
  if (!resolved.ok) return unchanged;
  const workDir = join(targetDir, "artifacts", "ui-baseline-worktree");
  await runCmd("git", ["worktree", "remove", "--force", workDir], targetDir);
  const add = await runCmd(
    "git",
    ["worktree", "add", "--detach", workDir, resolved.stdout.trim()],
    targetDir,
  );
  if (!add.ok) {
    throw new Error(`git worktree add failed: ${add.stderr.slice(-800)}`);
  }
  const base: BaseCapture = {
    screenshots: null,
    nativeUI: await hasNativeGui(workDir),
    scenarioIds: new Set(),
  };
  try {
    // Read the base checkout's own map *before* the harness copy fills in a
    // missing one: the ids it lists are the states its own code renders.
    base.scenarioIds = await readBaseScenarioIds(workDir);
    await copyVerifySupport(targetDir, workDir);
    const baseOut = join(outDir, "base");
    await Deno.remove(baseOut, { recursive: true }).catch(() => undefined);
    const res = await runCmd("deno", [
      "run",
      "-A",
      join(workDir, "verify", "cli.ts"),
      "ui",
      "--target",
      workDir,
      "--force",
      "--capture-only",
      "--no-base",
      "--build-gui",
      "--ui-out",
      baseOut,
    ], workDir);
    const screenshotsDir = join(baseOut, "screenshots");
    if (!res.ok && !(await fileExists(screenshotsDir))) {
      throw new Error(
        `main-branch screenshot capture failed:\n${
          (res.stderr || res.stdout).slice(-1600)
        }`,
      );
    }
    // Older native checkouts have the empty view but their test driver always
    // seeds a profile. Capture just these missing sizes with the new test file.
    // The base product, FeatureMap and existing captures stay untouched.
    const firstLaunch = scenarios.filter((s) =>
      s.kind === "native" && s.state === "profile:empty" &&
      !base.scenarioIds.has(s.id)
    );
    if (base.nativeUI && firstLaunch.length) {
      const result = await captureNativeScenarios(
        workDir,
        baseOut,
        firstLaunch,
        targetDir,
      );
      if (!result.ok) console.error(result.error);
    }
    for await (const entry of Deno.readDir(screenshotsDir)) {
      if (entry.isFile && entry.name.endsWith(".after.png")) {
        await Deno.copyFile(
          join(screenshotsDir, entry.name),
          join(screenshotsDir, entry.name.replace(/\.after\.png$/, ".png")),
        );
      }
    }
    base.screenshots = screenshotsDir;
    return base;
  } finally {
    await runCmd("git", ["worktree", "remove", "--force", workDir], targetDir);
  }
}

/**
 * A checkout has the native GUI when the Go view shell exists and the React
 * renderer does not. The visual gate captures those screenshots with ui.Tester
 * instead of a web page.
 */
async function hasNativeGui(targetDir: string): Promise<boolean> {
  return await fileExists(join(targetDir, "gui", "ui_app.go")) &&
    !(await fileExists(join(targetDir, "gui", "src", "App.tsx")));
}

/**
 * Render every native visual scenario with go test -run TestNativeVisualGate.
 * The Go side writes <id>.after.png into the screenshots directory; the
 * manifest carries the same ids, states and viewports the FeatureMap lists.
 */
async function captureNativeScenarios(
  targetDir: string,
  outDir: string,
  scenarios: VisualScenario[],
  driverDir?: string,
): Promise<{ ok: boolean; error?: string }> {
  const screenshots = join(outDir, "screenshots");
  await Deno.mkdir(screenshots, { recursive: true });
  const manifest = join(
    outDir,
    driverDir ? "first-launch-scenarios.json" : "native-visual-scenarios.json",
  );
  const flags: string[] = [];
  if (driverDir) {
    const overlay = join(outDir, "first-launch-overlay.json");
    const driver = "gui/ui_visual_gate_test.go";
    await Deno.writeTextFile(
      overlay,
      JSON.stringify({
        Replace: { [join(targetDir, driver)]: join(driverDir, driver) },
      }),
    );
    flags.push(`-overlay=${overlay}`);
  }
  await Deno.writeTextFile(
    manifest,
    JSON.stringify(
      scenarios
        .filter((scenario) => scenario.kind === "native")
        .map((scenario) => ({
          id: scenario.id,
          state: scenario.state,
          width: scenario.viewport.width,
          height: scenario.viewport.height,
          featureId: scenario.featureId,
        })),
      null,
      2,
    ),
  );
  const res = await runCmd(
    "go",
    ["test", ...flags, "-count=1", "-run", "^TestNativeVisualGate$", "./..."],
    join(targetDir, "gui"),
    {
      S3SI_NATIVE_SHOT: screenshots,
      S3SI_NATIVE_GATE: manifest,
      // Keep the native gate hermetic: the Go test pins its resource root to an
      // empty temp dir instead of reading local gui/resources build artifacts.
      S3SI_VISUAL_GATE_ISOLATED: "1",
    },
  );
  if (res.ok) return { ok: true };
  return {
    ok: false,
    error: `native screenshot capture failed: ${
      (res.stderr || res.stdout).slice(-1600)
    }`,
  };
}

export async function runUiRegression(
  options: UiRegressionOptions = {},
): Promise<UiRegressionReport> {
  const targetDir = resolve(options.targetDir ?? ".");
  const outDir = resolve(
    options.outDir ?? join(targetDir, "artifacts", "ui-regression"),
  );
  const featureMap = await loadFeatureMap();
  const gate = featureMap.visualGate;
  if (!gate) {
    return {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      status: "fail",
      touchesUi: false,
      skippedReason: "verify/feature-map.json has no visualGate configuration",
      changedFiles: [],
      scenarios: [],
      consoleErrors: [],
      pageErrors: [],
    };
  }

  const changedFiles = options.changedFiles ??
    await listChangedFiles(targetDir);
  const touchesUi = changedFiles.some((file) => isUiFile(file, featureMap));
  if (!touchesUi && !options.force) {
    return {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      status: "skip",
      touchesUi: false,
      skippedReason:
        "No UI files changed; FeatureMap visual regression gate skipped.",
      changedFiles,
      scenarios: [],
      consoleErrors: [],
      pageErrors: [],
    };
  }

  const browserPath = options.browserPath ?? await findChromiumBinary();
  const captureOnly = options.captureOnly ?? false;
  const nativeUI = await hasNativeGui(targetDir);
  const baseRef = options.baseRef ?? "origin/main";

  let beforeSourceDir: string | undefined;
  let baseNativeUI = false;
  let baseScenarioIds = new Set<string>();
  if (!captureOnly && !options.noBase) {
    try {
      const base = await captureBaseRef(
        targetDir,
        outDir,
        baseRef,
        gate.scenarios,
      );
      beforeSourceDir = base.screenshots ?? undefined;
      baseNativeUI = base.nativeUI;
      baseScenarioIds = base.scenarioIds;
    } catch (err) {
      console.error(
        `warning: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const guiError = nativeUI
    ? null
    : await buildGuiIfNeeded(targetDir, options.buildGui ?? false);
  const overlayHtml = await Deno.readTextFile(
    join(targetDir, "video-analyzer", "live_next", "overlay.html"),
  ).catch(() => "");
  const companionHtml = await Deno.readTextFile(
    join(targetDir, "video-analyzer", "live_next", "companion.html"),
  ).catch(() => "");

  let guiServer: { url: string; close: () => Promise<void> } | null = null;
  if (!guiError) guiServer = startDirServer(join(targetDir, "gui", "dist"));

  let nativeCaptureError: string | undefined;
  if (
    nativeUI && gate.scenarios.some((scenario) => scenario.kind === "native")
  ) {
    const captured = await captureNativeScenarios(
      targetDir,
      outDir,
      gate.scenarios,
    );
    if (!captured.ok) nativeCaptureError = captured.error;
  }

  // A native capture cannot see the WebView. Collect all player states
  // during one real browser journey, never from a previous run on disk.
  let replayDir: string | undefined;
  async function captureReplay() {
    if (replayDir) return replayDir;
    const { runReplaySyncJourney } = await import("./replay-sync-journey.ts");
    const dir = join(outDir, "replay");
    await runReplaySyncJourney(
      join(targetDir, "video-analyzer", "live_next"),
      dir,
      browserPath ?? undefined,
    );
    replayDir = dir;
    return dir;
  }

  const scenarios: UiScenarioResult[] = [];
  try {
    for (const scenario of gate.scenarios) {
      if (scenario.kind === "native") {
        if (!nativeUI) {
          scenarios.push({
            id: scenario.id,
            title: scenario.title,
            featureId: scenario.featureId,
            status: "skip",
            durationMs: 0,
            details:
              "This checkout has the web renderer; no native UI to capture here.",
            threshold: gate.threshold,
            caption: scenario.caption,
          });
          continue;
        }
        if (nativeCaptureError) {
          scenarios.push({
            id: scenario.id,
            title: scenario.title,
            featureId: scenario.featureId,
            status: "fail",
            durationMs: 0,
            details: nativeCaptureError,
            threshold: gate.threshold,
            caption: scenario.caption,
          });
          continue;
        }
        const afterPath = join(
          outDir,
          "screenshots",
          `${scenario.id}.after.png`,
        );
        if (!(await fileExists(afterPath))) {
          scenarios.push({
            id: scenario.id,
            title: scenario.title,
            featureId: scenario.featureId,
            status: "fail",
            durationMs: 0,
            details:
              "The native view test did not write this scenario's screenshot.",
            afterPath,
            threshold: gate.threshold,
            caption: scenario.caption,
          });
          continue;
        }
        const beforePath = beforeSourceDir
          ? join(beforeSourceDir, `${scenario.id}.png`)
          : undefined;
        const hasBefore = beforePath != null &&
          await fileExists(beforePath);
        const plan = nativeBaselinePlan({
          hasBefore,
          captureOnly,
          baseNativeUI,
          baseListsScenario: baseScenarioIds.has(scenario.id),
          state: scenario.state,
        });
        if (plan === "captured") {
          scenarios.push({
            id: scenario.id,
            title: scenario.title,
            featureId: scenario.featureId,
            status: "pass",
            durationMs: 0,
            details: "Captured a native UI screenshot for the baseline.",
            afterPath,
            threshold: gate.threshold,
            caption: scenario.caption,
          });
          continue;
        }
        if (plan === "new-scenario") {
          scenarios.push({
            id: scenario.id,
            title: scenario.title,
            featureId: scenario.featureId,
            status: "pass",
            durationMs: 0,
            details:
              `New native UI scenario captured; ${baseRef} predates it and has no baseline yet.`,
            afterPath,
            threshold: gate.threshold,
            caption: scenario.caption,
          });
          continue;
        }
        if (plan === "no-native-ui") {
          scenarios.push({
            id: scenario.id,
            title: scenario.title,
            featureId: scenario.featureId,
            status: "pass",
            durationMs: 0,
            details:
              `Native UI screenshot captured; ${baseRef} has no native UI to compare with.`,
            afterPath,
            threshold: gate.threshold,
            caption: scenario.caption,
          });
          continue;
        }
        if (plan === "missing") {
          scenarios.push({
            id: scenario.id,
            title: scenario.title,
            featureId: scenario.featureId,
            status: "fail",
            durationMs: 0,
            details:
              `The ${baseRef} baseline capture produced no screenshot for ${scenario.id}.`,
            afterPath,
            threshold: gate.threshold,
            caption: scenario.caption,
          });
          continue;
        }
        if (!browserPath) {
          scenarios.push({
            id: scenario.id,
            title: scenario.title,
            featureId: scenario.featureId,
            status: "warn",
            durationMs: 0,
            details:
              "A native baseline exists, but no Chromium binary is available for the pixel diff.",
            afterPath,
            threshold: gate.threshold,
            caption: scenario.caption,
          });
          continue;
        }
        const page = await CdpPage.launch({
          executablePath: browserPath,
          width: scenario.viewport.width,
          height: scenario.viewport.height,
        });
        try {
          const comparison = await compareOrRecord(
            page,
            scenario,
            afterPath,
            outDir,
            beforePath,
            gate.threshold,
            gate.channelTolerance ?? 12,
            false,
          );
          scenarios.push({
            id: scenario.id,
            title: scenario.title,
            featureId: scenario.featureId,
            status: comparison.status,
            durationMs: 0,
            details: comparison.details,
            afterPath,
            beforePath: comparison.beforePath,
            diffPath: comparison.diffPath,
            diffRatio: comparison.diffRatio,
            threshold: gate.threshold,
            caption: scenario.caption,
          });
        } finally {
          await page.close().catch(() => undefined);
        }
        continue;
      }
      if (!browserPath) {
        scenarios.push({
          id: scenario.id,
          title: scenario.title,
          featureId: scenario.featureId,
          status: "fail",
          durationMs: 0,
          details:
            "No Chromium binary found. Set CHROME_BIN or install Playwright chromium.",
          threshold: gate.threshold,
          caption: scenario.caption,
        });
        continue;
      }
      if (scenario.kind === "gui" && guiError) {
        scenarios.push({
          id: scenario.id,
          title: scenario.title,
          featureId: scenario.featureId,
          status: "fail",
          durationMs: 0,
          details: guiError,
          threshold: gate.threshold,
          caption: scenario.caption,
        });
        continue;
      }
      if (
        (scenario.kind === "overlay" && !overlayHtml) ||
        (scenario.kind === "companion" && !companionHtml)
      ) {
        scenarios.push({
          id: scenario.id,
          title: scenario.title,
          featureId: scenario.featureId,
          status: "fail",
          durationMs: 0,
          details: "UI HTML source file is missing from this checkout.",
          threshold: gate.threshold,
          caption: scenario.caption,
        });
        continue;
      }
      scenarios.push(
        await captureScenarioWithRetry(scenario, {
          captureReplay,
          targetDir,
          outDir,
          beforeSourcePath: beforeSourceDir
            ? join(beforeSourceDir, `${scenario.id}.png`)
            : undefined,
          browserPath: browserPath ?? "",
          guiUrl: guiServer?.url,
          overlayHtml,
          companionHtml,
          captureOnly,
          threshold: gate.threshold,
          tolerance: gate.channelTolerance ?? 12,
        }),
      );
    }
  } finally {
    await guiServer?.close().catch(() => undefined);
  }

  const status: CheckStatus = scenarios.some((s) => s.status === "fail")
    ? "fail"
    : scenarios.every((s) => s.status === "skip")
    ? "skip"
    : "pass";

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    status,
    touchesUi,
    changedFiles,
    scenarios,
    consoleErrors: [],
    pageErrors: [],
  };
}
