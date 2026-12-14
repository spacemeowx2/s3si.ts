/**
 * Helpful static errors for `video-analyzer/live_next/`.
 *
 * 1. A new 1920x1080 pixel literal is a patch for one capture.  The existing
 *    measured boxes are whitelisted below; new code must use `layout.ts` or the
 *    visual capsule boundary in `feed_cards.ts`.
 * 2. A clipped verb appended to `KILL_PREFIXES` hides a text-ROI bug.  The
 *    error points at the crop, not at another prefix.
 */
import { join, relative, resolve } from "node:path";
import type { Finding } from "./types.ts";
const PIXEL =
  /(?:\b(?:x|y|x0|x1|x2|y0|y1|y2|left|right|top|bottom)\s*[:=]\s*\d{2,4}|\.sub\(\s*\d{2,4}|\bcrop\([^)]*\b\d{3,4}\b)/;
const LEGACY_PIXELS: Array<[file: string, prefix: string]> = [
  // The eight top-tile strip predates the visual-capsule detector and is
  // measured on the same 1920x1080 HUD, so grandfather it with the tile crops.
  ["video-analyzer/live_next/camera.ts", "const strip = crop("],
  ["video-analyzer/live_next/camera.ts", "`[ti]"],
  ["video-analyzer/live_next/camera.ts", "`[re]"],
  ["video-analyzer/live_next/camera.ts", "`[de]"],
  ["video-analyzer/live_next/camera.ts", "`[fe]"],
  ["video-analyzer/live_next/camera.ts", "`[to]"],
  ["video-analyzer/live_next/camera.ts", "`[en]"],
  ["video-analyzer/live_next/camera.ts", "const strip = crop("],
  ["video-analyzer/live_next/map-reader.ts", "{ x0:"],
  ["video-analyzer/live_next/ocr.ts", "export const TIMER"],
  ["video-analyzer/live_next/ocr.ts", "export const RESPAWN"],
  ["video-analyzer/live_next/ocr.ts", "export const DEATH"],
  ["video-analyzer/live_next/ocr.ts", "export const KILLFEED"],
];
const LEGACY_VERBS = new Set(["倒了", "到了", "击了"]);
/**
 * The single module that *defines* the nominal crop geometry. It is exempt by
 * design: every other file must derive from it instead of repeating numbers.
 */
const GEOMETRY_FILES = new Set([
  "video-analyzer/live_next/feed_geometry.ts",
]);
const stripComments = (source: string) =>
  source.replaceAll(/\/\*[\s\S]*?\*\//g, (m) => m.replaceAll(/[^\n]/g, " "))
    .replaceAll(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));
async function files(dir: string): Promise<string[]> {
  const out: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory) out.push(...await files(path));
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out.sort();
}
function subseq(a: string, b: string): boolean {
  let i = 0;
  for (const ch of b) if (ch === a[i]) i++;
  return i === a.length;
}
/** A tail or mid-fragment of a fuller verb; a real shorter verb is a prefix. */
function truncated(value: string, siblings: string[]): boolean {
  if ([...value].length < 2) return true;
  if (
    [...value].length === 2 && value.includes("了") &&
    !siblings.some((other) => other !== value && other.startsWith(value))
  ) return true;
  return siblings.some((other) =>
    other !== value && [...other].length > [...value].length &&
    (other.endsWith(value) ||
      (subseq(value, other) && !other.startsWith(value)))
  );
}

/**
 * The assist step must tick the state machine on every frame.
 *
 * `pipeline.ts` used to return on `!detections.length` *before*
 * `AssistEpisodeTracker.update()`, so an open episode never aged past
 * `maxGapSeconds` and was never emitted: the shipped pipeline counted 0 assists
 * on a recording whose model detects 29/30.  Only a per-frame tick can observe
 * a marker going stale, so no `return` may sit between the frame's detection
 * list and the tick, and the step must read the playfield clock exactly there.
 */
