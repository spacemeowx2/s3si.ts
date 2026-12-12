import { assertEquals } from "../../dev_deps.ts";
import { traceFfmpegArgs } from "./live_trace.ts";
import {
  cardSignature,
  CardTrace,
  formatTraceTable,
  parseTraceArgs,
  parseTraceRange,
  signatureSimilarity,
  type TraceCard,
} from "./trace_format.ts";

function signature(ones: number[] = []): number[] {
  const bits = new Array(24 * 6).fill(0);
  for (const index of ones) bits[index] = 1;
  return bits;
}

function card(yc: number, sig: number[] = signature()): TraceCard {
  return {
    y1: yc - 26,
    y2: yc + 26,
    yc,
    x1: 18,
    x2: 530,
    textX1: 112,
    signature: sig,
  };
}

function events(rows: ReturnType<CardTrace["update"]>) {
  return rows.map((row) => row.event);
}

Deno.test("live:trace keeps a track id while a capsule stays in its slot", () => {
  const trace = new CardTrace();
  const first = trace.update(0, [card(100)]);
  assertEquals(events(first), ["appear"]);
  const id = first[0].trackId;
  const second = trace.update(0.1, [card(101)]);
  assertEquals(events(second), ["same"]);
  assertEquals(second[0].trackId, id);
  assertEquals(second[0].sim, 1);
});

Deno.test("live:trace reports a one-pitch upward shift on the same track", () => {
  const trace = new CardTrace();
  const first = trace.update(0, [card(165)]);
  const id = first[0].trackId;
  const shifted = trace.update(0.1, [card(100)]);
  assertEquals(events(shifted), ["shift_up"]);
  assertEquals(shifted[0].trackId, id);
});

Deno.test("live:trace marks a gap and reuses the id as reappear", () => {
  const trace = new CardTrace();
  const first = trace.update(0, [card(100)]);
  const id = first[0].trackId;
  const vanished = trace.update(0.1, []);
  assertEquals(events(vanished), ["vanish"]);
  assertEquals(vanished[0].trackId, id);
  const back = trace.update(0.5, [card(100)]);
  assertEquals(events(back), ["reappear"]);
  assertEquals(back[0].trackId, id);
});

Deno.test("live:trace starts a new track for a different card or a stale slot", () => {
  const trace = new CardTrace();
  trace.update(0, [card(100, signature([0, 1, 2, 3]))]);
  const changed = trace.update(0.1, [card(100, signature([100, 110, 120]))]);
  assertEquals(events(changed), ["vanish", "appear"]);
  assertEquals(changed.find((row) => row.event === "appear")?.trackId, 2);

  const later = new CardTrace();
  const first = later.update(0, [card(100)]);
  later.update(0.1, []);
  const stale = later.update(3.0, [card(100)]);
  assertEquals(stale[0].trackId > first[0].trackId, true);
  assertEquals(events(stale), ["appear"]);
});

Deno.test("live:trace parseRange accepts seconds and rejects empty windows", () => {
  assertEquals(parseTraceRange("294..297"), { start: 294, end: 297 });
  assertEquals(parseTraceRange(" 294.5 .. 297.25 "), {
    start: 294.5,
    end: 297.25,
  });
  let failed = false;
  try {
    parseTraceRange("297..294");
  } catch {
    failed = true;
  }
  assertEquals(failed, true);
  failed = false;
  try {
    parseTraceRange("294");
  } catch {
    failed = true;
  }
  assertEquals(failed, true);
});

Deno.test("live:trace parses the CLI shape used in incident reports", () => {
  const args = parseTraceArgs([
    "--video",
    "recordings/13-19-25.mkv",
    "--range",
    "294..297",
    "--fps",
    "20",
    "--offset",
    "3,-2",
    "--json",
  ]);
  assertEquals(args.video, "recordings/13-19-25.mkv");
  assertEquals(args.start, 294);
  assertEquals(args.end, 297);
  assertEquals(args.fps, 20);
  assertEquals(args.offset, { dx: 3, dy: -2 });
  assertEquals(args.json, true);

  const defaults = parseTraceArgs([
    "--video",
    "a.mkv",
    "--range",
    "1..2",
  ]);
  assertEquals(defaults.fps, 10);
  assertEquals(defaults.offset, undefined);
  assertEquals(defaults.json, false);
});

Deno.test("live:trace rejects a missing video or inverted CLI range", () => {
  for (
    const argv of [
      ["--range", "1..2"],
      ["--video", "a.mkv"],
      ["--video", "a.mkv", "--range", "2..1"],
      ["--video", "a.mkv", "--range", "1..2", "--fps", "0"],
    ]
  ) {
    let failed = false;
    try {
      parseTraceArgs(argv);
    } catch {
      failed = true;
    }
    assertEquals(failed, true, `expected rejection for ${argv.join(" ")}`);
  }
});

Deno.test("live:trace formats an aligned table row", () => {
  const trace = new CardTrace();
  const rows = trace.update(1.5, [card(126)]);
  const table = formatTraceTable(rows);
  const lines = table.split("\n");
  assertEquals(lines.length, 3);
  assertEquals(lines[0].includes("textX1"), true);
  assertEquals(lines[0].includes("track"), true);
  const cells = lines[2].trim().split(/\s+/);
  assertEquals(cells, [
    "1.50",
    "100",
    "152",
    "126",
    "18",
    "530",
    "112",
    "-",
    "1",
    "appear",
  ]);
});

Deno.test("live:trace signature similarity is stable and distinguishes ink", () => {
  const blank = new Uint8Array(100 * 60 * 3);
  const ink = new Uint8Array(100 * 60 * 3);
  for (let y = 10; y < 40; y += 3) {
    for (let x = 10; x < 80; x += 3) {
      const i = (y * 100 + x) * 3;
      ink[i] = ink[i + 1] = ink[i + 2] = 255;
    }
  }
  const box = { y1: 0, y2: 50, textX1: 0, x2: 100 };
  const blankSig = cardSignature({ data: blank, width: 100, height: 60 }, box);
  const inkSig = cardSignature({ data: ink, width: 100, height: 60 }, box);
  assertEquals(blankSig.length, 24 * 6);
  assertEquals(signatureSimilarity(blankSig, blankSig), 1);
  assertEquals(signatureSimilarity(inkSig, inkSig), 1);
  assertEquals(signatureSimilarity(blankSig, inkSig) < 0.5, true);
});

Deno.test("live:trace ffmpeg args reuse the live feed crop and layout offset", () => {
  const args = traceFfmpegArgs({
    video: "match.mkv",
    start: 294,
    end: 297,
    fps: 10,
  });
  assertEquals(args[args.indexOf("-ss") + 1], "294");
  assertEquals(args[args.indexOf("-t") + 1], "3");
  assertEquals(
    args[args.indexOf("-vf") + 1],
    "fps=10,scale=1920:1080,crop=599:278:686:790",
  );
  // The offset shifts the crop exactly like the live camera graph, clamped to
  // the 1920x1080 frame.
  const shifted = traceFfmpegArgs({
    video: "match.mkv",
    start: 1,
    end: 2,
    fps: 5,
    offset: { dx: 20, dy: 5 },
  });
  assertEquals(
    shifted[shifted.indexOf("-vf") + 1],
    "fps=5,scale=1920:1080,crop=599:278:706:795",
  );
});
