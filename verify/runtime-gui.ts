import { extname, join, resolve } from "node:path";
import { CdpPage } from "./cdp.ts";
import type { FuzzSummary, RuntimeScenarioResult } from "./types.ts";

const VERIFY_DIR = import.meta.dirname ?? resolve(".");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

function startStaticServer(distDir: string): {
  url: string;
  close: () => Promise<void>;
} {
  let port = 0;
  const server = Deno.serve(
    {
      hostname: "127.0.0.1",
      port: 0,
      onListen: (addr) => {
        port = addr.port;
      },
    },
    async (req) => {
      const pathname = new URL(req.url).pathname;
      const rel = pathname === "/"
        ? "index.html"
        : pathname.replace(/^\/+/, "");
      const filePath = join(distDir, rel);
      try {
        const bytes = await Deno.readFile(filePath);
        return new Response(bytes, {
          headers: {
            "content-type": MIME[extname(filePath)] ??
              "application/octet-stream",
            "cache-control": "no-store",
          },
        });
      } catch {
        return new Response("not found", { status: 404 });
      }
    },
  );
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => server.shutdown(),
  };
}

interface DomInvariantCheck {
  rootHasContent: boolean;
  horizontalOverflowPx: number;
  leakedPlaceholders: string[];
  leakedRawKeys: string[];
  clippedControls: string[];
  bodyTextSample: string;
}

