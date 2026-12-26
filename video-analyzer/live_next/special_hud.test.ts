import { assertEquals } from "../../dev_deps.ts";
import { TOP_HI_H, TOP_HI_W, TOP_TILE_H, TOP_TILE_W } from "./camera.ts";
import {
  cleanKiller,
  readSpecialTiles,
  type SpecialEvent,
  SpecialHudTracker,
  type SpecialTileRead,
  type WipeoutEvent,
  WipeoutLatch,
} from "./special_hud.ts";

type TilePaint = "idle" | "ready" | "dead";

/** One packed native top strip with the given paint per slot. */
function strip(paints: readonly TilePaint[]): Uint8Array {
  const data = new Uint8Array(TOP_HI_W * TOP_HI_H * 3);
  for (let index = 0; index < 8; index++) {
    const paint = paints[index] ?? "idle";
    const x0 = (index % 4) * TOP_TILE_W;
    const y0 = Math.floor(index / 4) * TOP_TILE_H;
    for (let y = y0; y < y0 + TOP_TILE_H; y++) {
      for (let x = x0; x < x0 + TOP_TILE_W; x++) {
        const i = (y * TOP_HI_W + x) * 3;
        // A saturated plate patch keeps the "tile is drawn" gate true; the
        // rest is the state being painted.
        const plate = y > y0 + 60 && y < y0 + 96 && x > x0 + 20 &&
          x < x0 + 118;
        if (paint === "dead") {
          data[i] = 18;
          data[i + 1] = 18;
          data[i + 2] = 22;
        } else if (paint === "ready") {
          // Pale bloom around/over the plate, with the plate still painted.
          if (plate) {
            data[i] = 60;
            data[i + 1] = 90;
            data[i + 2] = 210;
          } else {
            data[i] = 238;
            data[i + 1] = 240;
            data[i + 2] = 244;
          }
        } else {
          data[i] = 30;
          data[i + 1] = 60;
          data[i + 2] = 200;
        }
      }
    }
  }
  return data;
}

function reads(
  self: readonly TilePaint[],
  enemy: readonly TilePaint[] = ["idle", "idle", "idle", "idle"],
): SpecialTileRead[] {
  const parsed = readSpecialTiles(strip([...self, ...enemy]));
  if (!parsed) throw new Error("strip did not parse");
  return parsed;
}

Deno.test("readSpecialTiles reads eight tiles and rejects a short buffer", () => {
  const parsed = readSpecialTiles(strip(["idle"]));
  assertEquals(parsed?.length, 8);
  assertEquals(readSpecialTiles(new Uint8Array(16)), null);
  const idle = readSpecialTiles(strip(["idle"]))!;
  const ready = readSpecialTiles(strip(["ready"]))!;
  const dead = readSpecialTiles(strip(["dead"]))!;
  assertEquals(idle[0].glow < 0.2, true);
  assertEquals(ready[0].glow > 0.5, true);
  assertEquals(ready[0].plate > 0.06, true);
  assertEquals(dead[0].dark > 0.9, true);
});

Deno.test("special tracker: ready then used, with a per-row bloom reference", () => {
  const tracker = new SpecialHudTracker();
  let t = 0;
  const events: SpecialEvent[] = [];
  const step = (paints: readonly TilePaint[], dt = 0.1) => {
    t += dt;
    events.push(...tracker.observe(t, reads(paints)));
  };
  // Idle for a second: nothing may fire.
  for (let i = 0; i < 10; i++) step(["idle"]);
  assertEquals(events.length, 0);
  // Slot 1 becomes ready: three confirmed frames.
  for (let i = 0; i < 5; i++) step(["idle", "ready", "idle", "idle"]);
  assertEquals(events.filter((e) => e.type === "special_ready").length, 1);
  assertEquals(
    events.find((e) => e.type === "special_ready")?.side,
    "self",
  );
  assertEquals(events.find((e) => e.type === "special_ready")?.slot, 1);
  assertEquals(tracker.state().self, [false, true, false, false]);
  // Back to idle and hold past the ready-hold and used-hold windows.
  for (let i = 0; i < 20; i++) step(["idle"]);
  const used = events.filter((e) => e.type === "special_used");
  assertEquals(used.length, 1);
  assertEquals(used[0].slot, 1);
  assertEquals(tracker.state().selfCount, 0);
});

Deno.test("special tracker: a one-frame glow blink is not a ready edge", () => {
  const tracker = new SpecialHudTracker();
  let t = 0;
  const events: SpecialEvent[] = [];
  const step = (paints: readonly TilePaint[]) => {
    t += 0.1;
    events.push(...tracker.observe(t, reads(paints)));
  };
  step(["ready"]);
  step(["idle"]);
  step(["ready"]);
  step(["idle"]);
  assertEquals(events.length, 0);
  assertEquals(tracker.state().selfCount, 0);
});

