import { assert, assertEquals } from "../../dev_deps.ts";
import {
  checkClip,
  mediaNameFromClipId,
  SMOKE_CLIPS,
  type SmokeEvent,
  smokeTable,
  type SmokeTruth,
} from "./smoke_5clip.ts";

const TRUTH: SmokeTruth = { kills: 4, deaths: 2 };

const events = (...rows: SmokeEvent[]): SmokeEvent[] => rows;

const goodEvents = events(
  { event: "session_start", t: 40 },
  { event: "kill", t: 60.5, victim_id: 1, victim: "alpha", kills: 1 },
  { event: "death", t: 74.5, deaths: 1 },
  { event: "death_end", t: 80, duration: 5.5 },
  { event: "kill", t: 101.5, victim_id: 2, victim: "beta", kills: 2 },
  { event: "death", t: 120, deaths: 2 },
  { event: "kill", t: 130, victim_id: 1, victim: "alpha", kills: 3 },
  { event: "kill", t: 150, victim_id: 3, victim: "gamma", kills: 4 },
  { event: "session_end", t: 190 },
);

function check(overrides: Partial<Parameters<typeof checkClip>[0]> = {}) {
  return checkClip({
    id: "jp1",
    clip_id: "2026-12-09-13-19-25",
    truth: TRUTH,
    deaths: 2,
    sessions: 1,
    ms_per_frame: 12,
    events: goodEvents,
    ...overrides,
  });
}

Deno.test("passing clip has zero anomalies and exact death error", () => {
  const verdict = check();
  assertEquals(verdict.status, "pass");
  assertEquals(verdict.anomalies, []);
  assertEquals(verdict.death_error, 0);
  assertEquals(verdict.kills, 4);
  assertEquals(verdict.deaths, 2);
  assertEquals(verdict.sessions, 1);
});

Deno.test("death mismatch fails with the offending timestamp", () => {
  const verdict = check({ deaths: 1 });
  assertEquals(verdict.status, "fail");
  assertEquals(verdict.death_error, -1);
  const anomaly = verdict.anomalies.find((item) =>
    item.kind === "death_mismatch"
  );
  assert(anomaly);
  assertEquals(anomaly.at, 120);
  assert(anomaly.detail.includes("truth 2"));
});

Deno.test("summary and event death streams must agree", () => {
  const verdict = check({
    deaths: 2,
    events: goodEvents.filter((event) =>
      !(event.event === "death" && event.t === 120)
    ),
  });
  const anomaly = verdict.anomalies.find((item) =>
    item.kind === "death_stream_mismatch"
  );
  assert(anomaly);
  assertEquals(verdict.status, "fail");
});

Deno.test("negative duration fails at the event timestamp", () => {
  const verdict = check({
    events: events(
      { event: "session_start", t: 1 },
      { event: "death", t: 10, deaths: 1 },
      { event: "death", t: 20, deaths: 2 },
      { event: "death_end", t: 25, duration: -1.5 },
      { event: "session_end", t: 30 },
    ),
  });
  assertEquals(verdict.status, "fail");
  const anomaly = verdict.anomalies.find((item) =>
    item.kind === "negative_duration"
  );
  assert(anomaly);
  assertEquals(anomaly.at, 25);
  assert(anomaly.detail.includes("-1.5"));
});

Deno.test("a kill card that repeats at an earlier timestamp fails", () => {
  const verdict = check({
    events: events(
      { event: "session_start", t: 1 },
      { event: "kill", t: 100, victim_id: 7, victim: "alpha" },
      { event: "death", t: 110, deaths: 1 },
      { event: "kill", t: 80, victim_id: 7, victim: "alpha" },
      { event: "death", t: 120, deaths: 2 },
      { event: "session_end", t: 130 },
    ),
  });
  const anomaly = verdict.anomalies.find((item) =>
    item.kind === "kill_time_reversal"
  );
  assert(anomaly);
  assertEquals(anomaly.at, 80);
  assert(anomaly.detail.includes("id:7"));
});

Deno.test("same card is detected by victim name when no id is present", () => {
  const verdict = check({
    events: events(
      { event: "session_start", t: 1 },
      { event: "kill", t: 100, victim: "  Alpha " },
      { event: "death", t: 110, deaths: 1 },
      { event: "kill", t: 100, victim: "alpha" },
      { event: "death", t: 120, deaths: 2 },
      { event: "session_end", t: 130 },
    ),
  });
  const anomaly = verdict.anomalies.find((item) =>
    item.kind === "kill_time_reversal"
  );
  assert(anomaly);
  assertEquals(anomaly.at, 100);
  assert(anomaly.detail.includes("name:alpha"));
});

Deno.test("a later kill of the same card is legitimate", () => {
  const verdict = check({
    events: events(
      { event: "session_start", t: 1 },
      { event: "kill", t: 50, victim_id: 2, victim: "alpha" },
      { event: "death", t: 60, deaths: 1 },
      { event: "death", t: 70, deaths: 2 },
      { event: "kill", t: 90, victim_id: 2, victim: "alpha" },
      { event: "session_end", t: 100 },
    ),
  });
  assertEquals(verdict.status, "pass");
});

Deno.test("more than one session fails", () => {
  const verdict = check({ sessions: 2 });
  const anomaly = verdict.anomalies.find((item) =>
    item.kind === "session_count"
  );
  assert(anomaly);
  assertEquals(verdict.status, "fail");
});

Deno.test("missing truth fails instead of silently passing", () => {
  const verdict = check({ truth: null });
  assertEquals(verdict.status, "fail");
  assert(verdict.anomalies.some((item) => item.kind === "truth_missing"));
});

Deno.test("the table carries every column and anomaly timestamp", () => {
  const verdict = check({ deaths: 1 });
  const table = smokeTable([verdict]);
  assert(table.includes("| clip | K/truth | D/truth | sessions |"));
  assert(table.includes("`jp1`"));
  assert(table.includes("1/2"));
  assert(table.includes("death_mismatch@120.0"));
  assert(table.includes("| 1 |"));
});

Deno.test("the fixed smoke set is five unique high-signal clips", () => {
  assertEquals(SMOKE_CLIPS.length, 5);
  assertEquals(new Set(SMOKE_CLIPS.map((clip) => clip.id)).size, 5);
  assertEquals(new Set(SMOKE_CLIPS.map((clip) => clip.clip_id)).size, 5);
  assertEquals(
    SMOKE_CLIPS.map((clip) => clip.id),
    ["jp1", "08-14", "12-06", "11-43", "en1"],
  );
});

Deno.test("CLI reports missing_local_media without failing CI", async () => {
  const out = await Deno.makeTempDir({ prefix: "smoke-5clip-" });
  const script = new URL("./smoke_5clip.ts", import.meta.url);
  const result = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      script.pathname,
      "--media-root",
      "/nonexistent-smoke-media-root",
      "--out",
      out,
      "--json",
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(result.code, 0);
  const report = JSON.parse(new TextDecoder().decode(result.stdout)) as {
    verdict: string;
    reasons: string[];
  };
  assertEquals(report.verdict, "missing_local_media");
  assert(report.reasons[0].includes("missing_local_media"));
});

Deno.test("fallback media names mirror the recording timestamps", () => {
  assertEquals(
    mediaNameFromClipId("2026-12-09-13-19-25"),
    "2026-12-09 13-19-25.mkv",
  );
  assertEquals(mediaNameFromClipId("golden-sz-zh"), "golden-sz-zh.mkv");
});