function assistTickFindings(rel: string, source: string): Finding[] {
  const step = source.indexOf("async #stepAssists(");
  if (step < 0) return [];
  const tail = source.slice(step);
  // Bound the scan to this method so a later `#private()` does not leak in.
  const next = /\n {2}(?:async )?#/.exec(tail.slice(1));
  const body = next ? tail.slice(0, next.index + 1) : tail;
  const lineAt = (offset: number) =>
    source.slice(0, step + offset).split("\n").length;
  const tick = body.indexOf("#assistEvents.tick(");
  if (tick < 0) {
    return [{
      ruleId: "LIVE-ASSIST-TICK",
      severity: "error",
      file: rel,
      line: lineAt(0),
      message:
        "`#stepAssists` never ticks the assist state machine (`#assistEvents.tick()`).",
      why:
        "A marker only becomes an assist once it has been missing for `maxGapSeconds`; without a tick the episode stays open forever and nothing is ever emitted.",
      fix:
        "Call `this.#assistEvents.tick({ now, scene, detections, slots, frame })` on every frame and gate only the ONNX inference on the L1/L2 window.",
    }];
  }
  const clock = body.indexOf("#playfield.at(");
  if (clock < 0 || clock > tick) {
    return [{
      ruleId: "LIVE-ASSIST-TICK",
      severity: "error",
      file: rel,
      line: lineAt(0),
      message:
        "`#stepAssists` ticks the state machine without reading the playfield clock.",
      why:
        "The tracker and the enemy-death gate must share one clock; feeding either of them `frame.t` is what let a death cam move a marker out of its own death window (D2).",
      fix:
        "Read `const now = this.#playfield.at(wallSec(frame.t))` once per frame and pass that `now` to `#assistEvents.tick()`.",
    }];
  }
  const detections = /(?:let|const)\s+detections\b/.exec(body);
  if (!detections) return [];
  const early = /\breturn\b/.exec(body.slice(detections.index, tick));
  if (!early) return [];
  return [{
    ruleId: "LIVE-ASSIST-TICK",
    severity: "error",
    file: rel,
    line: lineAt(detections.index + early.index),
    message:
      "A `return` between the detection list and `#assistEvents.tick()` skips the state machine.",
    why:
      "Frames without a detection are exactly the frames where a marker goes stale; returning before the tick means the assist episode is never emitted (the shipped pipeline counted 0/3 while the model detected 3/3).",
    fix:
      "Always call `this.#assistEvents.tick({ ... })`; keep `detections` as an empty array when inference is skipped or finds nothing.",
  }];
}

/**
 * The playfield clock is the only producer of `PlayfieldTimeSec`.
 *
 * `#playfield.at()`, `.pause()` and `.resume()` take analyzer-clock seconds, so
 * every call site must say `wallSec(frame.t)` out loud.  An unwrapped `frame.t`
 * would type-check as a `number` and silently reintroduce the split clock (D2).
 */