Deno.test("special tracker: a one-frame drop does not fire special_used", () => {
  const tracker = new SpecialHudTracker();
  let t = 0;
  const events: SpecialEvent[] = [];
  const step = (paints: readonly TilePaint[]) => {
    t += 0.1;
    events.push(...tracker.observe(t, reads(paints)));
  };
  for (let i = 0; i < 5; i++) step(["ready"]);
  assertEquals(events.filter((e) => e.type === "special_ready").length, 1);
  step(["idle"]);
  step(["ready"]);
  step(["ready"]);
  assertEquals(events.filter((e) => e.type === "special_used").length, 0);
  assertEquals(tracker.state().self[0], true);
});

Deno.test("special tracker: the open X-map pauses the machine", () => {
  const tracker = new SpecialHudTracker();
  let t = 0;
  const events: SpecialEvent[] = [];
  for (let i = 0; i < 5; i++) {
    t += 0.1;
    events.push(...tracker.observe(t, reads(["ready"])));
  }
  assertEquals(events.length, 1);
  // X-map open for 4 s: no evidence, no events, state frozen.
  for (let i = 0; i < 40; i++) {
    t += 0.1;
    events.push(...tracker.observe(t, reads(["idle"]), { paused: true }));
  }
  assertEquals(events.length, 1);
  assertEquals(tracker.state().self[0], true);
  // A pause is not a sustained drop: the resumed idle frame must not count as
  // an immediate used event either.
  t += 0.1;
  const resumed = tracker.observe(t, reads(["idle"]));
  assertEquals(resumed.length, 0);
});

Deno.test("special tracker: death while ready emits death_with_special once", () => {
  const tracker = new SpecialHudTracker();
  let t = 0;
  const events: SpecialEvent[] = [];
  const alive = ["A", "A", "A", "A", "A", "A", "A", "A"];
  for (let i = 0; i < 5; i++) {
    t += 0.1;
    events.push(
      ...tracker.observe(t, reads(["ready"]), { alive, personalSlot: 0 }),
    );
  }
  const dead = ["D", "A", "A", "A", "A", "A", "A", "A"];
  for (let i = 0; i < 5; i++) {
    t += 0.1;
    events.push(
      ...tracker.observe(t, reads(["dead"]), {
        alive: dead,
        personalSlot: 0,
      }),
    );
  }
  const deaths = events.filter((e) => e.type === "death_with_special");
  assertEquals(deaths.length, 1);
  assertEquals(deaths[0].slot, 0);
  assertEquals(deaths[0].side, "self");
  assertEquals(deaths[0].personal, true);
  // The ready state survives the death: dying does not empty the gauge.
  assertEquals(tracker.state().self[0], true);
  // Respawn: no duplicate death and no immediate false "used".
  const back = ["A", "A", "A", "A", "A", "A", "A", "A"];
  for (let i = 0; i < 3; i++) {
    t += 0.1;
    events.push(...tracker.observe(t, reads(["ready"]), { alive: back }));
  }
  assertEquals(
    events.filter((e) => e.type === "death_with_special").length,
    1,
  );
  assertEquals(events.filter((e) => e.type === "special_used").length, 0);
});

Deno.test("wipeout latch debounces the zero count and cools each wave down", () => {
  const latch = new WipeoutLatch({ confirmSeconds: 0.3, cooldownSeconds: 10 });
  const events: WipeoutEvent[] = [];
  // 4v4 -> 3v4 -> 4v4: no wipeout.
  events.push(...latch.update(0.0, { self: 4, enemy: 4 }));
  events.push(...latch.update(0.1, { self: 3, enemy: 4 }));
  events.push(...latch.update(0.2, { self: 4, enemy: 4 }));
  assertEquals(events.length, 0);
  // Enemy team goes to zero and stays there: one event, after the debounce.
  events.push(...latch.update(1.0, { self: 4, enemy: 0 }));
  assertEquals(events.length, 0);
  events.push(...latch.update(1.2, { self: 4, enemy: 0 }));
  assertEquals(events.length, 0);
  events.push(...latch.update(1.4, { self: 4, enemy: 0 }));
  assertEquals(events.length, 1);
  assertEquals(events[0].side, "enemy");
  // The same wave cannot fire again while it stays at zero.
  events.push(...latch.update(2.0, { self: 4, enemy: 0 }));
  events.push(...latch.update(3.0, { self: 4, enemy: 0 }));
  assertEquals(events.length, 1);
  // A respawned enemy, then a second wave after the cooldown fires again.
  events.push(...latch.update(4.0, { self: 4, enemy: 2 }));
  events.push(...latch.update(20.0, { self: 4, enemy: 0 }));
  events.push(...latch.update(20.5, { self: 4, enemy: 0 }));
  assertEquals(events.length, 2);
  assertEquals(events[1].side, "enemy");
  // Our own wipeout is reported with its own side.
  events.push(...latch.update(21.0, { self: 0, enemy: 3 }));
  events.push(...latch.update(21.5, { self: 0, enemy: 3 }));
  assertEquals(events[2].side, "self");
});

