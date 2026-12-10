/**
 * Runtime check for the generated single-PR review page.
 *
 * Static self-check (`verify/review-page.ts`) catches template regressions; this
 * runs the real page in Chromium and asserts the interactions reviewers use:
 * mode switching, slider dragging, command generation — with zero console or
 * page errors. It is the "does it actually work when opened" gate.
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

    await page.click("#copy-cmd");
    const out = await page.eval<string>(
      "document.getElementById('cmd-out')?.textContent ?? ''",
    );
    const copyOk = out.includes("gh pr review") ||
      out.includes("gh pr merge") ||
      out.includes("No PR number");
    if (!copyOk) {
      errors.push(
        `copy action produced unexpected output: ${out.slice(0, 120)}`,
      );
    } else {
      checks.push("copy-command");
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
