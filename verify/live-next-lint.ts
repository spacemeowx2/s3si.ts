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
 * The assist step must tick the episode tracker on every frame.
 *
 * `pipeline.ts` used to return on `!detections.length` *before*
 * `AssistEpisodeTracker.update()`, so an open episode never aged past
 * `maxGapSeconds` and was never emitted: the shipped pipeline counted 0 assists
 * on a recording whose model detects 29/30.  Only a per-frame tick can observe
 * a marker going stale, so no `return` may sit between the frame's detection
 * list and the tick.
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
  const tick = body.indexOf("#episodes.update(");
  if (tick < 0) {
    return [{
      ruleId: "LIVE-ASSIST-TICK",
      severity: "error",
      file: rel,
      line: lineAt(0),
      message: "`#stepAssists` never feeds `AssistEpisodeTracker.update()`.",
      why:
        "A marker only becomes an assist once it has been missing for `maxGapSeconds`; without a tick the episode stays open forever and nothing is ever emitted.",
      fix:
        "Call `this.#episodes.update(frame.t, detections, MARKER_H, MARKER_W)` on every playfield frame and gate only the ONNX inference on the L1/L2 window.",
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
      "A `return` between the detection list and `#episodes.update()` skips the tracker tick.",
    why:
      "Frames without a detection are exactly the frames where a marker goes stale; returning before the tick means the assist episode is never emitted (the shipped pipeline counted 0/3 while the model detected 3/3).",
    fix:
      "Always call `this.#episodes.update(frame.t, detections, MARKER_H, MARKER_W)`; keep `detections` as an empty array when inference is skipped or finds nothing.",
  }];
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
