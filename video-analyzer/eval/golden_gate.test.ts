import { rejects } from "node:assert/strict";
import { join } from "node:path";
import { assertEquals } from "../../dev_deps.ts";
import { counts, exact, median, resolveClip, runClip } from "./golden_gate.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1",
);
const MANIFEST = join(ROOT, "eval", "golden_clips.json");

Deno.test("golden manifest has 13 clips and covers the required modes/languages", async () => {
  const manifest = JSON.parse(await Deno.readTextFile(MANIFEST)) as {
    required_modes: string[];
    required_languages: string[];
    clips: Array<{ mode: string; language: string }>;
  };
  assertEquals(manifest.clips.length, 13);
  for (const mode of manifest.required_modes) {
    assertEquals(manifest.clips.some((c) => c.mode === mode), true, mode);
  }
  for (const language of manifest.required_languages) {
    assertEquals(
      manifest.clips.some((c) => c.language === language),
      true,
      language,
    );
  }
});

Deno.test("counts reads result totals, event rows and splats+assists", () => {
  assertEquals(counts({ result: { personal_kills: 9, personal_deaths: 8 } }), {
    kills: 9,
    assists: null,
    deaths: 8,
  });
  assertEquals(
    counts({
      result: { splats_and_assists: 16, deaths: 7 },
      events: [{ event: "kill" }, { event: "kill" }, { event: "death" }],
    }),
    { kills: 2, assists: 14, deaths: 7 },
  );
  assertEquals(
    counts({
      events: [{ event: "kill" }, { event: "assist" }, { event: "death" }],
    }),
    { kills: 1, assists: 1, deaths: 1 },
  );
  assertEquals(
    counts({
      result: { kills: 5, assists: 2, deaths: 3 },
      events: [],
    }),
    { kills: 5, assists: 2, deaths: 3 },
  );
});

Deno.test("exact ignores unknown truth fields and median ignores empty timings", () => {
  assertEquals(
    exact(
      { kills: 10, assists: null, deaths: 7 },
      { kills: 10, assists: 0, deaths: 7, ms: 10 },
    ),
    true,
  );
  assertEquals(
    exact(
      { kills: 10, assists: null, deaths: 7 },
      { kills: 9, assists: 0, deaths: 7, ms: 10 },
    ),
    false,
  );
  assertEquals(median([null, 12, 8, 10]), 10);
  assertEquals(median([]), null);
});

