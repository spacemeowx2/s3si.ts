import { assertEquals } from "../../dev_deps.ts";
import { cameraFilterGraph } from "./camera.ts";
import {
  estimateHudOffset,
  estimateMedianOffset,
  type HudDetection,
  HudOffsetAggregator,
  NOMINAL_ICON_XS,
  NOMINAL_ICON_Y,
} from "./layout.ts";

function icon(
  cx: number,
  cy: number,
  conf = 0.9,
  cls = 0,
): HudDetection {
  return { cls, conf, cx, cy, w: 40, h: 40 };
}

function nominalIcons(): HudDetection[] {
  return NOMINAL_ICON_XS.map((x, index) =>
    icon(x, NOMINAL_ICON_Y, 0.9, index < 4 ? 0 : 1)
  );
}

Deno.test("estimateHudOffset: nominal icons give a zero offset", () => {
  const cal = estimateHudOffset(nominalIcons());
  assertEquals(cal?.dx, 0);
  assertEquals(cal?.dy, 0);
  assertEquals(cal?.matched, 8);
});

Deno.test("estimateHudOffset: median recovers a shift with one wild outlier", () => {
  const shifted = NOMINAL_ICON_XS.map((x, index) =>
    icon(x + 14, NOMINAL_ICON_Y - 8, 0.8, index < 4 ? 0 : 1)
  );
  // Inside the HUD band and far outside every tolerance window.
  shifted.push(icon(1000, 60, 0.99));
  const cal = estimateHudOffset(shifted);
  assertEquals(cal?.dx, 14);
  assertEquals(cal?.dy, -8);
  assertEquals(cal?.matched, 8);
});

Deno.test("estimateHudOffset: sub-two-pixel jitter snaps to zero", () => {
  const jittered = NOMINAL_ICON_XS.map((x, index) =>
    icon(x + (index % 2 === 0 ? 1 : -1), NOMINAL_ICON_Y + (index % 3 - 1))
  );
  const cal = estimateHudOffset(jittered);
  assertEquals(cal?.dx, 0);
  assertEquals(cal?.dy, 0);
  assertEquals(cal?.matched, 8);
});

Deno.test("estimateHudOffset: fewer than four matches returns null", () => {
  const onlyThree = nominalIcons().slice(0, 3);
  assertEquals(estimateHudOffset(onlyThree), null);
});

Deno.test("estimateMedianOffset: median over noisy frames ignores one outlier", () => {
  const samples = [
    { dx: 10, dy: -6 },
    { dx: 12, dy: -5 },
    { dx: 9, dy: -7 },
    { dx: 11, dy: -6 },
    { dx: 60, dy: 40 },
  ];
  assertEquals(estimateMedianOffset(samples), { dx: 11, dy: -6 });
});

Deno.test("estimateMedianOffset: snaps small jitter and clamps large offsets", () => {
  assertEquals(estimateMedianOffset([{ dx: 1, dy: -2 }]), { dx: 0, dy: 0 });
  assertEquals(estimateMedianOffset([{ dx: 120, dy: -90 }]), {
    dx: 80,
    dy: -60,
  });
});

Deno.test("HudOffsetAggregator waits for the target frames", () => {
  const aggregator = new HudOffsetAggregator(3);
  aggregator.add({ dx: 8, dy: 2 });
  aggregator.add({ dx: 9, dy: 3 });
  assertEquals(aggregator.ready, false);
  assertEquals(aggregator.count, 2);
  assertEquals(aggregator.estimate(), null);
  aggregator.add({ dx: 10, dy: 4 });
  assertEquals(aggregator.ready, true);
  assertEquals(aggregator.estimate(), { dx: 9, dy: 3 });
});

Deno.test("cameraFilterGraph shifts crops by the layout offset", () => {
  const graph = cameraFilterGraph(10, true, { dx: 20, dy: -10 });
  assertEquals(graph.includes("crop=170:70:898:24"), true);
  assertEquals(graph.includes("crop=335:90:1585:942"), true);
  assertEquals(graph.includes("crop=430:230:765:275"), true);
  assertEquals(graph.includes("crop=599:278:706:780"), true);
  // The top crop's y clamps at 0, not -10.
  assertEquals(graph.includes("crop=1120:120:420:0"), true);
  assertEquals(graph.includes("crop=460:330:1460:0"), true);
});

Deno.test("cameraFilterGraph clamps crops at the frame edges", () => {
  const low = cameraFilterGraph(10, true, { dx: -1000, dy: -1000 });
  assertEquals(low.includes("crop=170:70:0:0"), true);
  assertEquals(low.includes("crop=1120:120:0:0"), true);

  const high = cameraFilterGraph(10, true, { dx: 1000, dy: 1000 });
  assertEquals(high.includes("crop=170:70:1750:1010"), true);
  assertEquals(high.includes("crop=335:90:1585:990"), true);
  assertEquals(high.includes("crop=430:230:1490:850"), true);
  assertEquals(high.includes("crop=599:278:1321:802"), true);
  assertEquals(high.includes("crop=1120:120:800:960"), true);
  assertEquals(high.includes("crop=460:330:1460:750"), true);
});

Deno.test("cameraFilterGraph without an offset keeps the nominal graph", () => {
  const graph = cameraFilterGraph(10, true);
  assertEquals(graph.includes("crop=170:70:878:34"), true);
  assertEquals(graph.includes("crop=1120:120:400:0"), true);
});
