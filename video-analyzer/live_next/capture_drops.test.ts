import { assertEquals } from "../../dev_deps.ts";
import {
  CAPTURE_DROP_WINDOW_MS,
  CaptureDropCounter,
  DSHOW_DROP,
  REPEATED_LOG,
} from "./capture_drops.ts";

const DROP_LINE =
  "[dshow @ 000001c8] real-time buffer [OBS Virtual Camera] [video input] too small or frames late! frame dropped!";
const REPEAT_LINE = "Last message repeated 7 times";

Deno.test("dshow drop lines are recognised, unrelated lines are not", () => {
  assertEquals(DSHOW_DROP.test(DROP_LINE), true);
  assertEquals(DSHOW_DROP.test("Last message repeated 3 times"), false);
  assertEquals(REPEATED_LOG.exec(REPEAT_LINE)?.[1], "7");
  assertEquals(REPEATED_LOG.exec("Last message repeated 1 time")?.[1], "1");
  assertEquals(REPEATED_LOG.test("v4l2: unrelated"), false);
});

Deno.test("capture drops count explicit lines and their repeats", () => {
  const counter = new CaptureDropCounter();
  assertEquals(counter.observe(DROP_LINE, 1000), 1);
  assertEquals(counter.observe(REPEAT_LINE, 1001), 7);
  assertEquals(counter.total, 8);
  assertEquals(counter.recent(1001), 8);
  // The 1546 explicit + 12148 repeats shape from the production log.
  counter.reset();
  for (let i = 0; i < 10; i++) counter.observe(DROP_LINE, 2000 + i);
  counter.observe("Last message repeated 40 times", 2010);
  assertEquals(counter.total, 50);
  assertEquals(counter.sample(2010), { total: 50, recent: 50 });
});

Deno.test("a repeat line is only attributed to a drop", () => {
  const counter = new CaptureDropCounter();
  // dshow warning followed by a repeat summary: not a frame drop.
  counter.observe("[dshow @ x] real-time buffer too small", 100);
  assertEquals(counter.observe(REPEAT_LINE, 200), 0);
  assertEquals(counter.total, 0);
  // A second summary line after a drop must not count twice.
  counter.observe(DROP_LINE, 300);
  assertEquals(counter.observe(REPEAT_LINE, 400), 7);
  assertEquals(counter.observe(REPEAT_LINE, 500), 0);
  assertEquals(counter.total, 8);
  assertEquals(counter.recent(500), 8);
});

Deno.test("the recent window forgets old drops but the total does not", () => {
  const counter = new CaptureDropCounter(CAPTURE_DROP_WINDOW_MS);
  counter.observe(DROP_LINE, 1000);
  counter.observe("Last message repeated 4 times", 1000);
  assertEquals(counter.recent(4000), 5);
  // First drop ages out just past the window; the total keeps it.
  assertEquals(counter.recent(1000 + CAPTURE_DROP_WINDOW_MS + 1), 0);
  assertEquals(counter.total, 5);
});

Deno.test("garbage repeat counts never poison the totals", () => {
  const counter = new CaptureDropCounter();
  counter.observe(DROP_LINE, 100);
  assertEquals(counter.observe("Last message repeated 0 times", 101), 0);
  assertEquals(
    counter.observe("Last message repeated 999999999999999999999 times", 102),
    0,
  );
  assertEquals(counter.total, 1);
  counter.reset();
  assertEquals(counter.total, 0);
  assertEquals(counter.recent(200), 0);
});