async function checkDomInvariants(page: CdpPage): Promise<DomInvariantCheck> {
  return await page.eval<DomInvariantCheck>(`(() => {
    const root = document.getElementById("root");
    const text = (document.body?.innerText || "").trim();
    const overflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
    const placeholders = Array.from(text.matchAll(/\\{\\{\\s*\\w+\\s*\\}\\}/g)).map((m) => m[0]);
    const rawKeys = Array.from(
      text.matchAll(/\\b(?:live|backend|overview|settings|login|update)\\.[a-zA-Z0-9_]+(?:\\.[a-zA-Z0-9_]+)+\\b/g),
    ).map((m) => m[0]);

    // Detect flex-crushed / overflow:hidden clipped buttons or headings.
    const clipped = [];
    const controls = Array.from(document.querySelectorAll("button, h1, h2, h3"));
    for (const el of controls) {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      let parent = el.parentElement;
      while (parent && parent !== document.body) {
        const ps = getComputedStyle(parent);
        // Stop at the nearest scrollable container: content below the fold inside
        // an auto/scroll pane is reachable by scrolling, not clipped by outer shells.
        if (ps.overflowY === "auto" || ps.overflowY === "scroll") {
          break;
        }
        if (ps.overflowY === "hidden" || ps.overflowY === "clip") {
          const pr = parent.getBoundingClientRect();
          if (
            pr.height > 0 &&
            parent.scrollHeight > parent.clientHeight + 3 &&
            (rect.bottom > pr.bottom + 3 || rect.top < pr.top - 3)
          ) {
            const label = (el.textContent || "").trim().slice(0, 32) || el.tagName.toLowerCase();
            const cls = typeof parent.className === "string" && parent.className.trim()
              ? "." + parent.className.trim().split(/\\s+/).join(".")
              : parent.tagName.toLowerCase();
            clipped.push(
              \`\${el.tagName.toLowerCase()}("\${label}") clipped inside \${cls} (childBottom=\${Math.round(rect.bottom)} > containerBottom=\${Math.round(pr.bottom)}, scrollH=\${parent.scrollHeight} > clientH=\${parent.clientHeight})\`,
            );
            break;
          }
        }
        parent = parent.parentElement;
      }
    }

    return {
      rootHasContent: Boolean(root && root.children.length > 0 && text.length > 20),
      horizontalOverflowPx: overflow,
      leakedPlaceholders: Array.from(new Set(placeholders)),
      leakedRawKeys: Array.from(new Set(rawKeys)),
      clippedControls: Array.from(new Set(clipped)).slice(0, 8),
      bodyTextSample: text.slice(0, 240),
    };
  })()`);
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function runGuiRuntimeVerification(
  targetDir: string,
  screenshotsDir: string,
  browserPath: string,
): Promise<{
  scenarios: RuntimeScenarioResult[];
  fuzz: FuzzSummary | null;
  screenshots: Array<{ name: string; path: string; caption: string }>;
}> {
  const distDir = join(resolve(targetDir), "gui", "dist");
  const scenarios: RuntimeScenarioResult[] = [];
  const screenshots: Array<{ name: string; path: string; caption: string }> =
    [];

  try {
    await Deno.stat(join(distDir, "index.html"));
  } catch {
    scenarios.push({
      id: "gui-dist-missing",
      name: "GUI frontend bundle present",
      featureId: "gui.profiles",
      status: "fail",
      durationMs: 0,
      details:
        `gui/dist/index.html missing at ${distDir}. Run \`cd gui && npm run build:web\` first.`,
      screenshots: [],
      assertions: [{ name: "gui/dist/index.html exists", passed: false }],
    });
    return { scenarios, fuzz: null, screenshots };
  }

  const bridgeSource = await Deno.readTextFile(
    join(VERIFY_DIR, "mygo-bridge.js"),
  );
  const server = startStaticServer(distDir);
  const page = await CdpPage.launch({
    executablePath: browserPath,
    width: 1280,
    height: 860,
  });

  try {
    await page.addInitScript(bridgeSource);
    await page.navigate(server.url);
    await page.waitFor(
      "Boolean(document.querySelector('aside.sidebar'))",
      8000,
      "GUI sidebar mount",
    );
    await new Promise((r) => setTimeout(r, 250));

    // Scenario 1: Profiles Workspace baseline
    {
      const t0 = performance.now();
      const inv = await checkDomInvariants(page);
      const hasProfile = await page.eval<boolean>(
        `document.body.innerText.includes("Main Inkling")`,
      );
      const shotPath = join(screenshotsDir, "01-gui-profiles.png");
      await page.screenshot(shotPath);
      screenshots.push({
        name: "01-gui-profiles.png",
        path: shotPath,
        caption: "MyGo GUI Profiles workspace baseline (zh-CN)",
      });

      const assertions = [
        { name: "Root mounted with content", passed: inv.rootHasContent },
        { name: "Mock profile rendered", passed: hasProfile },
        {
          name: "Zero horizontal overflow",
          passed: inv.horizontalOverflowPx <= 2,
          detail: `overflow=${inv.horizontalOverflowPx}px`,
        },
        {
          name: "No leaked {{placeholder}} or raw i18n keys",
          passed: inv.leakedPlaceholders.length === 0 &&
            inv.leakedRawKeys.length === 0,
        },
        {
          name:
            "Zero clipped buttons or headings inside overflow:hidden containers",
          passed: inv.clippedControls.length === 0,
          detail: inv.clippedControls.join("; "),
        },
        {
          name: "Zero console/page errors",
          passed: page.consoleErrors.length === 0 &&
            page.pageErrors.length === 0,
          detail: [...page.pageErrors, ...page.consoleErrors.map((e) => e.text)]
            .join("; "),
        },
      ];
      scenarios.push({
        id: "gui-profiles-cdp",
        name: "GUI Profiles Workspace (CDP)",
        featureId: "gui.profiles",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Verified initial MyGo React shell render, sidebar, and layout invariants.",
        screenshots: [shotPath],
        assertions,
      });
    }

    // Scenario 1B: Profiles Interactions, Modal Escape, Logs Event, & i18n Sync
    // Exercises every behavior previously powered by product useEffect calls.
    {
      const t0 = performance.now();
      const hasMacClass = await page.eval<boolean>(
        `document.body.classList.contains("platform-macos")`,
      );
      const initLang = await page.eval<string>(
        `document.documentElement.lang`,
      );

      // Switch to Logs tab and emit a real-time log entry via events.logAppended.
      const clickedLogsTab = await page.eval<boolean>(`(() => {
        const tabs = Array.from(document.querySelectorAll("nav.tabs button.tab"));
        if (tabs.length < 3) return false;
        tabs[2].click();
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 150));
      await page.eval(`window.__verifyBridge.emit("log:appended", {
        profileId: "prof-main",
        at: new Date().toISOString(),
        stream: "out",
        text: "uploaded 3 battles cleanly"
      })`);
      await new Promise((r) => setTimeout(r, 150));
      const logVisible = await page.eval<boolean>(
        `document.body.innerText.includes("uploaded 3 battles cleanly")`,
      );

      // Open settings/update dialog, test Escape key close, and test runtime language sync.
      await page.click(".runtime-pill");
      await page.waitFor(
        `Boolean(document.querySelector('[role="dialog"]'))`,
        3000,
        "Update dialog open",
      );
      await page.eval(`window.__verifyBridge.setLanguage("en")`);
      await new Promise((r) => setTimeout(r, 200));
      const enLang = await page.eval<string>(`document.documentElement.lang`);
      const enInv = await checkDomInvariants(page);

      // Dispatch Escape keydown on window to verify modal keyboard dismissal.
      await page.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      await new Promise((r) => setTimeout(r, 150));
      const modalClosed = await page.eval<boolean>(
        `!document.querySelector('[role="dialog"]')`,
      );

      // Trigger login success event and verify auto-dismiss cleanup.
      await page.eval(`window.__verifyBridge.emit("login:state", {
        profileId: "prof-main",
        state: "success",
        message: "登录成功",
        url: "",
        mode: "external"
      })`);
      await new Promise((r) => setTimeout(r, 200));
      const loginDialogShown = await page.eval<boolean>(
        `Boolean(document.querySelector('[role="dialog"]'))`,
      );
      await new Promise((r) => setTimeout(r, 1500));
      const loginDialogAutoCleared = await page.eval<boolean>(
        `!document.querySelector('[role="dialog"]')`,
      );

      const shotPath = join(screenshotsDir, "01b-gui-profiles-logs-en.png");
      await page.screenshot(shotPath);
      screenshots.push({
        name: "01b-gui-profiles-logs-en.png",
        path: shotPath,
        caption: "Profiles workspace: Logs tab with live event & English i18n",
      });

      // Restore zh-CN & Overview tab for subsequent scenarios.
      await page.eval(`window.__verifyBridge.setLanguage("zh-CN")`);
      await page.eval(`(() => {
        const tabs = Array.from(document.querySelectorAll("nav.tabs button.tab"));
        if (tabs[0]) tabs[0].click();
      })()`);
      await new Promise((r) => setTimeout(r, 150));

      const assertions = [
        {
          name: "macOS platform body class applied from appInfo",
          passed: hasMacClass,
        },
        {
          name: "document.documentElement.lang synced (zh-CN -> en-US)",
          passed: initLang === "zh-CN" && enLang === "en-US",
          detail: `init=${initLang}, afterEn=${enLang}`,
        },
        {
          name: "Live log:appended event rendered in Logs tab",
          passed: clickedLogsTab && logVisible,
        },
        {
          name: "Escape key closes open modal dialog",
          passed: modalClosed,
        },
        {
          name: "login:state success modal shows and auto-dismisses",
          passed: loginDialogShown && loginDialogAutoCleared,
          detail:
            `shown=${loginDialogShown}, cleared=${loginDialogAutoCleared}`,
        },
        {
          name: "Zero overflow, clipped controls, or raw keys in English",
          passed: enInv.horizontalOverflowPx <= 2 &&
            enInv.clippedControls.length === 0 &&
            enInv.leakedPlaceholders.length === 0 &&
            enInv.leakedRawKeys.length === 0,
          detail: enInv.clippedControls.join("; "),
        },
        {
          name: "Zero console/page errors",
          passed: page.consoleErrors.length === 0 &&
            page.pageErrors.length === 0,
        },
      ];
      scenarios.push({
        id: "gui-profiles-interactions-cdp",
        name: "GUI Profiles Lifecycle, Modal Escape, Logs & i18n Sync (CDP)",
        featureId: "gui.profiles",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Verified platform body class, lang sync, live log streaming, modal Escape dismissal, and login auto-clear.",
        screenshots: [shotPath],
        assertions,
      });
    }

    // Check if Live Overlay workspace exists on this branch (e.g., PR #122).
    const hasLiveEntry = await page.eval<boolean>(
      `Boolean(document.querySelector(".live-entry"))`,
    );

    if (!hasLiveEntry) {
      return { scenarios, fuzz: null, screenshots };
    }

    // Scenario 2: Live Workspace entry, preflight & missing-ffmpeg banner
    {
      const t0 = performance.now();
      await page.click(".live-entry");
      await page.waitFor(
        "Boolean(document.querySelector('.live-stat-grid') && document.querySelector('.live-config'))",
        5000,
        "LivePage mount",
      );
      await new Promise((r) => setTimeout(r, 250));

      const inv = await checkDomInvariants(page);
      const hasFfmpegBanner = await page.eval<boolean>(
        `Boolean(document.querySelector(".live-dependency-actions"))`,
      );
      const statCardsCount = await page.eval<number>(
        `document.querySelectorAll(".live-stat-grid .stat-card").length`,
      );
      const heroGeom = await page.eval<{
        clientHeight: number;
        scrollHeight: number;
        h2Inside: boolean;
        actionsInside: boolean;
      }>(`(() => {
        const hero = document.querySelector(".live-hero");
        if (!hero) return { clientHeight: 0, scrollHeight: 0, h2Inside: false, actionsInside: false };
        const hr = hero.getBoundingClientRect();
        const h2 = hero.querySelector("h2");
        const actions = hero.querySelector(".live-hero-actions");
        const h2r = h2 ? h2.getBoundingClientRect() : null;
        const ar = actions ? actions.getBoundingClientRect() : null;
        return {
          clientHeight: hero.clientHeight,
          scrollHeight: hero.scrollHeight,
          h2Inside: Boolean(h2r && h2r.height > 8 && h2r.bottom <= hr.bottom + 2),
          actionsInside: Boolean(ar && ar.height > 16 && ar.bottom <= hr.bottom + 2),
        };
      })()`);
      const shotPath = join(screenshotsDir, "02-live-preflight-zh.png");
      await page.screenshot(shotPath);
      screenshots.push({
        name: "02-live-preflight-zh.png",
        path: shotPath,
        caption:
          "Live Overlay workspace: preflight & missing-ffmpeg banner (zh-CN)",
      });

      const assertions = [
        { name: "Live workspace mounted via sidebar entry", passed: true },
        {
          name:
            "Live hero not flex-crushed (height >= 80px, h2 & actions visible)",
          passed: heroGeom.clientHeight >= 80 &&
            heroGeom.h2Inside &&
            heroGeom.actionsInside,
          detail: JSON.stringify(heroGeom),
        },
        {
          name: "8 live stat cards rendered",
          passed: statCardsCount === 8,
          detail: `count=${statCardsCount}`,
        },
        {
          name: "Missing-ffmpeg one-click download banner visible",
          passed: hasFfmpegBanner,
        },
        {
          name: "Zero horizontal overflow",
          passed: inv.horizontalOverflowPx <= 2,
          detail: `overflow=${inv.horizontalOverflowPx}px`,
        },
        {
          name: "No leaked placeholders or raw i18n keys",
          passed: inv.leakedPlaceholders.length === 0 &&
            inv.leakedRawKeys.length === 0,
          detail: [...inv.leakedPlaceholders, ...inv.leakedRawKeys].join(", "),
        },
        {
          name:
            "Zero clipped buttons or headings inside overflow:hidden containers",
          passed: inv.clippedControls.length === 0,
          detail: inv.clippedControls.join("; "),
        },
        {
          name: "Zero console/page errors",
          passed: page.consoleErrors.length === 0 &&
            page.pageErrors.length === 0,
        },
      ];
      scenarios.push({
        id: "gui-live-preflight-cdp",
        name: "Live Workspace Entry, Preflight & FFmpeg Banner (CDP)",
        featureId: "gui.live-workspace",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Clicked sidebar live entry and verified preflight diagnostics and missing-ffmpeg banner.",
        screenshots: [shotPath],
        assertions,
      });
    }

    // Scenario 3: Mode switching (live -> file), port edit, debounced SaveLiveSettings
    {
      const t0 = performance.now();
      await page.eval(`window.__verifyBridge.clearCalls()`);
      // Click the 2nd segment button ("file" / 录像回放).
      const clickedFile = await page.eval<boolean>(`(() => {
        const btns = Array.from(document.querySelectorAll(".live-segment button.segment"));
        if (btns.length < 2) return false;
        btns[1].click();
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 150));

      const hasFileInput = await page.eval<boolean>(
        `Boolean(document.querySelector('input[placeholder*="battle.mkv"]'))`,
      );

      // Update port draft input from 8765 -> 8799.
      await page.eval(`(() => {
        const input = document.querySelector('input[inputmode="numeric"]');
        if (!input) return;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "8799");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        input.blur();
      })()`);

      // Wait past the 400ms debounce window.
      await new Promise((r) => setTimeout(r, 600));

      const saveCall = await page.eval<
        { sourceKind?: string; port?: number } | null
      >(`(() => {
        const calls = window.__verifyBridge.getCalls().filter((c) => c.method === "S3SI.SaveLiveSettings");
        return calls.length ? calls[calls.length - 1].args[0] : null;
      })()`);

      const assertions = [
        {
          name: "Switched sourceKind segment to file mode",
          passed: clickedFile && hasFileInput,
        },
        {
          name:
            "Debounced S3SI.SaveLiveSettings persisted sourceKind=file & port=8799",
          passed: saveCall?.sourceKind === "file" && saveCall?.port === 8799,
          detail: JSON.stringify(saveCall),
        },
        {
          name: "Zero console/page errors",
          passed: page.consoleErrors.length === 0 &&
            page.pageErrors.length === 0,
        },
      ];
      scenarios.push({
        id: "gui-live-config-cdp",
        name: "Live Config Form & Debounced Persistence (CDP)",
        featureId: "gui.live-workspace",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Toggled recording replay mode, changed port to 8799, and asserted debounced Go RPC persistence.",
        screenshots: [],
        assertions,
      });
    }

    // Scenario 4: Lifecycle states — preparing (model download progress) -> running (active battle K/D) -> copy OBS URL
    {
      const t0 = performance.now();
      await page.eval(`(() => {
        window.__verifyBridge.setLiveInfo({
          ffmpegPath: "/opt/homebrew/bin/ffmpeg",
          ffmpegVersion: "ffmpeg version 8.0.1",
          ffmpegError: "",
        });
        window.__verifyBridge.setLiveStatus({
          state: "preparing",
          running: true,
          message: "正在准备实时识别",
          error: "",
          progress: { label: "context_mnv3s_512.onnx (2/5)", done: 12671743, total: 25343486 },
        });
        window.__verifyBridge.pushLiveLog("run", "[models] downloading context_mnv3s_512.onnx (12.1 MB / 24.2 MB)");
      })()`);
      await new Promise((r) => setTimeout(r, 250));

      const prepShot = join(screenshotsDir, "03-live-preparing.png");
      await page.screenshot(prepShot);
      screenshots.push({
        name: "03-live-preparing.png",
        path: prepShot,
        caption:
          "Live Overlay workspace: preparing state with model download progress bar",
      });

      const hasPrepText = await page.eval<boolean>(
        `document.body.innerText.includes("context_mnv3s_512.onnx")`,
      );
      const modelsCardNotStaleZero = await page.eval<boolean>(`(() => {
        const checks = Array.from(document.querySelectorAll(".live-checks .live-check, .live-checks > *"));
        const text = checks.map((el) => el.innerText).join(" | ");
        return !text.includes("0 B / 24.2 MB");
      })()`);

      // Transition to running with live Splatoon 3 battle telemetry.
      await page.eval(`(() => {
        window.__verifyBridge.setLiveInfo({
          modelsReady: true,
          modelsBytes: 25343486,
          modelsTotal: 25343486,
        });
        window.__verifyBridge.setLiveStatus({
          state: "running",
          running: true,
          message: "",
          error: "",
          port: 8799,
          url: "http://127.0.0.1:8799/",
          uptimeSeconds: 185,
          clients: 1,
          mode: "file",
          modelsReady: true,
          modelsBytes: 25343486,
          modelsTotal: 25343486,
          progress: null,
          health: {
            active: true,
            error: "",
            battleId: 3,
            kills: 7,
            deaths: 2,
            assists: 1,
            aliveSelf: 3,
            aliveEnemy: 2,
            teamKills: 14,
            teamDeaths: 9,
            battleT: 135,
            timer: 165,
            hasTimer: true,
            fps: 10.0,
            scene: "battle",
            context: "battle",
            hmm: "active",
            confidence: 0.96,
            lagMs: 38,
            processMs: 24,
            droppedFrames: 0,
            layoutX: 0,
            layoutY: 0,
            hasLayout: true,
          },
        });
        window.__verifyBridge.pushLiveLog("out", "OBS overlay: http://127.0.0.1:8799/");
        window.__verifyBridge.pushLiveLog("out", "[battle #3] K/D 7/2 · team 14/9 · lag 38ms");
      })()`);
      await new Promise((r) => setTimeout(r, 250));

      const runShot = join(screenshotsDir, "04-live-running-battle.png");
      await page.screenshot(runShot);
      screenshots.push({
        name: "04-live-running-battle.png",
        path: runShot,
        caption:
          "Live Overlay workspace: running battle telemetry (K/D 7/2, Team 14/9, Alive 3/2)",
      });

      const bodyText = await page.eval<string>(`document.body.innerText`);
      const hasKd = bodyText.includes("7/2");
      const hasTeamKd = bodyText.includes("14/9");
      const hasAlive = bodyText.includes("3 / 2");
      const hasLag = bodyText.includes("38 ms");
      const hasUrl = bodyText.includes("http://127.0.0.1:8799/");

      const inv = await checkDomInvariants(page);

      const assertions = [
        {
          name: "Preparing progress rendered model asset label",
          passed: hasPrepText,
        },
        {
          name:
            "Models preflight card reflects active download progress (not stale 0 B)",
          passed: modelsCardNotStaleZero,
        },
        { name: "Running battle K/D (7/2) rendered", passed: hasKd },
        { name: "Team K/D (14/9) rendered", passed: hasTeamKd },
        { name: "Alive counter (3 / 2) rendered", passed: hasAlive },
        { name: "Lag stat (38 ms) rendered", passed: hasLag },
        { name: "OBS Browser Source URL displayed", passed: hasUrl },
        {
          name: "Zero horizontal overflow & no raw i18n keys",
          passed: inv.horizontalOverflowPx <= 2 &&
            inv.leakedPlaceholders.length === 0 &&
            inv.leakedRawKeys.length === 0,
        },
        {
          name:
            "Zero clipped buttons or headings inside overflow:hidden containers",
          passed: inv.clippedControls.length === 0,
          detail: inv.clippedControls.join("; "),
        },
        {
          name: "Zero console/page errors",
          passed: page.consoleErrors.length === 0 &&
            page.pageErrors.length === 0,
        },
      ];
      scenarios.push({
        id: "gui-live-lifecycle-cdp",
        name: "Live Lifecycle: Preparing -> Running Battle Telemetry (CDP)",
        featureId: "gui.live-workspace",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Simulated preparing progress ticks and active battle telemetry; verified stat cards, OBS URL, and logs.",
        screenshots: [prepShot, runShot],
        assertions,
      });
    }

    // Scenario 5: Reconnecting, Error, and i18n Locales (en + ja)
    {
      const t0 = performance.now();
      await page.eval(`(() => {
        window.__verifyBridge.setLiveStatus({
          state: "error",
          running: false,
          message: "",
          error: "端口 8799 已被占用，请换一个端口",
          health: null,
          clients: 0,
        });
      })()`);
      await new Promise((r) => setTimeout(r, 200));

      // Switch to English and check tb() translation of backend error!
      await page.eval(`window.__verifyBridge.setLanguage("en")`);
      await new Promise((r) => setTimeout(r, 250));
      const enInv = await checkDomInvariants(page);
      const enText = await page.eval<string>(`document.body.innerText`);
      const enTranslatedBackendErr = enText.includes("8799") &&
        !enText.includes("已被占用");
      const enShot = join(screenshotsDir, "05-live-error-en.png");
      await page.screenshot(enShot);
      screenshots.push({
        name: "05-live-error-en.png",
        path: enShot,
        caption:
          "Live Overlay workspace: error state & backend tb() translation in English",
      });

      // Switch to Japanese and verify clean translation + layout!
      await page.eval(`window.__verifyBridge.setLanguage("ja")`);
      await new Promise((r) => setTimeout(r, 250));
      const jaInv = await checkDomInvariants(page);
      const jaText = await page.eval<string>(`document.body.innerText`);
      const jaTranslatedBackendErr = jaText.includes("8799") &&
        !jaText.includes("已被占用");
      const jaShot = join(screenshotsDir, "06-live-error-ja.png");
      await page.screenshot(jaShot);
      screenshots.push({
        name: "06-live-error-ja.png",
        path: jaShot,
        caption:
          "Live Overlay workspace: error state & backend tb() translation in Japanese",
      });

      const assertions = [
        {
          name:
            "English tb() translated Go port-busy error without leaking Chinese",
          passed: enTranslatedBackendErr,
        },
        {
          name:
            "Japanese tb() translated Go port-busy error without leaking Chinese",
          passed: jaTranslatedBackendErr,
        },
        {
          name: "No leaked {{placeholders}} or raw keys in en/ja",
          passed: enInv.leakedPlaceholders.length === 0 &&
            enInv.leakedRawKeys.length === 0 &&
            jaInv.leakedPlaceholders.length === 0 &&
            jaInv.leakedRawKeys.length === 0,
        },
        {
          name: "Zero horizontal overflow in en/ja",
          passed: enInv.horizontalOverflowPx <= 2 &&
            jaInv.horizontalOverflowPx <= 2,
        },
        {
          name:
            "Zero clipped buttons or headings inside overflow:hidden containers (en/ja)",
          passed: enInv.clippedControls.length === 0 &&
            jaInv.clippedControls.length === 0,
          detail: [...enInv.clippedControls, ...jaInv.clippedControls].join(
            "; ",
          ),
        },
        {
          name: "Zero console/page errors",
          passed: page.consoleErrors.length === 0 &&
            page.pageErrors.length === 0,
        },
      ];
      scenarios.push({
        id: "gui-live-i18n-error-cdp",
        name: "Live Error State & Trilingual i18n (en / ja) (CDP)",
        featureId: "gui.live-workspace",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Verified error display and Go->UI tb() error translation in English and Japanese.",
        screenshots: [enShot, jaShot],
        assertions,
      });
    }

    // Scenario 6: Bombadil-inspired Property-Based UI Fuzzing (40 deterministic steps)
    const fuzz = await runPropertyFuzzing(page, 20260122, 40);
    scenarios.push({
      id: "gui-property-fuzz",
      name:
        `Property-Based UI Fuzzing (${fuzz.steps} steps, seed=${fuzz.seed})`,
      featureId: "gui.live-workspace",
      status: fuzz.passed ? "pass" : "fail",
      durationMs: fuzz.durationMs,
      details: fuzz.passed
        ? `Explored ${fuzz.steps} randomized UI + state-event steps across states [${
          fuzz.statesVisited.join(", ")
        }] with zero invariant violations.`
        : `Violations: ${fuzz.invariantViolations.join("; ")}`,
      screenshots: [],
      assertions: [
        {
          name: "Visited all 6 LiveStatus states during fuzzing",
          passed: fuzz.statesVisited.length === 6,
          detail: fuzz.statesVisited.join(", "),
        },
        {
          name: "Zero DOM/layout/i18n invariant violations",
          passed: fuzz.invariantViolations.length === 0,
          detail: fuzz.invariantViolations.join("; "),
        },
        {
          name: "Zero console/page errors during fuzzing",
          passed: fuzz.consoleErrors.length === 0 &&
            fuzz.pageErrors.length === 0,
        },
      ],
    });

    return { scenarios, fuzz, screenshots };
  } finally {
    await page.close();
    await server.close();
  }
}

async function runPropertyFuzzing(
  page: CdpPage,
  seed: number,
  steps: number,
): Promise<FuzzSummary> {
  const start = performance.now();
  const rng = mulberry32(seed);
  page.clearErrors();

  const states = [
    "stopped",
    "preparing",
    "starting",
    "running",
    "reconnecting",
    "error",
  ];
  const locales = ["zh-CN", "en", "ja"];
  const visited = new Set<string>();
  const violations: string[] = [];

  // Ensure every canonical state is visited at least once early in the fuzz sequence.
  for (let step = 0; step < steps; step++) {
    const action = step < states.length ? 0 : Math.floor(rng() * 5);

    if (action === 0) {
      const nextState = step < states.length
        ? states[step]
        : states[Math.floor(rng() * states.length)];
      visited.add(nextState);
      const running = nextState === "preparing" || nextState === "starting" ||
        nextState === "running" || nextState === "reconnecting";
      const health = nextState === "running"
        ? {
          active: rng() > 0.3,
          error: "",
          battleId: 1 + Math.floor(rng() * 5),
          kills: Math.floor(rng() * 20),
          deaths: Math.floor(rng() * 10),
          assists: Math.floor(rng() * 8),
          aliveSelf: 1 + Math.floor(rng() * 4),
          aliveEnemy: 1 + Math.floor(rng() * 4),
          teamKills: Math.floor(rng() * 40),
          teamDeaths: Math.floor(rng() * 30),
          battleT: Math.floor(rng() * 300),
          timer: Math.floor(rng() * 300),
          hasTimer: true,
          fps: 10,
          scene: "battle",
          context: "battle",
          hmm: "active",
          confidence: 0.9,
          lagMs: Math.floor(rng() * 400),
          processMs: Math.floor(rng() * 80),
          droppedFrames: Math.floor(rng() * 3),
          layoutX: 0,
          layoutY: 0,
          hasLayout: true,
        }
        : null;
      const progress = nextState === "preparing"
        ? {
          label: "ffmpeg",
          done: Math.floor(rng() * 10_000_000),
          total: 19_253_088,
        }
        : null;
      const errMsg = nextState === "error" ? "模型下载失败: simulated" : "";
      await page.eval(`window.__verifyBridge.setLiveStatus(${
        JSON.stringify({
          state: nextState,
          running,
          message: nextState === "reconnecting" ? "暂无响应，正在重连" : "",
          error: errMsg,
          health,
          progress,
          clients: nextState === "running" ? Math.floor(rng() * 3) : 0,
        })
      })`);
    } else if (action === 1) {
      // Switch between Profiles view and Live view.
      await page.eval(`(() => {
        const goLive = ${rng() > 0.4};
        const target = goLive
          ? document.querySelector(".live-entry")
          : document.querySelector(".profile-item");
        if (target) target.click();
      })()`);
    } else if (action === 2) {
      // Toggle live / file segment if visible.
      await page.eval(`(() => {
        const btns = Array.from(document.querySelectorAll(".live-segment button.segment"));
        if (btns.length >= 2) btns[${rng() > 0.5 ? 1 : 0}].click();
      })()`);
    } else if (action === 3) {
      // Switch locale.
      const loc = locales[Math.floor(rng() * locales.length)];
      await page.eval(
        `window.__verifyBridge.setLanguage(${JSON.stringify(loc)})`,
      );
    } else {
      // Viewport resize stress (desktop <-> compact) + log burst.
      const compact = rng() > 0.5;
      await page.setViewport(compact ? 980 : 1280, compact ? 720 : 860);
      await page.eval(
        `window.__verifyBridge.pushLiveLog("out", ${
          JSON.stringify(`[fuzz step ${step}] heartbeat`)
        })`,
      );
    }

    await new Promise((r) => setTimeout(r, 35));
    const inv = await checkDomInvariants(page);
    if (!inv.rootHasContent) {
      violations.push(`step ${step}: #root became empty`);
    }
    if (inv.horizontalOverflowPx > 4) {
      violations.push(
        `step ${step}: horizontal overflow ${inv.horizontalOverflowPx}px`,
      );
    }
    if (inv.leakedPlaceholders.length > 0) {
      violations.push(
        `step ${step}: leaked placeholders ${inv.leakedPlaceholders.join(",")}`,
      );
    }
    if (inv.leakedRawKeys.length > 0) {
      violations.push(
        `step ${step}: leaked raw keys ${inv.leakedRawKeys.join(",")}`,
      );
    }
    if (inv.clippedControls.length > 0) {
      violations.push(
        `step ${step}: ${inv.clippedControls[0]}`,
      );
    }
  }

  // Restore standard viewport.
  await page.setViewport(1280, 860);

  return {
    seed,
    steps,
    passed: violations.length === 0 &&
      page.consoleErrors.length === 0 &&
      page.pageErrors.length === 0 &&
      visited.size === states.length,
    consoleErrors: page.consoleErrors.map((e) => `${e.type}: ${e.text}`),
    pageErrors: [...page.pageErrors],
    invariantViolations: violations,
    statesVisited: Array.from(visited).sort(),
    durationMs: Math.round(performance.now() - start),
  };
}