Deno.test("wipeout latch never fires from a pre-battle zero", () => {
  // The top HUD fades in: every slot can read dead for longer than the
  // debounce before the first alive frame.  That zero is not a wipeout.
  const latch = new WipeoutLatch({ confirmSeconds: 0.3, cooldownSeconds: 10 });
  const events: WipeoutEvent[] = [];
  for (let t = 0; t < 3; t += 0.1) {
    events.push(...latch.update(t, { self: 0, enemy: 0 }, true));
  }
  assertEquals(events.length, 0);
  // Once each side has been seen alive, a later wave does fire.
  events.push(...latch.update(4, { self: 4, enemy: 4 }, true));
  events.push(...latch.update(5, { self: 4, enemy: 0 }, true));
  events.push(...latch.update(5.4, { self: 4, enemy: 0 }, true));
  assertEquals(events.length, 1);
  assertEquals(events[0].side, "enemy");
  // reset() forgets that evidence: the next battle's fade-in is safe again.
  latch.reset();
  for (let t = 10; t < 13; t += 0.1) {
    events.push(...latch.update(t, { self: 0, enemy: 0 }, true));
  }
  assertEquals(events.length, 1);
});

Deno.test("wipeout latch ignores frames outside an open battle", () => {
  const latch = new WipeoutLatch();
  // The 4v4 start is only evidence while the battle is open.
  latch.update(0, { self: 4, enemy: 4 }, false);
  assertEquals(latch.update(0.5, { self: 4, enemy: 4 }, true).length, 0);
  // A closed battle (map, result, menu) can show zero and must not fire.
  assertEquals(latch.update(1, { self: 0, enemy: 4 }, false).length, 0);
  assertEquals(latch.update(1.6, { self: 0, enemy: 4 }, false).length, 0);
  // Reopened, the same zero is a real wave after the debounce.
  assertEquals(latch.update(2, { self: 0, enemy: 4 }, true).length, 0);
  assertEquals(latch.update(2.4, { self: 0, enemy: 4 }, true).length, 1);
});

Deno.test("cleanKiller strips the Chinese death-banner frame", () => {
  assertEquals(cleanKiller("被 小王 击倒", "zh-Hans"), "小王");
  assertEquals(cleanKiller("被对手击倒了", "zh-Hans"), "对手");
  assertEquals(cleanKiller("因 墨汁 而阵亡", "zh-Hans"), "墨汁");
  assertEquals(cleanKiller("击倒", "zh-Hans"), null);
  assertEquals(cleanKiller("", "zh-Hans"), null);
  assertEquals(cleanKiller(null, "zh-Hans"), null);
});

Deno.test("cleanKiller strips the Japanese death-banner frame", () => {
  assertEquals(
    cleanKiller("みかたげーたのしいにやられた", "ja"),
    "みかたげーたのしい",
  );
  assertEquals(cleanKiller("やられた！", "ja"), null);
  assertEquals(cleanKiller("Cardinal に倒された", "ja"), "Cardinal");
});

Deno.test("cleanKiller strips the English death-banner frame", () => {
  assertEquals(
    cleanKiller("Splatted by the Rainmaker!", "en"),
    "the Rainmaker",
  );
  assertEquals(cleanKiller("Splattedby みちょべるみ!", "en"), "みちょべるみ");
  assertEquals(cleanKiller("Splatted by", "en"), null);
  assertEquals(cleanKiller("!!!", "en"), null);
});

Deno.test("special: a dark background cannot override a living icon or imply use", () => {
  const tr = new SpecialHudTracker();
  for (let i = 0; i < 5; i++) tr.observe(.1 * i, reads(["ready"]));
  for (let i = 5; i < 23; i++) {
    assertEquals(tr.observe(.1 * i, reads(["dead"]), { alive: ["A"] }), []);
  }
  assertEquals(tr.state().self[0], true);
  assertEquals(
    tr.observe(2.3, reads(["dead"]), { alive: ["D"] })[0]?.type,
    "death_with_special",
  );
});

Deno.test("special: without icons only consecutive dark tiles can show a death", () => {
  for (const pause of [false, true]) {
    const tr = new SpecialHudTracker();
    for (let i = 0; i < 5; i++) tr.observe(.1 * i, reads(["ready"]));
    assertEquals(tr.observe(.5, reads(["dead"])), []);
    tr.observe(.6, pause ? reads(["dead"]) : null, { paused: pause });
    assertEquals(tr.observe(.7, reads(["dead"])), []);
    assertEquals(
      tr.observe(.8, reads(["dead"]))[0]?.type,
      "death_with_special",
    );
  }
});
