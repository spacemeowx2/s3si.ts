#!/usr/bin/env node
/**
 * Capture one recorded VoD with the public sendou.ink/scanner web product.
 *
 * This is a black-box driver for https://sendou.ink/scanner (AGPL-3.0): it
 * uploads a local file, waits for "DONE", downloads each game's exported
 * "Game data" zip, and snapshots the browser-local IndexedDB scan.  It does
 * not read, copy or port scanner source.  All conversion happens afterwards in
 * `convert.ts`.
 *
 * Requirements (kept outside the repo, not a project dependency):
 *   npm i playwright-core          # in any scratch directory
 *   node capture_vod.mjs --help
 *
 * Chrome must be a real installed browser (not headless shell) because
 * Cloudflare may challenge the scanner page.  The first run asks the page to
 * pass the challenge; later runs reuse the profile.
 *
 * Usage:
 *   NODE_PATH=/path/to/node_modules node capture_vod.mjs \
 *     --video "/data/recording.mkv" --tag m1129 \
 *     --out video-analyzer/pseudo-labels/sendou-scanner/raw \
 *     --ui-lang zh-Hans
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    `usage: capture_vod.mjs --video <file> --tag <id> --out <raw dir> [options]
  --video <file>      local VoD (mp4/mkv/webm/mov/ts)
  --tag <id>          match id used for the output folder
  --out <dir>         raw output root (default: ./raw)
  --ui-lang <tag>     game UI language label (default: unknown)
  --chrome <path>     Chrome executable (default: auto-detect on Windows/macOS/Linux)
  --profile <dir>     persistent browser profile (default: <out>/.browser-profile)
  --build <hash>      scanner build label, written to meta.json
  --keep-profile      do not delete a profile created by this run
`,
  );
  process.exit(0);
}

function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  return args[i + 1] ?? fallback;
}

const video = resolve(arg("video"));
const tag = arg(
  "tag",
  basename(video).replace(/\.[^.]+$/, "").replace(/[^\w.-]+/g, "_"),
);
const outRoot = resolve(arg("out", "raw"));
const uiLang = arg("ui-lang", "unknown");
const build = arg("build", null);
const rawDir = join(outRoot, tag);
const tmpDir = join(rawDir, ".capture");
const downloads = join(tmpDir, "downloads");
const profile = resolve(arg("profile", join(outRoot, ".browser-profile")));
mkdirSync(downloads, { recursive: true });

const CANDIDATES = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
];
const chrome = arg("chrome", CANDIDATES.find((p) => existsSync(p)));
if (!chrome || !existsSync(chrome)) {
  console.error("Chrome not found; pass --chrome <path>");
  process.exit(2);
}
if (!existsSync(video)) {
  console.error(`video not found: ${video}`);
  process.exit(2);
}

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: chrome,
  headless: false,
  viewport: { width: 1440, height: 950 },
  acceptDownloads: true,
  args: ["--disable-blink-features=AutomationControlled"],
});
const page = ctx.pages()[0] ?? (await ctx.newPage());
page.on("pageerror", (e) => log("PAGEERROR", e.message.slice(0, 160)));

try {
  await page.goto("https://sendou.ink/scanner", {
    waitUntil: "domcontentloaded",
    timeout: 90_000,
  });
  // Cloudflare may show an interstitial on the first visit.  A real Chrome
  // solves it itself; wait for the scanner's file card instead of failing.
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(2000);
    const text = await page.evaluate(() => document.body.innerText);
    if (/choose file|Drop a video/i.test(text)) break;
    if (i === 0) log("waiting for scanner UI (Cloudflare challenge?)");
    if (i === 29) throw new Error("scanner UI did not appear");
  }
  const input = page.locator("input[type=file]").first();
  if (!(await input.count())) throw new Error("no file input on scanner page");
  await input.setInputFiles(video);
  log("uploaded", video);

  const start = Date.now();
  let done = false;
  let last = "";
  while ((Date.now() - start) / 60_000 < 45) {
    await page.waitForTimeout(8000);
    const text = await page.evaluate(() => document.body.innerText);
    const compact = text.replace(/\s+/g, " ").slice(0, 400);
    if (compact !== last) {
      log("BODY", compact);
      last = compact;
    }
    if (/DONE\s+Scanned in/i.test(text)) {
      done = true;
      break;
    }
  }
  if (!done) throw new Error("scan did not finish within 45 minutes");
  log("scan finished");

  // Expand every game card, then export each game's data zip.
  const details = page.locator('button[aria-label="Show details"]');
  const cards = await details.count();
  for (let i = 0; i < cards; i++) await details.nth(i).click();
  await page.waitForTimeout(2000);
  const dataButtons = page.locator("button,a").filter({
    hasText: /^Game data$/,
  });
  const games = await dataButtons.count();
  log("games", games);
  for (let i = 0; i < games; i++) {
    const [dl] = await Promise.all([
      page.waitForEvent("download", { timeout: 20_000 }),
      dataButtons.nth(i).click(),
    ]);
    const zip = join(downloads, `game-${i + 1}.zip`);
    await dl.saveAs(zip);
    const dest = join(rawDir, `game-${i + 1}`);
    mkdirSync(dest, { recursive: true });
    // bsdtar (bundled with Windows 10+/macOS) reads zip archives.
    execFileSync("tar", ["-xf", zip, "-C", dest], { stdio: "inherit" });
    log("game data", i + 1, "->", dest);
    await page.waitForTimeout(1000);
  }

  // Snapshot IndexedDB: the web product's own local scan record.
  const idb = await page.evaluate(async () => {
    const dbs = await indexedDB.databases();
    const result = { databases: [] };
    for (const info of dbs) {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(info.name);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const record = { name: info.name, version: db.version, stores: {} };
      for (const store of [...db.objectStoreNames]) {
        try {
          const rows = await new Promise((resolve, reject) => {
            const tx = db.transaction(store, "readonly");
            const req = tx.objectStore(store).getAll();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          record.stores[store] = {
            count: rows.length,
            rows: rows.map((row) => {
              if (!row || typeof row !== "object") return row;
              const copy = { ...row };
              if (copy.image) copy.image = "[blob]";
              return copy;
            }),
          };
        } catch (e) {
          record.stores[store] = { error: String(e) };
        }
      }
      db.close();
      result.databases.push(record);
    }
    return result;
  });
  writeFileSync(join(rawDir, "idb.json"), JSON.stringify(idb));
  writeFileSync(
    join(rawDir, "meta.json"),
    JSON.stringify(
      { scanner_build: build, ui_lang: uiLang, recording: basename(video) },
      null,
      2,
    ) + "\n",
  );
  const versionText = await page.evaluate(() =>
    document.body.innerText.match(/版本\s+(\w+)/)?.[1] ?? null
  );
  log(
    "scanner build",
    versionText,
    "idb stores",
    idb.databases.map((d) => Object.keys(d.stores).join(",")),
  );
  const total = readdirSync(rawDir).reduce(
    (n, f) => n + (statSync(join(rawDir, f)).isFile() ? 1 : 0),
    0,
  );
  log("files in", rawDir, total);
} finally {
  await ctx.close();
}