function assistClockFindings(rel: string, source: string): Finding[] {
  const findings: Finding[] = [];
  for (
    const match of source.matchAll(/#playfield\.(at|pause|resume)\(([^)]*)\)/g)
  ) {
    const args = match[2];
    if (args.includes("wallSec(")) continue;
    findings.push({
      ruleId: "LIVE-ASSIST-CLOCK",
      severity: "error",
      file: rel,
      line: source.slice(0, match.index ?? 0).split("\n").length,
      message: `\`#playfield.${
        match[1]
      }(...)\` is fed an unbranded analyzer time.`,
      why:
        "The playfield clock is the single source of `PlayfieldTimeSec`; passing a bare number across that boundary is how the episode tracker and the death gate ended up on different clocks.",
      fix:
        "Wrap the frame time: `this.#playfield.at(wallSec(frame.t))` (same for pause/resume).",
    });
  }
  return findings;
}

function tables(
  source: string,
): Array<{ name: string; line: number; values: string[] }> {
  const out: Array<{ name: string; line: number; values: string[] }> = [];
  const decl =
    /\bconst\s+([A-Z0-9_]*(?:PREFIX|MARKER)[A-Z0-9_]*)\s*(?::[^=]+)?=\s*\[/g;
  for (const match of source.matchAll(decl)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    let depth = 0, close = -1;
    for (let i = open; i < source.length; i++) {
      if (source[i] === "[") depth++;
      else if (source[i] === "]" && --depth === 0) {
        close = i;
        break;
      }
    }
    if (close < 0) continue;
    const values = [
      ...source.slice(open + 1, close).matchAll(/"([^"]*)"|'([^']*)'/g),
    ]
      .map((m) => m[1] ?? m[2] ?? "");
    out.push({
      name: match[1],
      line: source.slice(0, match.index ?? 0).split("\n").length,
      values,
    });
  }
  return out;
}

/**
 * The kernel is the pure half of `live_next`: no IO, no ONNX, no camera, no
 * OCR, no DOM, no wall clock, no randomness.
 *
 * Every failure names the replacement, because "do not import fs" is not enough
 * advice for the next agent: it needs to know that file IO belongs in
 * `kernel_replay.ts` and that a detection belongs in `FrameObservation.assists`.
 */
const KERNEL_PREFIX = "video-analyzer/live_next/kernel/";

const KERNEL_FORBIDDEN_MODULES: Array<{
  pattern: RegExp;
  what: string;
  fix: string;
}> = [
  {
    pattern: /^node:/,
    what: "Node I/O/stdlib",
    fix:
      "Move file IO and path handling to `observation_record.ts` / `kernel_replay.ts`; the kernel receives a decoded `FrameObservation` and returns events.",
  },
  {
    pattern: /^npm:/,
    what: "npm/ONNX runtime",
    fix:
      "Run models in `assist_yolo.ts` / the sensor layer and put only decoded boxes in `FrameObservation.assists`; the kernel must be model-free.",
  },
  {
    pattern:
      /(?:^|\/)(?:assist_yolo|camera|ocr|models|png|media|llm-name|model_manifest|special_hud|objective_score|feed_cards|pipeline|server|run_file|live_trace|companion)\.ts$/,
    what: "sensor/runtime module",
    fix:
      "Decode pixels/OCR/ONNX in that module and pass the result in `FrameObservation` (`screen`, `timer`, `feed`, `assists`, `enemy`, `special`); the kernel only decides from observations.",
  },
  {
    pattern: /(?:^|\/)(?:observation_record|kernel_replay|replay)\.ts$/,
    what: "replay/IO module",
    fix:
      "The kernel must not import the recorder or replay driver (that would be a cycle back into IO); keep frame loading in `kernel_replay.ts`.",
  },
];

function kernelBoundaryFindings(rel: string, source: string): Finding[] {
  if (!rel.startsWith(KERNEL_PREFIX)) return [];
  if (/\.(?:test|check)\.ts$/.test(rel)) return [];
  const findings: Finding[] = [];
  const lineAt = (index: number) => source.slice(0, index).split("\n").length;
  const push = (
    index: number,
    message: string,
    why: string,
    fix: string,
  ) => {
    findings.push({
      ruleId: "LIVE-KERNEL-BOUNDARY",
      severity: "error",
      file: rel,
      line: lineAt(index),
      message,
      why,
      fix,
    });
  };

  const importRe =
    /(?:from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|^\s*import\s+["']([^"']+)["'])/gm;
  for (const match of source.matchAll(importRe)) {
    const specifier = match[1] ?? match[2] ?? match[3] ?? "";
    for (const rule of KERNEL_FORBIDDEN_MODULES) {
      if (!rule.pattern.test(specifier)) continue;
      push(
        match.index ?? 0,
        `Kernel module imports ${rule.what} "${specifier}".`,
        "`kernel/` is the deterministic recognition core; an IO/model import makes replay depend on a machine, a GPU or a file system, so the R2 state chart and fuzz results would stop being reproducible.",
        rule.fix,
      );
      break;
    }
  }

  const wallClock =
    /\b(?:Date\.now\s*\(|new\s+Date\s*\(|performance\.now\s*\(|Math\.random\s*\(|crypto\.(?:randomUUID|getRandomValues)\s*\()/g;
  for (const match of source.matchAll(wallClock)) {
    push(
      match.index ?? 0,
      `Kernel reads the wall clock or randomness: "${match[0]}".`,
      "A replay must produce the same events and transitions on every machine and every run; the only time source is the recorded observation (`obs.t`) and the playfield clock derived from it.",
      "Use `obs.t` / `PlayfieldClock` for time. If the kernel needs timing, measure it outside the kernel (`kernel_replay.ts` / `kernel/fuzz.ts` accepts an injected `now`).",
    );
  }

  const denoUse = /\bDeno\./g;
  for (const match of source.matchAll(denoUse)) {
    push(
      match.index ?? 0,
      `Kernel calls a Deno API: "${match[0]}".`,
      "`Deno.open`, `Deno.env`, `Deno.readFile` and friends are ambient authority; a kernel that touches them cannot be replayed from a JSONL stream.",
      "Read files in `kernel_replay.ts` / `observation_record.ts` and pass `FrameObservation[]` into `MatchKernel.step()`.",
    );
  }

  const dom =
    /\b(?:document|window|localStorage|sessionStorage|navigator)\s*\.|\b(?:HTMLElement|querySelector|requestAnimationFrame)\b/g;
  for (const match of source.matchAll(dom)) {
    push(
      match.index ?? 0,
      `Kernel touches the DOM: "${match[0]}".`,
      "The kernel also runs in Deno on CI and in the file replay; a DOM reference throws there and couples recognition to the overlay.",
      "Render charts/timelines in `verify/live-next-charts.ts` (the R2 page) and keep the kernel output as JSON (`state`, `events`, `transitions`).",
    );
  }

  return findings;
}

export async function checkLiveNextGuardrails(
  root: string,
): Promise<Finding[]> {
  const dir = join(resolve(root), "video-analyzer", "live_next");
  const findings: Finding[] = [];
  for (const file of await files(dir)) {
    if (file.endsWith(".test.ts")) continue;
    const rel = relative(resolve(root), file).replaceAll("\\", "/");
    if (GEOMETRY_FILES.has(rel)) continue;
    const source = stripComments(await Deno.readTextFile(file));
    source.split("\n").forEach((line, index) => {
      if (!PIXEL.test(line)) return;
      const legacy = LEGACY_PIXELS.some(([f, prefix]) =>
        f === rel && line.trim().startsWith(prefix)
      );
      if (legacy) return;
      findings.push({
        ruleId: "LIVE-PIXEL-MAGIC",
        severity: "error",
        file: rel,
        line: index + 1,
        message: `Hard-coded 1920x1080 pixel coordinate: "${line.trim()}".`,
        why:
          "A literal measured on one capture breaks on the next layout, scale or HUD offset.",
        fix:
          "Use normalized geometry in `layout.ts` / `overlay-layout.ts`, or derive the ROI from `detectFeedCards()` / `FeedCard.textX1`.",
      });
    });
    // The kernel's clock arguments are branded `WallTimeSec` by the type system
    // (and its own boundary rule forbids raw clocks); the textual check targets
    // the untyped pipeline call sites.
    if (!rel.startsWith(KERNEL_PREFIX)) {
      findings.push(...assistClockFindings(rel, source));
    }
    findings.push(...kernelBoundaryFindings(rel, source));
    for (const table of tables(source)) {
      for (const value of table.values) {
        if (!truncated(value, table.values)) continue;
        const legacy = rel === "video-analyzer/live_next/ocr.ts" &&
          LEGACY_VERBS.has(value);
        findings.push({
          ruleId: "LIVE-TRUNCATED-VERB",
          severity: legacy ? "info" : "error",
          file: rel,
          line: table.line,
          message: legacy
            ? `Legacy clipped verb "${value}" in ${table.name}; do not add more.`
            : `"${value}" in ${table.name} is a clipped fragment, not a verb.`,
          why:
            "A fragment matches unrelated rows and hides the real OCR failure: the feed text ROI clipped the first glyph.",
          fix:
            "Do not extend the verb table. Fix the visual crop from `detectFeedCards()` / the capsule boundary and add the clipped frame as a regression in `feed_cards.test.ts`.",
        });
      }
    }
    findings.push(...assistTickFindings(rel, source));
  }
  return findings;
}

if (import.meta.main) {
  const root = resolve(Deno.cwd());
  const findings = await checkLiveNextGuardrails(root);
  for (const finding of findings) {
    console.log(
      `[${finding.severity.toUpperCase()}] ${finding.ruleId} ${finding.file}:${finding.line}`,
    );
    console.log(`  ${finding.message}\n  Fix: ${finding.fix}`);
  }
  if (findings.some((finding) => finding.severity === "error")) Deno.exit(1);
}
