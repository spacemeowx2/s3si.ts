import { assertEquals } from "../../dev_deps.ts";
import { matchModeText, ModeHintTracker } from "./mode_hint.ts";

Deno.test("mode hint reads the four ranked rules in zh/ja/en", () => {
  assertEquals(matchModeText("真格区域"), "zones");
  assertEquals(matchModeText("真格塔楼"), "tower");
  assertEquals(matchModeText("真格鱼虎"), "rainmaker");
  assertEquals(matchModeText("真格蛤蜊"), "clam");
  assertEquals(matchModeText("ガチエリア"), "zones");
  assertEquals(matchModeText("ガチヤグラ"), "tower");
  assertEquals(matchModeText("ガチホコ"), "rainmaker");
  assertEquals(matchModeText("ガチアサリ"), "clam");
  assertEquals(matchModeText("Splat Zones"), "zones");
  assertEquals(matchModeText("Tower Control"), "tower");
  assertEquals(matchModeText("Rainmaker"), "rainmaker");
  assertEquals(matchModeText("Clam Blitz"), "clam");
});

Deno.test("mode hint recognizes Turf War and ignores unrelated text", () => {
  assertEquals(matchModeText("ナワバリバトル"), "turf");
  assertEquals(matchModeText("Turf War"), "turf");
  assertEquals(matchModeText("涂地"), "turf");
  assertEquals(matchModeText("Splatted by the Rainmaker!"), "rainmaker");
  assertEquals(matchModeText("Anarchy Battle"), null);
  assertEquals(matchModeText(""), null);
  assertEquals(matchModeText("ステージ ユノハナ大渓谷"), null);
});

Deno.test("mode hint recovers the heavy Japanese RULE font", () => {
  assertEquals(matchModeText("ガチ木"), "rainmaker");
  assertEquals(matchModeText("ガチ木コ"), "rainmaker");
  assertEquals(matchModeText("州チホ"), "rainmaker");
  assertEquals(matchModeText("ガチホ"), "rainmaker");
  assertEquals(matchModeText("ガチ"), null);
  assertEquals(matchModeText("バトル"), null);
  assertEquals(matchModeText("Splat Zone"), "zones");
});

Deno.test("mode hint needs the same rule twice and survives battle resets", () => {
  const tracker = new ModeHintTracker();
  assertEquals(tracker.observe(10, "ガチホコ"), null);
  assertEquals(tracker.observe(11, "ガチホコ"), "rainmaker");
  assertEquals(tracker.mode, "rainmaker");
  // A new battle does not clear the rotation latch.
  assertEquals(tracker.mode, "rainmaker");
  // A different mode must be confirmed twice before it replaces the latch.
  assertEquals(tracker.observe(12, "ガチエリア"), "rainmaker");
  assertEquals(tracker.observe(13, "ガチエリア"), "zones");
  assertEquals(tracker.mode, "zones");
});

Deno.test("mode hint expires an old rotation after three hours", () => {
  const tracker = new ModeHintTracker();
  tracker.observe(0, "Tower Control");
  assertEquals(tracker.observe(1, "Tower Control"), "tower");
  // A stale latch is dropped before the new observation is counted.
  assertEquals(tracker.observe(3 * 3600 + 2, "Tower Control"), null);
  assertEquals(tracker.observe(3 * 3600 + 3, "Tower Control"), "tower");
});

Deno.test("mode hint can report Turf War so the objective stays null", () => {
  const tracker = new ModeHintTracker();
  tracker.observe(0, "Turf War");
  assertEquals(tracker.observe(1, "Turf War"), "turf");
  assertEquals(tracker.mode, null);
  assertEquals(tracker.hint, "turf");
  tracker.clear();
  assertEquals(tracker.hint, null);
});
