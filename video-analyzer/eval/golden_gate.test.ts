import { join } from "node:path";
import { assertEquals } from "../../dev_deps.ts";
import {
  aggregate,
  buildReport,
  type ClipResult,
  compareClip,
  coverage,
  type GoldenManifest,
  loadManifest,
  parseJsonl,
  predictionCounts,
  readRunResult,
  renderMarkdown,
  resolveLanPath,
  resolveMedia,
  truthCounts,
} from "./golden_gate.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1",
);
const MANIFEST = join(ROOT, "eval", "golden_clips.json");

Deno.test("golden manifest has 13 clips and covers every required mode/language", async () => {
  const manifest = await loadManifest(MANIFEST);
  assertEquals(manifest.clips.length, 13);
  assertEquals(manifest.required_modes.length, 4);
  assertEquals(manifest.required_languages.length, 4);
  const modes = new Set(manifest.clips.map((clip) => clip.mode));
  for (const mode of manifest.required_modes) {
    assertEquals(modes.has(mode), true, mode);
  }
  const languages = new Set(manifest.clips.map((clip) => clip.language));
  for (const language of manifest.required_languages) {
    assertEquals(languages.has(language), true, language);
  }
});

Deno.test("truthCounts reads result totals, event rows and the combined splats+assists counter", () => {
  assertEquals(
    truthCounts({
      result: { personal_kills: 9, personal_deaths: 8 },
    }),
    { kills: 9, assists: null, deaths: 8 },
  );
  assertEquals(
    truthCounts({
      result: { splats_and_assists: 16, deaths: 7 },
      events: [
        { event: "kill" },
        { event: "kill" },
        { event: "death" },
      ],
    }),
    { kills: 2, assists: 14, deaths: 7 },
  );
  assertEquals(
    truthCounts({ events: [{ event: "kill" }, { event: "death" }] }),
    { kills: 1, assists: null, deaths: 1 },
  );
});

Deno.test("predictionCounts counts kill, assist and death exactly", () => {
  assertEquals(
    predictionCounts([
      { event: "kill" },
      { event: "kill" },
      { event: "assist" },
      { event: "death" },
      { event: "death_end" },
      { event: "session_end" },
    ]),
    { kills: 2, assists: 1, deaths: 1 },
  );
});

Deno.test("compareClip reports exact K/A/D and deltas", () => {
  const comparison = compareClip(
    { kills: 10, assists: 3, deaths: 7 },
    {
      kills: 9,
      assists: 3,
      deaths: 7,
      frames: 100,
      elapsedMs: 1000,
      msPerFrame: 10,
    },
    {
      kills: 10,
      assists: 2,
      deaths: 7,
      frames: 100,
      elapsedMs: 1200,
      msPerFrame: 12,
    },
  );
  assertEquals(comparison.exact.kills, true);
  assertEquals(comparison.exact.assists, false);
  assertEquals(comparison.exact.deaths, true);
  assertEquals(comparison.exact.all, false);
  assertEquals(comparison.delta.kills, 1);
  assertEquals(comparison.delta.assists, -1);
  assertEquals(comparison.delta.msPerFramePct, 20);
});

function clipResult(overrides: Partial<ClipResult>): ClipResult {
  return {
    id: "m",
    matchId: null,
    language: "ja",
    mode: "turf_war",
    truth: { kills: 10, assists: 2, deaths: 5 },
    status: "pass",
    mediaPath: "/tmp/m.mkv",
    mediaSource: "local",
    main: {
      kills: 9,
      assists: 2,
      deaths: 5,
      frames: 1,
      elapsedMs: 10,
      msPerFrame: 10,
    },
    current: {
      kills: 10,
      assists: 2,
      deaths: 5,
      frames: 1,
      elapsedMs: 12,
      msPerFrame: 12,
    },
    ...overrides,
  };
}

Deno.test("aggregate computes exact accuracy and MAE", () => {
  const clips = [
    clipResult({ id: "a" }),
    clipResult({
      id: "b",
      truth: { kills: 5, assists: null, deaths: 2 },
      current: {
        kills: 4,
        assists: 0,
        deaths: 2,
        frames: 1,
        elapsedMs: 8,
        msPerFrame: 8,
      },
    }),
    clipResult({ id: "c", status: "missing_local_media", current: null }),
  ];
  const current = aggregate(clips, "current");
  assertEquals(current.evaluated, 2);
  assertEquals(current.exact.kills, 1);
  assertEquals(current.exact.deaths, 2);
  assertEquals(current.mae.kills, 0.5);
  assertEquals(current.accuracy.all, 0.5);
  assertEquals(current.medianMsPerFrame, 12);
});

Deno.test("coverage names the modes and languages with no evaluated clip", async () => {
  const manifest = await loadManifest(MANIFEST);
  const report = coverage(
    [clipResult({ id: "a", mode: "splat_zones", language: "ja" })],
    manifest,
  );
  assertEquals(report.modes.splat_zones.evaluated, 1);
  assertEquals(report.missing_modes.includes("tower_control"), true);
  assertEquals(report.missing_languages.includes("en"), true);
});

Deno.test("resolveLanPath maps SpaceI5-950 onto the configured mount", () => {
  const paths = resolveLanPath("SpaceI5-950/recordings/x.mkv", {
    host: "SpaceI5-950",
    root: "/mnt/lan",
    home: "/Users/demo",
  }).map((path) => path.replaceAll("\\", "/"));
  assertEquals(paths.includes("/mnt/lan/recordings/x.mkv"), true);
  assertEquals(paths.includes("/Volumes/SpaceI5-950/recordings/x.mkv"), true);
});

