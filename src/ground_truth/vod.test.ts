import { assert, assertEquals } from "../../dev_deps.ts";
import {
  buildReproManifest,
  buildYtDlpArgs,
  feedbackNeedsReview,
  type FeedbackSample,
  formatVodTimestamp,
  isAllowedVodUrl,
  parseVodTimestamp,
} from "./vod.ts";

function sample(extra: Partial<FeedbackSample> = {}): FeedbackSample {
  return {
    sample_id: "sample-12345678",
    created_at: "2026-12-10T10:00:00.000Z",
    reasons: [],
    note: "",
    vod_url: "",
    vod_timestamp: "",
    match: {
      duration_s: 240,
      recognized: { kills: 4, deaths: 2, assists: 1, specials: 2 },
      truth: { kills: 5, deaths: 2, assists: 1, specials: 2 },
      diff: { kills: -1, deaths: 0, assists: 0, specials: 0 },
      events: [{ t: 42, kind: "kill", kills: 2, deaths: 0, assists: 0 }],
    },
    ...extra,
  };
}

Deno.test("vod timestamps accept MM:SS and H:MM:SS", () => {
  assertEquals(parseVodTimestamp("12:34"), 754);
  assertEquals(parseVodTimestamp("1:23:45"), 5025);
  assertEquals(parseVodTimestamp("90"), 90);
  assertEquals(parseVodTimestamp("  "), null);
  assertEquals(parseVodTimestamp("12:99"), null);
  assertEquals(parseVodTimestamp("1:99:00"), null);
  assertEquals(parseVodTimestamp("abc"), null);
  assertEquals(formatVodTimestamp(754), "12:34");
  assertEquals(formatVodTimestamp(5025), "1:23:45");
});

Deno.test("only known VOD hosts are accepted", () => {
  assert(isAllowedVodUrl("https://www.bilibili.com/video/BV1xx411c7mD"));
  assert(isAllowedVodUrl("https://b23.tv/abc"));
  assert(isAllowedVodUrl("https://youtu.be/dQw4w9WgXcQ"));
  assert(isAllowedVodUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"));
  assert(isAllowedVodUrl("https://www.twitch.tv/videos/123456"));
  assert(!isAllowedVodUrl("https://example.com/video"));
  assert(!isAllowedVodUrl("ftp://youtube.com/watch?v=1"));
  assert(!isAllowedVodUrl("javascript:alert(1)"));
  assert(!isAllowedVodUrl("youtube.com/watch?v=1"));
  assert(!isAllowedVodUrl("https://notyoutube.com/watch?v=1"));
});

Deno.test("a sample needs review when it has a VOD, reasons or a mismatch", () => {
  assert(feedbackNeedsReview(sample({ vod_url: "https://youtu.be/x" })));
  assert(feedbackNeedsReview(sample({ reasons: ["missed_kill"] })));
  assert(feedbackNeedsReview(sample()));
  const clean = sample({
    match: {
      diff: { kills: 0, deaths: 0, assists: 0, specials: 0 },
      recognized: { kills: 5 },
      truth: { kills: 5 },
    },
  });
  assert(!feedbackNeedsReview(clean));
});

Deno.test("manifest keeps VOD offsets and mismatch errors", () => {
  const manifest = buildReproManifest(
    [
      sample({
        sample_id: "b",
        vod_url: "https://youtu.be/x",
        vod_timestamp: "1:23:45",
      }),
      sample({
        sample_id: "a",
        created_at: "2026-12-11T00:00:00.000Z",
        reasons: ["missed_kill"],
      }),
      sample({
        sample_id: "clean",
        match: { diff: { kills: 0 }, recognized: {}, truth: {} },
        reasons: [],
      }),
    ],
    { source: "test", generatedAt: "2026-12-12T00:00:00.000Z" },
  );
  assertEquals(manifest.total, 2);
  assertEquals(manifest.items[0].sample_id, "a");
  const vod = manifest.items.find((item) => item.sample_id === "b")!;
  assertEquals(vod.start_sec, 5025);
  assertEquals(vod.end_sec, 5025 + 240 + 90);
  assertEquals(vod.errors, ["kills-1"]);
});

Deno.test("yt-dlp args use a section unless the whole VOD is requested", () => {
  const item = {
    sample_id: "sample-12345678",
    vod_url: "https://youtu.be/x",
    start_sec: 754,
    end_sec: 1084,
  };
  const section = buildYtDlpArgs(item, "/tmp/vods/");
  assertEquals(section[0], "--no-playlist");
  const index = section.indexOf("--download-sections");
  assert(index > 0);
  assertEquals(section[index + 1], "*12:34-18:04");
  assertEquals(section.at(-1), "https://youtu.be/x");
  const whole = buildYtDlpArgs(item, "/tmp/vods", { whole: true });
  assert(!whole.includes("--download-sections"));
});