Deno.test("resolveClip distinguishes env, local, LAN and missing media", async () => {
  const root = await Deno.makeTempDir({ prefix: "golden-media-" });
  const key = "S3SI_GOLDEN_TEST_CLIP";
  try {
    await Deno.mkdir(join(root, "recordings"), { recursive: true });
    await Deno.writeTextFile(join(root, "recordings", "clip.mkv"), "");
    const clip = {
      id: "m",
      language: "ja",
      mode: "turf_war",
      truth: null,
      media: { env: key, local: ["recordings/clip.mkv"] },
    };
    assertEquals((await resolveClip(root, clip)).media !== null, true);

    Deno.env.set(key, join(root, "recordings", "clip.mkv"));
    assertEquals((await resolveClip(root, clip)).media !== null, true);
    Deno.env.delete(key);

    const missing = await resolveClip(root, {
      ...clip,
      media: { local: ["recordings/nope.mkv"], lan: ["SpaceI5-950/nope.mkv"] },
    });
    assertEquals(missing.media, null);
  } finally {
    Deno.env.delete(key);
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("resolveClip finds the persistent media dir and truth override", async () => {
  const root = await Deno.makeTempDir({ prefix: "golden-root-" });
  const media = await Deno.makeTempDir({ prefix: "golden-media-dir-" });
  const key = "S3SI_GOLDEN_MEDIA_DIR";
  const previous = Deno.env.get(key);
  try {
    await Deno.writeTextFile(join(media, "clip.mkv"), "");
    await Deno.mkdir(join(media, "truth"), { recursive: true });
    await Deno.writeTextFile(join(media, "truth", "clip.json"), "{}");
    Deno.env.set(key, media);
    const resolved = await resolveClip(root, {
      id: "clip",
      language: "ja",
      mode: "splat_zones",
      truth: "truth/clip.json",
      media: { local: ["clip.mkv"] },
    });
    assertEquals(resolved.media, join(media, "clip.mkv"));
    assertEquals(resolved.truth, join(media, "truth", "clip.json"));
  } finally {
    if (previous === undefined) Deno.env.delete(key);
    else Deno.env.set(key, previous);
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
    await Deno.remove(media, { recursive: true }).catch(() => undefined);
  }
});

import {
  completeCounts,
  expected,
  scoreClip,
  suiteDigest,
} from "./release_suite.ts";
import suite from "./release_suite.json" with { type: "json" };

Deno.test("release corpus separates incomplete recordings and protects validation holdouts", () => {
  assertEquals(expected, { full: 12, partial: 1, validation: 4 });
  const corpus = [...suite.full, ...suite.partial, ...suite.validation];
  assertEquals(new Set(corpus.map((e) => e.head_1mb_sha256)).size, 17);
  assertEquals(new Set(corpus.map((e) => e.truth_sha256)).size, 17);
  assertEquals(suite.partial[0].offset_seconds, 117);
  assertEquals(
    suiteDigest,
    "8068eed54ba12e5c33fcf5c5a839d98665631049ee28aaace9cf9e09576bcb00",
  );
  assertEquals(median([1, 10, 2, 9]), 5.5);
});

Deno.test("release scoring: baseline parity cannot conceal a full-match error or a truncated pair", () => {
  const truth = { kills: 9, deaths: 5, assists: 1 };
  const ref = {
    ...truth,
    kills: 4,
    deaths: 3,
    assists: 0,
    frames: 100,
    sessions: 1,
    ms: 10,
  };
  assertEquals(scoreClip("full", truth, ref, ref), "full-match count mismatch");
  assertEquals(scoreClip("partial", truth, ref, ref), null);
  assertEquals(
    scoreClip("partial", truth, { ...ref, assists: 1 }, ref),
    "recorded segment changed",
  );
  for (
    const changes of [
      { sessions: 0 },
      { sessions: 2 },
      { frames: 0 },
      { frames: 99 },
      { ms: Infinity },
      { kills: -1 },
      { assists: null },
    ]
  ) {
    assertEquals(
      scoreClip("partial", truth, { ...ref, ...changes }, ref) === null,
      false,
    );
  }
  assertEquals(scoreClip("partial", truth, ref, null) === null, false);
  assertEquals(completeCounts({ ...truth, assists: 0 }), true);
  assertEquals(
    scoreClip("validation", truth, { ...ref, kills: 8, assists: 2 }, ref),
    null,
  );
  assertEquals(
    scoreClip("validation", truth, { ...ref, kills: 9, assists: 3 }, ref),
    "validation error increased",
  );
  assertEquals(
    scoreClip("validation", truth, { ...ref, kills: 9, assists: 1 }, null) ===
      null,
    false,
  );
});

Deno.test("golden runner checks a separate event file for each side including zero counts", async () => {
  const root = await Deno.makeTempDir();
  try {
    const dir = join(root, "video-analyzer", "live_next");
    const path = join(dir, "run_file.ts");
    await Deno.mkdir(dir, { recursive: true });
    const out = join(root, "out");
    await Deno.mkdir(out);
    const clip = {
      id: "fixture",
      mode: "tower_control",
      language: "ja",
      truth: null,
      media: {},
    };
    const stub = `
   const out=Deno.args[Deno.args.indexOf("--out")+1];
   await Deno.writeTextFile(out, ["session_start","kill","session_end"].map(event=>JSON.stringify({event})).join("\\n"));
   console.log(JSON.stringify({kills:1,deaths:0,assists:0,sessions:1,state:{frames:100}}));
   `;
    await Deno.writeTextFile(path, stub);
    const run = () => runClip(root, clip, "fixture", out, 5, false, false);
    const result = await run();
    assertEquals([result.kills, result.deaths, result.assists, result.frames], [
      1,
      0,
      0,
      100,
    ]);
    for (
      const s of [
        stub.replace(',"session_end"', ""),
        stub.replace("kills:1", "kills:2"),
        stub.replace("deaths:0,", ""),
      ]
    ) {
      await Deno.writeTextFile(path, s);
      await rejects(run, /disagree/);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