Deno.test("resolveMedia distinguishes env, local and missing media", async () => {
  const root = await Deno.makeTempDir({ prefix: "golden-media-" });
  const original = Deno.env.get("S3SI_GOLDEN_TEST_CLIP");
  try {
    await Deno.mkdir(join(root, "recordings"), { recursive: true });
    await Deno.writeTextFile(
      join(root, "recordings", "clip.mkv"),
      "not a video",
    );
    const clip = {
      id: "m",
      match_id: null,
      language: "ja" as const,
      mode: "turf_war" as const,
      truth: null,
      expected: { kills: null, assists: null, deaths: null },
      media: {
        env: "S3SI_GOLDEN_TEST_CLIP",
        local: ["recordings/clip.mkv"],
      },
    };
    assertEquals((await resolveMedia(root, clip)).source, "local");

    Deno.env.set("S3SI_GOLDEN_TEST_CLIP", join(root, "recordings", "clip.mkv"));
    assertEquals((await resolveMedia(root, clip)).source, "env");

    Deno.env.delete("S3SI_GOLDEN_TEST_CLIP");
    const missing = await resolveMedia(root, {
      ...clip,
      media: { local: ["recordings/nope.mkv"], lan: ["SpaceI5-950/nope.mkv"] },
    });
    assertEquals(missing.path, null);
    assertEquals(missing.source, null);
  } finally {
    if (original === undefined) Deno.env.delete("S3SI_GOLDEN_TEST_CLIP");
    else Deno.env.set("S3SI_GOLDEN_TEST_CLIP", original);
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("readRunResult reads counts and ms/frame from the summary", async () => {
  const root = await Deno.makeTempDir({ prefix: "golden-run-" });
  try {
    const jsonl = join(root, "run.jsonl");
    await Deno.writeTextFile(
      jsonl,
      [
        JSON.stringify({ event: "kill" }),
        JSON.stringify({ event: "assist" }),
        JSON.stringify({ event: "death" }),
        "",
      ].join("\n"),
    );
    const metrics = await readRunResult(jsonl, {
      frames: 200,
      elapsed_ms: 2000,
      ms_per_frame: 10,
      sessions: 1,
    });
    assertEquals(metrics.kills, 1);
    assertEquals(metrics.assists, 1);
    assertEquals(metrics.deaths, 1);
    assertEquals(metrics.msPerFrame, 10);
    assertEquals(metrics.sessions, 1);
    assertEquals(
      parseJsonl<{ event: string }>(await Deno.readTextFile(jsonl)).length,
      3,
    );
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

function manifestFor(clips: number): GoldenManifest {
  return {
    schema_version: 1,
    required_languages: ["zh-Hans", "zh-Hant", "ja", "en"],
    required_modes: ["splat_zones", "tower_control", "rainmaker", "clam_blitz"],
    clips: Array.from({ length: clips }, (_, index) => ({
      id: `c${index}`,
      match_id: null,
      language: "ja" as const,
      mode: "splat_zones" as const,
      truth: null,
      expected: { kills: null, assists: null, deaths: null },
      media: {},
    })),
  };
}

Deno.test("buildReport never calls missing media a pass", () => {
  const report = buildReport({
    clips: [
      clipResult({ id: "a" }),
      clipResult({ id: "b", status: "missing_local_media", current: null }),
    ],
    manifest: manifestFor(1),
    manifestPath: "manifest.json",
    mainSource: "main",
    currentSource: "current",
    maxMsPerFrame: 140,
    maxRegressionPct: 0.5,
  });
  assertEquals(report.verdict, "incomplete");
  assertEquals(
    report.reasons.some((reason) => reason.includes("missing_local_media")),
    true,
  );
});

Deno.test("buildReport fails on a K/A/D mismatch and on the perf redline", () => {
  const mismatch = buildReport({
    clips: [
      clipResult({
        id: "a",
        current: {
          kills: 1,
          assists: 0,
          deaths: 0,
          frames: 1,
          elapsedMs: 10,
          msPerFrame: 10,
        },
      }),
    ],
    manifest: manifestFor(1),
    manifestPath: "manifest.json",
    mainSource: "main",
    currentSource: "current",
    maxMsPerFrame: 140,
    maxRegressionPct: 0.15,
  });
  assertEquals(mismatch.verdict, "fail");

  const slow = buildReport({
    clips: [clipResult({ id: "a" })],
    manifest: manifestFor(1),
    manifestPath: "manifest.json",
    mainSource: "main",
    currentSource: "current",
    maxMsPerFrame: 11,
    maxRegressionPct: 0.15,
  });
  assertEquals(slow.verdict, "fail");
  assertEquals(slow.perf.pass, false);
});

Deno.test("renderMarkdown has the clip, accuracy, coverage and perf sections", () => {
  const report = buildReport({
    clips: [clipResult({ id: "a" })],
    manifest: manifestFor(1),
    manifestPath: "manifest.json",
    mainSource: "main",
    currentSource: "current",
    maxMsPerFrame: 140,
    maxRegressionPct: 0.15,
  });
  const markdown = renderMarkdown(report);
  for (
    const heading of [
      "# Golden clip AB gate",
      "## Clips",
      "## Accuracy",
      "## Mode / language coverage",
      "## Perf",
    ]
  ) {
    assertEquals(markdown.includes(heading), true, heading);
  }
});
