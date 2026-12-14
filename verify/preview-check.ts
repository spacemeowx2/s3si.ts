/**
 * Runtime check for the generated single-PR review page.
 *
 * Static self-check (`verify/review-page.ts`) catches template regressions; this
 * runs the real page in Chromium and asserts the interactions reviewers use:
 * mode switching and slider dragging — plus a 390×844 pass that proves nothing
 * is pinned over the bottom of a phone viewport. It is the "does it actually
 * work when opened" gate.
 */
import { pathToFileURL } from "node:url";
import { CdpPage, findChromiumBinary } from "./cdp.ts";

export interface PreviewCheckResult {
  ok: boolean;
  checks: string[];
  errors: string[];
  consoleErrors: string[];
  pageErrors: string[];
}

export interface PreviewCheckOptions {
  executablePath?: string;
  timeoutMs?: number;
}

export async function runPreviewRuntimeCheck(
  htmlPath: string,
  options: PreviewCheckOptions = {},
): Promise<PreviewCheckResult> {
  const checks: string[] = [];
  const errors: string[] = [];
  const page = await CdpPage.launch({
    executablePath: options.executablePath,
    width: 1280,
    height: 900,
  });
  try {
    await page.navigate(pathToFileURL(htmlPath).href);
    await page.waitFor(
      "document.querySelector('[data-mode-btn]') !== null",
      options.timeoutMs ?? 10_000,
      "review page toolbar",
    );
    checks.push("page-loaded");

    const figures = await page.eval<number>(
      "document.querySelectorAll('.compare-figure[data-compare]').length",
    );
    if (figures === 0) {
      // Legitimate for PRs that touch no UI-rendering files.
      checks.push("no-compare-figures");
    } else {
      checks.push(`compare-figures:${figures}`);
      for (const mode of ["side", "diff", "slider"]) {
        await page.click(`[data-mode-btn="${mode}"]`);
        const active = await page.eval<string | null>(
          "document.querySelector('.compare-figure[data-compare]')?.getAttribute('data-mode') ?? null",
        );
        if (active !== mode) {
          errors.push(`mode ${mode} did not apply (saw ${String(active)})`);
        } else {
          checks.push(`mode:${mode}`);
        }
      }

      const drag = await page.eval<boolean>(`(() => {
        const range = document.querySelector('.cmp-range');
        const after = document.querySelector('.cmp-after-wrap');
        if (!range || !after) return false;
        range.value = '73';
        range.dispatchEvent(new Event('input', { bubbles: true }));
        return String(after.style.clipPath).includes('73');
      })()`);
      if (!drag) errors.push("slider drag did not update the after pane");
      else checks.push("slider-drag");
    }

    const liveNextPanels = await page.eval<number>(
      "document.querySelectorAll('[data-panel=\"live-next-state-chart\"]').length",
    );
    if (liveNextPanels > 0) {
      checks.push("live-next-panels");
      const svg = await page.eval<boolean>(
        "document.querySelector('[data-panel=\"live-next-state-chart\"] svg.ln-graph') !== null",
      );
      if (!svg) errors.push("live_next state chart SVG missing");
      const clicked = await page.eval<boolean>(`(() => {
        const tick = document.querySelector(".ln-timeline [data-tick]");
        if (!tick) return false;
        tick.click();
        const detail = document.querySelector(".ln-timeline .ln-detail");
        if (!detail) return false;
        return (detail.textContent || "").length > 20 &&
          tick.getAttribute("aria-pressed") === "true";
      })()`);
      if (!clicked) {
        errors.push("trace tick did not reveal its transition detail");
      } else checks.push("live-next-tick-detail");
    }

    await page.setViewport(390, 844);
    const mobile = await page.eval<{
      viewport: string;
      blockers: string[];
      bodyPadBottom: number;
      headerPosition: string;
      scrolledToBottom: boolean;
      footerVisible: boolean;
      footerBottom: number;
    }>(`(async () => {
      const vh = window.innerHeight;
      const blockers = [];
      for (const el of document.querySelectorAll("body *")) {
        const style = getComputedStyle(el);
        if (style.position !== "fixed") continue;
        if (style.display === "none" || style.visibility === "hidden") continue;
        if (Number(style.opacity) === 0) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        // Only complain about overlays that actually hug the bottom edge.
        if (rect.bottom < vh - 8 || rect.height < 20) continue;
        const label = el.id
          ? "#" + el.id
          : el.tagName.toLowerCase() + (el.className ? "." + String(el.className).split(" ")[0] : "");
        blockers.push(label + " " + Math.round(rect.height) + "px");
      }
      window.scrollTo(0, document.documentElement.scrollHeight);
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      );
      const foot = document.querySelector("footer.page-foot");
      const footRect = foot ? foot.getBoundingClientRect() : null;
      const header = document.querySelector(".topbar");
      return {
        viewport: window.innerWidth + "x" + window.innerHeight,
        blockers,
        bodyPadBottom: parseFloat(getComputedStyle(document.body).paddingBottom) || 0,
        headerPosition: header ? getComputedStyle(header).position : "missing",
        scrolledToBottom: Math.ceil(window.scrollY + vh) >=
          document.documentElement.scrollHeight - 2,
        footerVisible: Boolean(footRect) && footRect.top >= 0 &&
          footRect.bottom <= vh + 1,
        footerBottom: footRect ? Math.round(footRect.bottom) : -1,
      };
    })()`);
    if (mobile.viewport !== "390x844") {
      errors.push(`mobile viewport not applied: ${mobile.viewport}`);
    }
    if (mobile.blockers.length > 0) {
      errors.push(
        `fixed overlay(s) cover the mobile viewport bottom: ${
          mobile.blockers.join(", ")
        }`,
      );
    } else {
      checks.push("mobile-no-bottom-overlay");
    }
    if (
      mobile.headerPosition === "fixed" || mobile.headerPosition === "sticky"
    ) {
      errors.push(
        `header stays pinned at 390px (${mobile.headerPosition}); it should scroll away`,
      );
    } else {
      checks.push("mobile-header-scrolls-away");
    }
    if (mobile.bodyPadBottom > 8) {
      errors.push(
        `body keeps a ${mobile.bodyPadBottom}px bottom placeholder for a removed bar`,
      );
    } else {
      checks.push("mobile-no-bottom-placeholder");
    }
    if (!mobile.scrolledToBottom || !mobile.footerVisible) {
      errors.push(
        `page bottom not reachable on mobile (scrolledToBottom=${mobile.scrolledToBottom}, footerBottom=${mobile.footerBottom})`,
      );
    } else {
      checks.push("mobile-scroll-to-footer");
    }

    const consoleErrors = page.consoleErrors.map((entry) => entry.text);
    const pageErrors = [...page.pageErrors];
    if (consoleErrors.length > 0 || pageErrors.length > 0) {
      errors.push(
        `runtime errors: ${[...consoleErrors, ...pageErrors].join(" | ")}`,
      );
    } else {
      checks.push("no-console-errors");
    }

    return {
      ok: errors.length === 0,
      checks,
      errors,
      consoleErrors,
      pageErrors,
    };
  } finally {
    await page.close();
  }
}

async function main(): Promise<void> {
  const args = Deno.args;
  let page = "artifacts/pr-review-page/index.html";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--page") page = args[++i];
    if (args[i] === "--help" || args[i] === "-h") {
      console.log(`Interactive PR review page runtime check

Usage:
  deno task verify:preview --page artifacts/pr-review-page/index.html`);
      Deno.exit(0);
    }
  }
  const binary = await findChromiumBinary();
  if (!binary) {
    console.log(
      "verify:preview: no Chromium/Chrome found; skipping runtime check (set CHROME_BIN to enforce).",
    );
    return;
  }
  const result = await runPreviewRuntimeCheck(page, { executablePath: binary });
  for (const check of result.checks) console.log(`ok:   ${check}`);
  for (const error of result.errors) console.error(`fail: ${error}`);
  if (!result.ok) Deno.exit(1);
  console.log(`verify:preview: OK (${page})`);
}

if (import.meta.main) {
  await main();
}
