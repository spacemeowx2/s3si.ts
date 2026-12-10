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

  const overlayHtml = await Deno.readTextFile(
    join(resolve(targetDir), "video-analyzer", "live_next", "overlay.html"),
  );

  try {
    await page.addInitScript(bridgeSource);
    // The bridge exposes this to S3SI.LiveOverlayHTML so the layout card can
    // render the real editor locally, without a live server.
    await page.addInitScript(
      `globalThis.__VERIFY_OVERLAY_HTML = ${JSON.stringify(overlayHtml)};`,
    );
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

      // Raw logs are intentionally hidden behind the profile menu now. Open
      // diagnostics, stream one entry, and verify it surfaces there.
      const openedMenu = await page.eval<boolean>(`(() => {
        const more = document.querySelector(".profile-actions .menu-anchor > button");
        if (!more) return false;
        more.click();
        return true;
      })()`);
      await page.waitFor(
        `Boolean(document.querySelector(".menu .menu-item"))`,
        3000,
        "Profile menu open",
      );
      const openedDiagnostics = await page.eval<boolean>(`(() => {
        const item = Array.from(document.querySelectorAll(".menu .menu-item"))
          .find((el) => (el.textContent || "").includes("诊断"));
        if (!item) return false;
        item.click();
        return true;
      })()`);
      await page.waitFor(
        `Boolean(document.querySelector(".diagnostics"))`,
        3000,
        "Diagnostics dialog open",
      );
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
      await page.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      await new Promise((r) => setTimeout(r, 150));
      const diagnosticsClosed = await page.eval<boolean>(
        `!document.querySelector(".diagnostics")`,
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

      const shotPath = join(
        screenshotsDir,
        "01b-gui-profiles-diagnostics-en.png",
      );
      await page.screenshot(shotPath);
      screenshots.push({
        name: "01b-gui-profiles-diagnostics-en.png",
        path: shotPath,
        caption: "Profiles workspace after diagnostics: English i18n",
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
          name: "Raw log:appended event rendered inside the diagnostics dialog",
          passed: openedMenu && openedDiagnostics && logVisible,
        },
        {
          name: "Diagnostics dialog closes with Escape",
          passed: diagnosticsClosed,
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
        name:
          "GUI Profiles Lifecycle, Diagnostics, Modal Escape & i18n Sync (CDP)",
        featureId: "gui.profiles",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Verified platform body class, lang sync, menu-hidden diagnostics with live log streaming, modal Escape dismissal, and login auto-clear.",
        screenshots: [shotPath],
        assertions,
      });
    }

    // Scenario 1C: Beginner Quick Setup, Cancel Upload & non-blocking Settings
    {
      const t0 = performance.now();
      await page.eval(`window.__verifyBridge.clearCalls()`);

      // Pick the unconfigured profile: quick setup must appear automatically.
      const pickedFresh = await page.eval<boolean>(`(() => {
        const items = Array.from(document.querySelectorAll(".profile-list .profile-item"));
        const target = items.find((el) => (el.textContent || "").includes("Fresh Squid"));
        if (!target) return false;
        target.click();
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 250));

      const quickSetup = await page.eval<{
        card: boolean;
        steps: number;
        loginAction: boolean;
        keyInput: boolean;
      }>(`(() => {
        const card = document.querySelector(".quick-setup-card");
        return {
          card: Boolean(card),
          steps: card ? card.querySelectorAll(".quick-setup-step").length : 0,
          loginAction: Boolean(card && card.querySelector(".quick-setup-actions .btn.primary")),
          keyInput: Boolean(card && card.querySelector(".quick-setup-key input")),
        };
      })()`);

      const quickShot = join(screenshotsDir, "01c-quick-setup-zh.png");
      await page.screenshot(quickShot);
      screenshots.push({
        name: "01c-quick-setup-zh.png",
        path: quickShot,
        caption:
          "Profiles workspace: 3-step quick setup card for an unconfigured profile",
      });

      // Save the stat.ink key inline, without switching to the Settings tab.
      await page.eval(`(() => {
        const input = document.querySelector(".quick-setup-key input");
        if (!input) return;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "inline-verify-key");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 120));
      const inlineSubmitted = await page.eval<boolean>(`(() => {
        const button = document.querySelector('.quick-setup-key button[type="submit"]');
        if (!button) return false;
        button.click();
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 300));

      const inlineSaveCall = await page.eval<
        { id?: string; statInkApiKey?: string } | null
      >(`(() => {
        const calls = window.__verifyBridge.getCalls().filter((c) => c.method === "S3SI.SaveProfile");
        return calls.length ? calls[calls.length - 1].args[0] : null;
      })()`);
      const quickStepDone = await page.eval<boolean>(
        `Boolean(document.querySelectorAll(".quick-setup-step")[1]?.classList.contains("done"))`,
      );
      const pillText = await page.eval<string>(
        `(document.querySelector(".runtime-pill")?.textContent || "").trim()`,
      );
      const skippedQuickSetup = await page.eval<boolean>(`(() => {
        const btn = document.querySelector(".quick-setup-skip");
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 120));
      const quickSetupHiddenAfterSkip = await page.eval<boolean>(
        `!document.querySelector(".quick-setup-card")`,
      );

      // Return to the healthy profile and simulate an active upload.
      const pickedMain = await page.eval<boolean>(`(() => {
        const items = Array.from(document.querySelectorAll(".profile-list .profile-item"));
        const target = items.find((el) => (el.textContent || "").includes("Main Inkling"));
        if (!target) return false;
        target.click();
        return true;
      })()`);
      await page.eval(
        `window.__verifyBridge.setProfileRunning("prof-main", true)`,
      );
      await new Promise((r) => setTimeout(r, 250));

      const cancelVisible = await page.eval<boolean>(`(() => {
        return Array.from(document.querySelectorAll(".profile-actions .btn"))
          .some((el) => (el.textContent || "").includes("取消上传"));
      })()`);

      // Settings must stay editable and savable while the upload runs.
      await page.eval(`(() => {
        const tabs = Array.from(document.querySelectorAll("nav.tabs button.tab"));
        const settings = tabs.find((tab) => (tab.textContent || "").includes("设置"));
        if (settings) settings.click();
      })()`);
      await new Promise((r) => setTimeout(r, 250));

      const settingsState = await page.eval<{
        banner: boolean;
        inputEnabled: boolean;
        saveEnabled: boolean;
      }>(`(() => {
        const input = document.querySelector("#statInkApiKey");
        const save = document.querySelector('.settings button[type="submit"]');
        return {
          banner: Boolean(document.querySelector(".settings-running-banner")),
          inputEnabled: Boolean(input && !input.disabled),
          saveEnabled: Boolean(save && !save.disabled),
        };
      })()`);

      await page.eval(`(() => {
        const input = document.querySelector("#statInkApiKey");
        if (!input) return;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "updated-while-running");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 120));
      await page.eval(
        `document.querySelector('.settings button[type="submit"]')?.click()`,
      );
      await new Promise((r) => setTimeout(r, 350));

      const settingsSaveCall = await page.eval<
        { id?: string; statInkApiKey?: string } | null
      >(`(() => {
        const calls = window.__verifyBridge.getCalls().filter((c) => c.method === "S3SI.SaveProfile");
        return calls.length ? calls[calls.length - 1].args[0] : null;
      })()`);
      const savedToast = await page.eval<boolean>(
        `document.body.innerText.includes("设置已保存，将在下次上传时生效")`,
      );

      // Back on Overview, the hero cancel button stops the upload.
      await page.eval(`(() => {
        const tabs = Array.from(document.querySelectorAll("nav.tabs button.tab"));
        if (tabs[0]) tabs[0].click();
      })()`);
      await new Promise((r) => setTimeout(r, 200));
      await page.eval(`window.__verifyBridge.clearCalls()`);
      const cancelClicked = await page.eval<boolean>(`(() => {
        const button = Array.from(document.querySelectorAll(".profile-actions .btn"))
          .find((el) => (el.textContent || "").includes("取消上传"));
        if (!button) return false;
        button.click();
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 300));

      const cancelCall = await page.eval<string | null>(`(() => {
        const calls = window.__verifyBridge.getCalls().filter((c) => c.method === "S3SI.CancelRun");
        return calls.length ? calls[calls.length - 1].args[0] : null;
      })()`);
      const runningAfterCancel = await page.eval<boolean>(`(() => {
        const profile = window.__verifyBridge.getProfiles().find((p) => p.id === "prof-main");
        return Boolean(profile && profile.running);
      })()`);
      const cancelGone = await page.eval<boolean>(
        `!Array.from(document.querySelectorAll(".profile-actions .btn"))
          .some((el) => (el.textContent || "").includes("取消上传"))`,
      );

      const assertions = [
        {
          name:
            "Quick setup card renders automatically for an unconfigured profile",
          passed: pickedFresh && quickSetup.card && quickSetup.steps === 3,
          detail: JSON.stringify(quickSetup),
        },
        {
          name:
            "Step 1 offers Nintendo login and step 2 offers an inline key form",
          passed: quickSetup.loginAction && quickSetup.keyInput,
        },
        {
          name:
            "Inline stat.ink key save calls S3SI.SaveProfile without leaving Overview",
          passed: inlineSubmitted && inlineSaveCall?.id === "prof-second" &&
            inlineSaveCall?.statInkApiKey === "inline-verify-key",
          detail: JSON.stringify(inlineSaveCall),
        },
        {
          name: "Quick setup step 2 marks done after saving the key",
          passed: quickStepDone,
        },
        {
          name:
            "Titlebar version pill shows GUI version instead of core s3si.ts version",
          passed: pillText.includes("0.1.4") && !pillText.includes("0.6.1"),
          detail: pillText,
        },
        {
          name: "Quick setup card can be skipped via Skip guide button",
          passed: skippedQuickSetup && quickSetupHiddenAfterSkip,
        },
        {
          name:
            "Cancel Upload stays visible in the profile header while running",
          passed: pickedMain && cancelVisible,
        },
        {
          name: "Settings inputs and Save stay enabled while uploading",
          passed: settingsState.banner && settingsState.inputEnabled &&
            settingsState.saveEnabled,
          detail: JSON.stringify(settingsState),
        },
        {
          name:
            "Saving stat.ink key while uploading persists and toasts next-run",
          passed: settingsSaveCall?.statInkApiKey === "updated-while-running" &&
            savedToast,
          detail: JSON.stringify(settingsSaveCall),
        },
        {
          name: "Cancel Upload invokes S3SI.CancelRun and clears running state",
          passed: cancelClicked && cancelCall === "prof-main" &&
            !runningAfterCancel && cancelGone,
          detail: JSON.stringify({
            clicked: cancelClicked,
            call: cancelCall,
            runningAfterCancel,
            cancelGone,
          }),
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
        id: "gui-profiles-quick-setup-cdp",
        name: "GUI Quick Setup, Cancel Upload & Non-blocking Settings (CDP)",
        featureId: "gui.profiles",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Verified the 3-step quick setup card, inline stat.ink key save, Upload Cancel RPC, and settings edits while a run is active.",
        screenshots: [quickShot],
        assertions,
      });
    }

    // Scenario 1D: Command palette, shortcut sheet & undo-first toasts
    {
      const t0 = performance.now();
      await page.eval(`window.__verifyBridge.clearCalls()`);

      // ⌘K (or Ctrl+K) opens the palette with its search box focused.
      await page.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }))`,
      );
      await page.waitFor(
        `Boolean(document.querySelector('.palette'))`,
        3000,
        "Command palette open",
      );
      await new Promise((r) => setTimeout(r, 150));

      const palette = await page.eval<{
        focused: boolean;
        groups: number;
        items: number;
        hasUpload: boolean;
      }>(`(() => {
        const input = document.querySelector(".palette-search");
        return {
          focused: Boolean(input && document.activeElement === input),
          groups: document.querySelectorAll(".palette [cmdk-group-heading]").length,
          items: document.querySelectorAll(".palette [cmdk-item]").length,
          hasUpload: (document.querySelector(".palette-list")?.innerText || "").includes("立即上传"),
        };
      })()`);

      // Typing an intent, not a location, narrows the list.
      await page.eval(`(() => {
        const input = document.querySelector(".palette-search");
        if (!input) return;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "直播");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 180));
      const filtered = await page.eval<{ text: string; items: number }>(
        `(() => ({
        text: document.querySelector(".palette-list")?.innerText || "",
        items: document.querySelectorAll(".palette [cmdk-item]").length,
      }))()`,
      );

      const paletteShot = join(screenshotsDir, "01d-command-palette-zh.png");
      await page.screenshot(paletteShot);
      screenshots.push({
        name: "01d-command-palette-zh.png",
        path: paletteShot,
        caption:
          "Command palette: grouped, context-aware intents with ⌘K search",
      });

      const paletteInv = await checkDomInvariants(page);
      await page.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      await new Promise((r) => setTimeout(r, 150));
      const paletteClosed = await page.eval<boolean>(
        `!document.querySelector(".palette")`,
      );

      // "?" reveals every keyboard affordance without leaving the workspace.
      await page.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true }))`,
      );
      await page.waitFor(
        `Boolean(document.querySelector(".shortcut-list"))`,
        3000,
        "Shortcut sheet open",
      );
      const shortcutRows = await page.eval<number>(
        `document.querySelectorAll(".shortcut-row").length`,
      );
      await page.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      await new Promise((r) => setTimeout(r, 150));

      // Pause must land instantly (optimistic) and offer Undo instead of a
      // confirmation dialog; Undo flips the same state back.
      const pausedOptimistically = await page.eval<boolean>(`(() => {
        const button = Array.from(document.querySelectorAll(".console-actions .btn"))
          .find((el) => (el.textContent || "").includes("暂停自动上传"));
        if (!button) return false;
        button.click();
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 120));
      const afterPause = await page.eval<{
        resumedButton: boolean;
        undoToast: boolean;
      }>(`(() => ({
        resumedButton: Array.from(document.querySelectorAll(".console-actions .btn"))
          .some((el) => (el.textContent || "").includes("恢复自动上传")),
        undoToast: Boolean(document.querySelector(".toast-action")),
      }))()`);
      const undoShot = join(screenshotsDir, "01e-undo-toast-zh.png");
      await page.screenshot(undoShot);
      screenshots.push({
        name: "01e-undo-toast-zh.png",
        path: undoShot,
        caption: "Optimistic pause with an inline Undo action in the toast",
      });
      await page.eval(`document.querySelector(".toast-action")?.click()`);
      await new Promise((r) => setTimeout(r, 200));
      const undoRestored = await page.eval<boolean>(
        `Array.from(document.querySelectorAll(".console-actions .btn"))
          .some((el) => (el.textContent || "").includes("暂停自动上传"))`,
      );
      const setEnabledCalls = await page.eval<number>(
        `window.__verifyBridge.getCalls().filter((c) => c.method === "S3SI.SetEnabled").length`,
      );

      const assertions = [
        {
          name: "⌘K opens the palette with its search field focused",
          passed: palette.focused && palette.items > 8,
          detail: JSON.stringify(palette),
        },
        {
          name:
            "Palette groups commands by intent and includes profile actions",
          passed: palette.groups >= 3 && palette.hasUpload,
          detail: JSON.stringify(palette),
        },
        {
          name: "Typing an intent filters the command list",
          passed: filtered.items > 0 && filtered.items < palette.items &&
            filtered.text.includes("直播"),
          detail: JSON.stringify(filtered),
        },
        {
          name: "Escape closes the palette",
          passed: paletteClosed,
        },
        {
          name: "Palette respects layout invariants while open",
          passed: paletteInv.horizontalOverflowPx <= 2 &&
            paletteInv.clippedControls.length === 0 &&
            paletteInv.leakedPlaceholders.length === 0 &&
            paletteInv.leakedRawKeys.length === 0,
          detail: paletteInv.clippedControls.join("; "),
        },
        {
          name: "? opens the keyboard shortcut sheet",
          passed: shortcutRows >= 7,
          detail: `rows=${shortcutRows}`,
        },
        {
          name: "Pause auto-upload applies optimistically",
          passed: pausedOptimistically && afterPause.resumedButton,
          detail: JSON.stringify(afterPause),
        },
        {
          name: "Pause offers an inline Undo instead of a confirmation dialog",
          passed: afterPause.undoToast,
        },
        {
          name: "Undo restores auto-upload through S3SI.SetEnabled",
          passed: undoRestored && setEnabledCalls >= 2,
          detail: `restored=${undoRestored}, calls=${setEnabledCalls}`,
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
        id: "gui-command-palette-cdp",
        name: "GUI Command Palette, Keyboard Shortcuts & Undo (CDP)",
        featureId: "gui.profiles",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Verified ⌘K palette filtering and grouping, Escape dismissal, the ? shortcut sheet, optimistic pause, and undo-first recovery.",
        screenshots: [paletteShot, undoShot],
        assertions,
      });
    }

    // Scenario 1E: Local battle history & one-click export enable
    {
      const t0 = performance.now();
      const openedHistory = await page.eval<boolean>(`(() => {
        const tab = Array.from(document.querySelectorAll("nav.tabs button.tab"))
          .find((el) => (el.textContent || "").includes("战绩"));
        if (!tab) return false;
        tab.click();
        return true;
      })()`);
      await page.waitFor(
        `Boolean(document.querySelector(".battle-row"))`,
        3000,
        "Battle history rows",
      );
      await new Promise((r) => setTimeout(r, 200));

      const history = await page.eval<{
        rows: number;
        summary: string;
        hasCoop: boolean;
        hasWin: boolean;
        hasLoss: boolean;
        badge: string;
      }>(`(() => {
        const rows = Array.from(document.querySelectorAll(".history-list .battle-row"));
        const text = document.body.innerText;
        return {
          rows: rows.length,
          summary: document.querySelector(".history-summary")?.innerText || "",
          hasCoop: rows.some((row) => (row.textContent || "").includes("全清") || (row.textContent || "").includes("打工")),
          hasWin: rows.some((row) => (row.textContent || "").includes("胜利")),
          hasLoss: rows.some((row) => (row.textContent || "").includes("失败")),
          badge: document.querySelector("nav.tabs .tab-count")?.textContent || "",
        };
      })()`);
      const historyInv = await checkDomInvariants(page);
      const historyShot = join(screenshotsDir, "01f-battle-history-zh.png");
      await page.screenshot(historyShot);
      screenshots.push({
        name: "01f-battle-history-zh.png",
        path: historyShot,
        caption:
          "Battle history read from local export files: result, mode, stage, K/D",
      });

      // Rows localize stage/rule names even though the export stores English.
      const listText = await page.eval<string>(
        `document.querySelector(".history-list")?.textContent || ""`,
      );
      const listLocalized = listText.includes("温泉花大峡谷") &&
        listText.includes("真格区域") && listText.includes("斯普拉射击枪") &&
        !listText.includes("Scorch Gorge") && !listText.includes("Splat Zones");

      // Open the first battle: full scoreboard, localized names, awards.
      await page.eval(
        `document.querySelector(".history-list .battle-row")?.click()`,
      );
      await page.waitFor(
        `Boolean(document.querySelector(".battle-detail"))`,
        3000,
        "Battle detail dialog",
      );
      await new Promise((r) => setTimeout(r, 150));
      const detail = await page.eval<{
        text: string;
        players: number;
        hasSelf: boolean;
        hasAwards: boolean;
        rawEnglish: boolean;
      }>(`(() => {
        const root = document.querySelector(".modal");
        const text = root?.innerText || "";
        return {
          text,
          players: root ? root.querySelectorAll(".battle-player:not(.battle-player-head)").length : 0,
          hasSelf: Boolean(root?.querySelector(".battle-player-self")),
          hasAwards: Boolean(root?.querySelector(".battle-detail-awards")),
          rawEnglish: text.includes("Scorch Gorge") || text.includes("Splat Zones"),
        };
      })()`);
      const detailShot = join(screenshotsDir, "01h-battle-detail-zh.png");
      await page.screenshot(detailShot);
      screenshots.push({
        name: "01h-battle-detail-zh.png",
        path: detailShot,
        caption:
          "Battle detail: localized stage/rule, scoreboard, K/D/A and awards",
      });
      await page.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      await new Promise((r) => setTimeout(r, 150));

      // Salmon Run detail localizes its stage and boss too.
      await page.eval(`(() => {
        const row = Array.from(document.querySelectorAll(".history-list .battle-row"))
          .find((el) => (el.textContent || "").includes("全清"));
        row?.click();
      })()`);
      await page.waitFor(
        `Boolean(document.querySelector(".battle-detail"))`,
        3000,
        "Coop detail dialog",
      );
      await new Promise((r) => setTimeout(r, 150));
      const coopDetail = await page.eval<
        { text: string; waves: number; members: number }
      >(`(() => {
        const root = document.querySelector(".modal");
        return {
          text: root?.innerText || "",
          waves: root ? root.querySelectorAll(".battle-wave").length : 0,
          members: root ? root.querySelectorAll(".battle-coop-member").length : 0,
        };
      })()`);
      await page.screenshot(join(screenshotsDir, "01i-coop-detail-zh.png"));
      await page.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      await new Promise((r) => setTimeout(r, 150));

      // A profile created before local export existed gets a one-click enable.
      await page.eval(`(() => {
        const target = Array.from(document.querySelectorAll(".profile-list .profile-item"))
          .find((el) => (el.textContent || "").includes("Fresh Squid"));
        target?.click();
      })()`);
      await new Promise((r) => setTimeout(r, 300));
      await page.eval(`window.__verifyBridge.clearCalls()`);
      const ctaVisible = await page.eval<boolean>(
        `Boolean(document.querySelector(".history-empty")) &&
         (document.querySelector(".history-empty")?.innerText || "").includes("开启本地导出")`,
      );
      const enableShot = join(screenshotsDir, "01g-enable-local-export-zh.png");
      await page.screenshot(enableShot);
      screenshots.push({
        name: "01g-enable-local-export-zh.png",
        path: enableShot,
        caption:
          "History offers a one-click local export enable for older profiles",
      });
      await page.eval(
        `document.querySelector(".history-empty .btn.primary")?.click()`,
      );
      await page.waitFor(
        `Boolean(document.querySelector(".history-list .battle-row"))`,
        3000,
        "Battle rows after enabling export",
      );
      const enabledSave = await page.eval<{ exporters?: string[] } | null>(
        `(() => {
        const calls = window.__verifyBridge.getCalls().filter((c) => c.method === "S3SI.SaveProfile");
        return calls.length ? calls[calls.length - 1].args[0] : null;
      })()`,
      );

      const assertions = [
        {
          name: "Battles tab renders outcome rows from local export",
          passed: openedHistory && history.rows >= 5,
          detail: `rows=${history.rows}`,
        },
        {
          name: "History summary reports win rate and record",
          passed: history.summary.includes("胜率") &&
            history.summary.includes("胜") &&
            history.summary.includes("负"),
          detail: history.summary,
        },
        {
          name: "VS wins/losses and a Salmon Run record are visible",
          passed: history.hasWin && history.hasLoss && history.hasCoop,
          detail: JSON.stringify(history),
        },
        {
          name: "Tab badge shows the recorded battle count",
          passed: Number(history.badge) >= 5,
          detail: `badge=${history.badge}`,
        },
        {
          name: "History layout invariants hold",
          passed: historyInv.horizontalOverflowPx <= 2 &&
            historyInv.clippedControls.length === 0 &&
            historyInv.leakedPlaceholders.length === 0,
          detail: historyInv.clippedControls.join("; "),
        },
        {
          name: "History rows localize stage and rule names",
          passed: listLocalized,
          detail: listText.slice(0, 160),
        },
        {
          name: "Battle detail shows a scoreboard with localized names",
          passed: detail.players >= 8 && detail.hasSelf && detail.hasAwards &&
            detail.text.includes("温泉花大峡谷") &&
            detail.text.includes("真格区域") &&
            !detail.rawEnglish,
          detail: JSON.stringify({
            players: detail.players,
            hasSelf: detail.hasSelf,
            hasAwards: detail.hasAwards,
            rawEnglish: detail.rawEnglish,
          }),
        },
        {
          name: "Salmon Run detail localizes stage, boss and waves",
          passed: coopDetail.members >= 4 && coopDetail.waves >= 3 &&
            coopDetail.text.includes("鲑坝") &&
            coopDetail.text.includes("横纲"),
          detail: JSON.stringify(coopDetail),
        },
        {
          name: "Older profiles get a local export call-to-action",
          passed: ctaVisible,
        },
        {
          name:
            "Enabling local export saves the file exporter and loads battles",
          passed: Boolean(enabledSave?.exporters?.includes("file")),
          detail: JSON.stringify(enabledSave),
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
        id: "gui-battle-history-cdp",
        name: "GUI Battle History from Local Export (CDP)",
        featureId: "gui.profiles",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Verified battle rows and summary from local export files, localized stage/rule/weapon names, full VS and Salmon Run detail dialogs, the tab count badge, and the one-click enable path for older profiles.",
        screenshots: [historyShot, enableShot],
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
      const guidedSteps = await page.eval<number>(
        `document.querySelectorAll(".live-config .live-guide-step").length`,
      );
      const hasHealthStrip = await page.eval<boolean>(
        `Boolean(document.querySelector(".live-health-strip"))`,
      );

      // Narrow 880px viewport must not overflow or clip controls.
      await page.setViewport(880, 720);
      await new Promise((r) => setTimeout(r, 250));
      const narrowInv = await checkDomInvariants(page);
      const narrowShot = join(screenshotsDir, "02b-live-narrow-880.png");
      await page.screenshot(narrowShot);
      screenshots.push({
        name: "02b-live-narrow-880.png",
        path: narrowShot,
        caption: "Live Overlay workspace: 880px narrow viewport",
      });
      await page.setViewport(1280, 860);

      // Dark mode must keep the same clean layout.
      await page.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: "dark" }],
      });
      await new Promise((r) => setTimeout(r, 250));
      const darkInv = await checkDomInvariants(page);
      const darkShot = join(screenshotsDir, "02c-live-dark.png");
      await page.screenshot(darkShot);
      screenshots.push({
        name: "02c-live-dark.png",
        path: darkShot,
        caption: "Live Overlay workspace: dark mode",
      });
      await page.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: "light" }],
      });
      await new Promise((r) => setTimeout(r, 200));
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
          name: "4 primary live stat cards rendered",
          passed: statCardsCount === 4,
          detail: `count=${statCardsCount}`,
        },
        {
          name: "3-step guided live setup rendered",
          passed: guidedSteps === 3,
          detail: `steps=${guidedSteps}`,
        },
        {
          name: "Plain-language health strip visible",
          passed: hasHealthStrip,
        },
        {
          name: "Zero overflow or clipped controls at 880px narrow viewport",
          passed: narrowInv.horizontalOverflowPx <= 2 &&
            narrowInv.clippedControls.length === 0 &&
            narrowInv.leakedPlaceholders.length === 0 &&
            narrowInv.leakedRawKeys.length === 0,
          detail: `overflow=${narrowInv.horizontalOverflowPx}px; ${
            narrowInv.clippedControls.join("; ")
          }`,
        },
        {
          name: "Zero overflow or clipped controls in dark mode",
          passed: darkInv.horizontalOverflowPx <= 2 &&
            darkInv.clippedControls.length === 0 &&
            darkInv.leakedPlaceholders.length === 0 &&
            darkInv.leakedRawKeys.length === 0,
          detail: `overflow=${darkInv.horizontalOverflowPx}px; ${
            darkInv.clippedControls.join("; ")
          }`,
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
        screenshots: [shotPath, narrowShot, darkShot],
        assertions,
      });
    }

    // Scenario 2d: Recent matches card and the one-click feedback dialog.
    {
      const t0 = performance.now();
      await page.eval(
        `document.querySelector(".live-recent-card")?.scrollIntoView({ block: "start" })`,
      );
      await new Promise((r) => setTimeout(r, 300));
      const inv = await checkDomInvariants(page);
      const rowCount = await page.eval<number>(
        `document.querySelectorAll(".live-recent-row").length`,
      );
      const aligned = await page.eval<number>(
        `document.querySelectorAll(".live-recent-row.aligned").length`,
      );
      const hasDiff = await page.eval<boolean>(
        `Boolean(document.querySelector(".live-recent-metric.mismatch .live-recent-delta"))`,
      );
      const cardShot = join(screenshotsDir, "03-live-recent-matches-zh.png");
      await page.screenshot(cardShot);
      screenshots.push({
        name: "03-live-recent-matches-zh.png",
        path: cardShot,
        caption: "Live tab: recent matches with recognized vs SplatNet truth",
      });

      await page.click(".live-recent-feedback");
      await page.waitFor(
        `Boolean(document.querySelector(".feedback-dialog"))`,
        3000,
        "feedback dialog",
      );
      await new Promise((r) => setTimeout(r, 200));
      await page.click(".feedback-reason");
      await page.eval(
        `(() => {
          const note = document.querySelector(".feedback-dialog textarea");
          if (note) note.focus();
        })()`,
      );
      await page.send("Input.insertText", { text: "第三个击杀漏算了" });
      await page.eval(
        `(() => {
          const input = document.querySelector('.feedback-vod input[type="url"]');
          if (input) input.focus();
        })()`,
      );
      await page.send("Input.insertText", {
        text: "https://www.bilibili.com/video/BV1xx411c7mD",
      });
      await page.eval(
        `(() => {
          const input = document.querySelector(".feedback-time input");
          if (input) input.focus();
        })()`,
      );
      await page.send("Input.insertText", { text: "12:34" });
      const dialogShot = join(screenshotsDir, "04-live-feedback-dialog-zh.png");
      await page.screenshot(dialogShot);
      screenshots.push({
        name: "04-live-feedback-dialog-zh.png",
        path: dialogShot,
        caption:
          "Live tab: one-click feedback dialog with reasons, note and VOD link",
      });
      const dialogInv = await checkDomInvariants(page);
      const hasFields = await page.eval<boolean>(
        `Boolean(
          document.querySelectorAll(".feedback-reason").length >= 6 &&
          document.querySelector(".feedback-dialog textarea") &&
          document.querySelector('.feedback-vod input[type="url"]') &&
          document.querySelector(".feedback-time input")
        )`,
      );

      await page.click(".feedback-dialog .modal-actions .btn.primary");
      await page.waitFor(
        `!document.querySelector(".feedback-dialog")`,
        4000,
        "feedback submit",
      );
      const submitted = await page.eval<boolean>(
        `globalThis.__verifyBridge.getLiveMatches().some((item) => Boolean(item.feedbackAt))`,
      );

      const assertions = [
        {
          name: "Recent matches card renders persisted rows",
          passed: rowCount >= 3,
          detail: `rows=${rowCount}`,
        },
        {
          name: "Aligned rows expose SplatNet truth",
          passed: aligned >= 2,
          detail: `aligned=${aligned}`,
        },
        {
          name: "A count mismatch is highlighted",
          passed: hasDiff,
        },
        {
          name: "Feedback dialog shows reasons, note and VOD fields",
          passed: hasFields,
        },
        {
          name: "Feedback dialog has zero overflow or clipped controls",
          passed: dialogInv.horizontalOverflowPx <= 2 &&
            dialogInv.clippedControls.length === 0 &&
            dialogInv.leakedPlaceholders.length === 0 &&
            dialogInv.leakedRawKeys.length === 0,
          detail: `overflow=${dialogInv.horizontalOverflowPx}px; ${
            dialogInv.clippedControls.join("; ")
          }`,
        },
        {
          name: "Submitting marks the local match as reported",
          passed: submitted,
        },
        {
          name: "Recent matches card has zero horizontal overflow",
          passed: inv.horizontalOverflowPx <= 2,
          detail: `overflow=${inv.horizontalOverflowPx}px`,
        },
      ];
      scenarios.push({
        id: "gui-live-recent-matches-cdp",
        name: "Live Recent Matches & Feedback Dialog (CDP)",
        featureId: "gui.live-workspace",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Rendered the recent-matches card, verified recognized-vs-truth diffs, and submitted the feedback dialog with a VOD link.",
        screenshots: [cardShot, dialogShot],
        assertions,
      });
    }

    // Scenario 2a: Layout editing must work while the live server is stopped.
    // The real overlay.html runs in a local srcDoc iframe and the GUI persists
    // through Go, so no capture process or model download is involved.
    {
      const t0 = performance.now();
      const layoutModuleIds = [
        "score",
        "team",
        "victims",
        "chart",
        "multi",
      ] as const;
      await page.eval(
        `window.__verifyBridge.setLiveStatus({ state: "stopped", running: false, clients: 0, obsRunning: false, health: null })`,
      );
      await page.eval(
        `document.querySelector(".live-layout-card")?.scrollIntoView({ block: "center" })`,
      );
      await page.waitFor(
        `(() => { const b = document.querySelector(".live-layout-actions button.primary"); return Boolean(b && !b.disabled); })()`,
        5000,
        "layout card ready offline",
      );
      const opened = await page.eval<boolean>(`(() => {
        const button = document.querySelector(".live-layout-actions button.primary");
        if (!button) return false;
        button.click();
        return true;
      })()`);
      await page.waitFor(
        `Boolean(document.querySelector(".live-layout-stage iframe"))`,
        5000,
        "layout preview iframe",
      );
      await new Promise((r) => setTimeout(r, 500));

      const structure = await page.eval<{
        controlsOutsideStage: boolean;
        stageChildren: number;
        toolbarHidden: boolean;
        bodyLayoutEdit: boolean;
        hudEdit: boolean;
        modules: number;
        serverRunning: boolean;
      }>(`(() => {
        const controls = document.querySelector(".live-layout-controls");
        const stage = document.querySelector(".live-layout-stage");
        const frame = stage ? stage.querySelector("iframe") : null;
        const doc = frame ? frame.contentDocument : null;
        const toolbar = doc ? doc.querySelector("#layout-editor") : null;
        return {
          controlsOutsideStage: Boolean(controls && stage && !stage.contains(controls)),
          stageChildren: stage ? stage.children.length : -1,
          toolbarHidden: Boolean(toolbar && doc.defaultView.getComputedStyle(toolbar).display === "none"),
          bodyLayoutEdit: Boolean(doc && doc.body.classList.contains("layout-edit")),
          hudEdit: Boolean(doc && doc.querySelector("#hud.edit-mode")),
          modules: doc ? doc.querySelectorAll(".ov-module").length : 0,
          serverRunning: Boolean(window.__verifyBridge.getLiveStatus?.().running),
        };
      })()`);

      const toggled = await page.eval<boolean>(`(() => {
        const input = document.querySelector('.live-layout-toggle input[data-module="victims"]');
        if (!input) return false;
        input.click();
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 450));
      const afterToggle = await page.eval<{
        saved: { modules?: { victims?: { visible?: boolean } } } | null;
        iframeHidden: boolean;
      }>(`(() => {
        const calls = window.__verifyBridge.getCalls().filter((c) => c.method === "S3SI.SaveLiveLayout");
        const frame = document.querySelector(".live-layout-stage iframe");
        const victims = frame?.contentDocument?.querySelector("#victims");
        return {
          saved: calls.length ? calls[calls.length - 1].args[0] : null,
          iframeHidden: Boolean(victims && victims.classList.contains("ov-hidden")),
        };
      })()`);

      const compacted = await page.eval<boolean>(`(() => {
        const button = document.querySelector(".live-layout-compact");
        if (!button) return false;
        button.click();
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 450));
      const afterCompact = await page.eval<
        | { modules?: Record<string, { visible?: boolean; scale?: number }> }
        | null
      >(`(() => {
        const calls = window.__verifyBridge.getCalls().filter((c) => c.method === "S3SI.SaveLiveLayout");
        return calls.length ? calls[calls.length - 1].args[0] : null;
      })()`);

      await page.eval(`document.querySelector(".live-layout-reset")?.click()`);
      await new Promise((r) => setTimeout(r, 450));
      const afterReset = await page.eval<
        | { modules?: Record<string, { visible?: boolean; scale?: number }> }
        | null
      >(`(() => {
        const calls = window.__verifyBridge.getCalls().filter((c) => c.method === "S3SI.SaveLiveLayout");
        return calls.length ? calls[calls.length - 1].args[0] : null;
      })()`);

      // Dragging inside the real overlay must round-trip through postMessage
      // into the GUI's SaveLiveLayout binding.
      await page.eval(`(() => {
        const frame = document.querySelector(".live-layout-stage iframe");
        const doc = frame.contentDocument;
        const win = frame.contentWindow;
        const el = doc.querySelector("#score");
        const base = { bubbles: true, pointerId: 9, pointerType: "mouse", button: 0, isPrimary: true };
        el.dispatchEvent(new win.PointerEvent("pointerdown", { ...base, clientX: 200, clientY: 200 }));
        el.dispatchEvent(new win.PointerEvent("pointermove", { ...base, clientX: 290, clientY: 250 }));
        el.dispatchEvent(new win.PointerEvent("pointerup", { ...base, clientX: 290, clientY: 250 }));
      })()`);
      await new Promise((r) => setTimeout(r, 700));
      const afterDrag = await page.eval<
        { modules?: { score?: { x?: number; y?: number } } } | null
      >(`(() => {
        const calls = window.__verifyBridge.getCalls().filter((c) => c.method === "S3SI.SaveLiveLayout");
        return calls.length ? calls[calls.length - 1].args[0] : null;
      })()`);

      // Leave the artifact showing the default layout, not the drag test's
      // deliberately displaced K/D panel.
      await page.eval(`document.querySelector(".live-layout-reset")?.click()`);
      await new Promise((r) => setTimeout(r, 400));
      await page.eval(
        `document.querySelector(".live-layout-card")?.scrollIntoView({ block: "center" })`,
      );
      await new Promise((r) => setTimeout(r, 200));
      const shotPath = join(screenshotsDir, "08-live-layout-offline.png");
      await page.screenshot(shotPath);
      screenshots.push({
        name: "08-live-layout-offline.png",
        path: shotPath,
        caption:
          "Live overlay layout editor with the server stopped: controls on the card, preview canvas clean",
      });

      const assertions = [
        {
          name: "Layout editor opens with the live server stopped",
          passed: opened && !structure.serverRunning,
          detail: JSON.stringify(structure),
        },
        {
          name: "Controls live on the card, not inside the preview canvas",
          passed: structure.controlsOutsideStage &&
            structure.stageChildren === 1,
          detail: JSON.stringify(structure),
        },
        {
          name: "Preview canvas only shows overlay modules",
          passed: structure.toolbarHidden &&
            !structure.bodyLayoutEdit &&
            structure.hudEdit &&
            structure.modules === 5,
          detail: JSON.stringify(structure),
        },
        {
          name: "Module checkbox persists visibility through SaveLiveLayout",
          passed: toggled &&
            afterToggle.saved?.modules?.victims?.visible === false &&
            afterToggle.iframeHidden,
          detail: JSON.stringify(afterToggle.saved),
        },
        {
          name: "Compact preset hides the timeline and shrinks panels",
          passed: compacted &&
            afterCompact?.modules?.chart?.visible === false &&
            afterCompact?.modules?.score?.scale === 0.9,
          detail: JSON.stringify(afterCompact),
        },
        {
          name: "Reset restores every module",
          passed: Boolean(
            afterReset &&
              layoutModuleIds.every((id) =>
                afterReset.modules?.[id]?.visible === true &&
                afterReset.modules?.[id]?.scale === 1
              ),
          ),
          detail: JSON.stringify(afterReset),
        },
        {
          name: "Dragging in the preview persists module offsets",
          passed: Boolean(
            afterDrag?.modules?.score &&
              afterDrag.modules.score.x !== 0 &&
              afterDrag.modules.score.y !== 0,
          ),
          detail: JSON.stringify(afterDrag),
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
        id: "gui-live-layout-cdp",
        name: "Offline Overlay Layout Editor & Persistence (CDP)",
        featureId: "gui.live-layout",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Opened the layout editor with the live server stopped, verified controls stay outside the preview canvas, then toggled, compacted, reset and dragged a module through SaveLiveLayout.",
        screenshots: [shotPath],
        assertions,
      });
    }

    // Scenario 2b: OBS app running but its browser source never loaded the
    // overlay (the reported "明明连着 OBS" case) must explain how to recover.
    {
      const t0 = performance.now();
      await page.eval(`(() => {
        window.__verifyBridge.setLiveStatus({
          state: "running",
          running: true,
          message: "",
          error: "",
          port: 8765,
          url: "http://127.0.0.1:8765/",
          sourceKind: "live",
          clients: 0,
          obsRunning: true,
          health: null,
        });
      })()`);
      await new Promise((r) => setTimeout(r, 250));
      const text = await page.eval<string>(`document.body.innerText`);
      const hasWarning = await page.eval<boolean>(
        `Boolean(document.querySelector(".live-obs-hint.warn"))`,
      );
      const shotPath = join(screenshotsDir, "02d-live-obs-not-attached.png");
      await page.screenshot(shotPath);
      screenshots.push({
        name: "02d-live-obs-not-attached.png",
        path: shotPath,
        caption:
          "Live Overlay workspace: OBS running but browser source not connected",
      });
      const assertions = [
        {
          name: "OBS running but source disconnected is labelled explicitly",
          passed: hasWarning &&
            text.includes("OBS 已运行 · 悬浮层未连接"),
        },
        {
          name: "Refresh guidance is shown instead of a false connected state",
          passed: text.includes("浏览器源还没连上") &&
            text.includes("刷新"),
        },
        {
          name: "Zero console/page errors",
          passed: page.consoleErrors.length === 0 &&
            page.pageErrors.length === 0,
        },
      ];
      scenarios.push({
        id: "gui-live-obs-attach-cdp",
        name: "OBS Running vs Browser Source Connection States (CDP)",
        featureId: "gui.live-workspace",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Simulated OBS running with clients=0 and verified the refresh guidance state.",
        screenshots: [shotPath],
        assertions,
      });
      await page.eval(
        `window.__verifyBridge.setLiveStatus({ state: "stopped", running: false, clients: 0, obsRunning: false, health: null })`,
      );
      await new Promise((r) => setTimeout(r, 150));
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
      const hasReplayEmpty = await page.eval<boolean>(
        `Boolean(document.querySelector(".live-replay-empty"))`,
      );

      // Technical controls (including the port input) live inside the
      // collapsed advanced diagnostics card; open it like a power user would.
      const advancedOpened = await page.eval<boolean>(`(() => {
        const details = document.querySelector("details.live-advanced");
        if (!details) return false;
        details.open = true;
        return details.open;
      })()`);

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
          name: "File mode shows replay placeholder and no OBS URL card",
          passed: hasReplayEmpty,
        },
        {
          name: "Advanced diagnostics card opens for technical controls",
          passed: advancedOpened,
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

    // Scenario 3b: File replay is actionable. Picking a recording and pressing
    // the play button must visibly enter the starting state instead of leaving
    // a dead placeholder.
    {
      const t0 = performance.now();
      await page.eval(`window.__verifyBridge.clearCalls()`);
      const clickedPlay = await page.eval<boolean>(`(() => {
        const button = document.querySelector(".live-replay-play");
        if (!button) return false;
        button.click();
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 300));
      const pickedText = await page.eval<string>(`document.body.innerText`);
      const pickCall = await page.eval<boolean>(
        `window.__verifyBridge.getCalls().some((c) => c.method === "S3SI.PickLiveFile")`,
      );
      const clickedStart = await page.eval<boolean>(`(() => {
        const button = document.querySelector(".live-replay-actions .btn.primary");
        if (!button) return false;
        button.click();
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 300));
      const startCall = await page.eval<boolean>(
        `window.__verifyBridge.getCalls().some((c) => c.method === "S3SI.StartLive")`,
      );
      const busy = await page.eval<boolean>(
        `Boolean(document.querySelector(".live-replay-busy"))`,
      );
      const busyText = await page.eval<string>(`document.body.innerText`);
      const shotPath = join(screenshotsDir, "03a-live-replay-starting.png");
      await page.screenshot(shotPath);
      screenshots.push({
        name: "03a-live-replay-starting.png",
        path: shotPath,
        caption:
          "Live Overlay workspace: recording selected and replay starting",
      });
      const assertions = [
        {
          name: "Empty replay card is a real play button that opens the picker",
          passed: clickedPlay && pickCall,
        },
        {
          name: "Selected recording name and Analyze & play action appear",
          passed: pickedText.includes("sample-splatoon3-battle.mp4") &&
            pickedText.includes("开始分析并播放"),
        },
        {
          name:
            "Starting the replay calls StartLive and shows progress feedback",
          passed: clickedStart && startCall && busy &&
            busyText.includes("正在启动识别服务"),
        },
        {
          name: "Zero console/page errors",
          passed: page.consoleErrors.length === 0 &&
            page.pageErrors.length === 0,
        },
      ];
      scenarios.push({
        id: "gui-live-replay-action-cdp",
        name: "Replay Empty State, File Picker & Start Feedback (CDP)",
        featureId: "gui.live-workspace",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Clicked the replay play button, picked a recording, pressed Analyze & play, and verified immediate loading feedback.",
        screenshots: [shotPath],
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
      const advancedOpen = await page.eval<boolean>(`(() => {
        const details = document.querySelector("details.live-advanced");
        if (!details) return false;
        details.open = true;
        return details.open;
      })()`);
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
          replayUrl: "http://127.0.0.1:8799/player",
          sourceKind: "file",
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
            queueDepth: 0,
            queueMs: 0,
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
      const hasHealth = bodyText.includes("运行流畅") &&
        bodyText.includes("OBS 已连接 (1)");
      const replayFrameSrc = await page.eval<string>(`(() => {
        const frame = document.querySelector(".live-replay-frame");
        return frame ? frame.getAttribute("src") || "" : "";
      })()`);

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
        {
          name: "Advanced diagnostics card opens and reports metrics",
          passed: advancedOpen && hasLag,
        },
        { name: "Running battle K/D (7/2) rendered", passed: hasKd },
        { name: "Team K/D (14/9) rendered", passed: hasTeamKd },
        { name: "Alive counter (3 / 2) rendered", passed: hasAlive },
        { name: "Replay player URL displayed", passed: hasUrl },
        {
          name: "Plain-language health strip shows smooth + OBS connected",
          passed: hasHealth,
        },
        {
          name: "Embedded replay player frame renders the /player view",
          passed: replayFrameSrc.includes("/player"),
          detail: replayFrameSrc,
        },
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
          queueDepth: Math.floor(rng() * 4),
          queueMs: Math.floor(rng() * 600),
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
      // Viewport resize stress (desktop <-> 880px compact) + log burst.
      const compact = rng() > 0.5;
      await page.setViewport(compact ? 880 : 1280, compact ? 720 : 860);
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
