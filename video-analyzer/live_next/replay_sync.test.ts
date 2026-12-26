import { assert, assertEquals } from "../../dev_deps.ts";

// Exercise the code shipped to the WebView. verify/replay-sync-journey.ts
// separately checks real Chromium frames, pointer hit testing and reconnects.
const html = await Deno.readTextFile(new URL("./replay.html", import.meta.url));
const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
if (!script) throw new Error("Missing replay player script");
const begin = script.indexOf("const names");
const end = script.indexOf("const review = createReview()");
if (begin < 0 || end <= begin) {
  throw new Error("Missing replay timeline helpers");
}

type Marker = { id: number; t: number; kind: string; battle: number };
type Review = {
  items: Marker[];
  events: Marker[];
  totals: Record<string, number>;
  through: number;
  status: string;
  update: (message: unknown) => boolean;
  fraction: (duration: number) => number;
  adjacent: (
    time: number,
    selected: number | null,
    direction: number,
  ) => Marker | undefined;
};
type Slot = { index: number; x: number; row: number; more: number };
const { createReview, clock, pinSlots } = new Function(
  script.slice(begin, end) + "\nreturn {createReview, clock, pinSlots};",
)() as {
  createReview(): Review;
  clock(seconds: number, precise?: boolean): string;
  pinSlots(positions: number[], width: number): (Slot | null)[];
};

const mark = (id: number, t: number, kind = "kill", battle = 1) => ({
  id,
  t,
  kind,
  battle,
});
const packet = (
  through: number,
  events: unknown[] = [],
  changes: Record<string, unknown> = {},
) => ({
  type: "timeline",
  status: "analyzing",
  replace: false,
  start: 0,
  through,
  events,
  ...changes,
});

Deno.test("timeline keeps absolute times, late markers and totals across battles", () => {
  const r = createReview();
  assertEquals(r.status, "connecting");
  const kill = mark(1, 66.3);
  const death = mark(2, 71.9, "death", 2);
  const assist = mark(3, 61.8, "assist");
  assert(r.update(packet(72, [kill, death], { start: 60, replace: true })));
  assertEquals(r.fraction(120), 0.2);
  assertEquals(r.fraction(0), 0);
  assertEquals(r.fraction(60), 0);
  assert(r.update(packet(68, [kill, assist], { start: 60 })));
  assertEquals(r.items, [assist, kill, death]);
  assertEquals(r.through, 72);
  assertEquals(r.update(packet(90, [], { start: 60 })), false);
  assertEquals(r.fraction(120), 0.5);
  assertEquals(r.fraction(70), 1);
  r.update(packet(90, [], { start: 60, status: "error" }));
  assertEquals(r.status, "error");
  assertEquals(r.totals, { kill: 1, death: 1, assist: 1 });
  r.update(packet(90, [], { start: 60, status: "complete" }));
  assertEquals(r.fraction(120), 1);
  assertEquals(r.fraction(0), 1);
  assertEquals(r.adjacent(120, null, -1), death);
});

Deno.test("only valid personal markers count, never old HUD or invalid replacement packets", () => {
  const r = createReview();
  const kill = mark(1, 60);
  r.update(packet(70, [
    null,
    mark(1, 59.9),
    mark(1, NaN),
    mark(2, Infinity),
    mark(2.1, 60),
    mark(Number.MAX_SAFE_INTEGER + 1, 62),
    kill,
    mark(1, 65, "death"),
    ...[
      "session_start",
      "session_end",
      "death_end",
      "team_kill",
      "constructor",
      "__proto__",
    ]
      .map((kind, i) => mark(i + 10, 62, kind)),
  ], { start: 60 }));
  for (
    const invalid of [
      { type: "state", kills: 7, deaths: 8 },
      { type: "reset" },
      { type: "event" },
      { status: "bogus" },
      { through: NaN },
      { start: Infinity },
      { events: null },
    ]
  ) {
    assertEquals(
      r.update(packet(71, [], { replace: true, ...invalid })),
      false,
    );
  }
  assertEquals(r.items, [kill]);
  assertEquals(r.totals, { kill: 1, death: 0, assist: 0 });
  assertEquals(r.through, 70);
});

Deno.test("a reconnect replaces only that viewer's index, including empty snapshots and reused IDs", () => {
  const a = createReview(), b = createReview();
  const first = mark(1, 4);
  const sync = packet(10, [first], { replace: true });
  a.update(sync);
  b.update(sync);
  const second = mark(2, 11, "assist");
  a.update(packet(13, [first, second], { replace: true }));
  a.update(packet(14, [second]));
  assertEquals(a.items, [first, second]);
  assert(a.update(packet(0, [], { replace: true })));
  assertEquals(a.items, []);
  assertEquals(a.through, 0);
  assertEquals(a.totals, { kill: 0, death: 0, assist: 0 });
  const other = mark(1, 2, "death");
  a.update(packet(3, [other]));
  assertEquals(a.items, [other]);
  assertEquals(b.items, [first]);
  assertEquals(b.through, 10);
  assertEquals(b.totals, { kill: 1, death: 0, assist: 0 });
});

Deno.test("previous and next select each same-instant event by ID, but respect a manual scrub", () => {
  const r = createReview();
  const a = mark(1, 11.4),
    b = mark(2, 11.4, "assist"),
    c = mark(3, 11.4, "death");
  const d = mark(4, 15);
  r.update(packet(30, [d, c, a, b]));
  assertEquals(r.items, [a, b, c, d]);
  assertEquals(r.adjacent(0, null, -1), undefined);
  assertEquals(r.adjacent(0, null, 1), a);
  assertEquals(r.adjacent(11.4, a.id, 1), b);
  assertEquals(r.adjacent(11.4, b.id, 1), c);
  assertEquals(r.adjacent(11.4, c.id, -1), b);
  assertEquals(r.adjacent(13, a.id, 1), d);
  assertEquals(r.adjacent(13, a.id, -1), c);
  assertEquals(r.adjacent(15, d.id, 1), undefined);
});

Deno.test("event clocks preserve tenths at boundaries and do not wrap long recordings", () => {
  assertEquals(clock(NaN, true), "--:--");
  assertEquals(clock(-0.3, true), "00:00.0");
  assertEquals(clock(0.3 - 0.2, true), "00:00.1");
  assertEquals(clock(59.99, true), "00:59.9");
  assertEquals(clock(60), "01:00");
  assertEquals(clock(3599.9, true), "59:59.9");
  assertEquals(clock(3600), "1:00:00");
  assertEquals(clock(90061.7, true), "25:01:01.7");
});

function layout(positions: number[], width: number) {
  const slots = pinSlots(positions, width);
  assertEquals(slots.length, positions.length);
  const rows: number[][] = [[], []];
  let hidden = 0;
  for (const [i, slot] of slots.entries()) {
    if (!slot) continue;
    assertEquals(slot.index, i);
    assert(slot.x >= 0 && slot.x <= width);
    assert(Math.abs(slot.x - positions[i]) <= 48.0001);
    assert(rows[slot.row].every((x) => Math.abs(x - slot.x) >= 24));
    rows[slot.row].push(slot.x);
    hidden += slot.more;
  }
  assertEquals(hidden, slots.filter((s) => !s).length);
  return hidden;
}

Deno.test("nearby icons fit on a narrow rail, including equal times and both edges", () => {
  assertEquals(layout([], 512), 0);
  const times = [
    0,
    0,
    0,
    2,
    11.4,
    11.4,
    11.4,
    11.5,
    11.6,
    20,
    25.4,
    27.5,
    28,
    28,
  ];
  assertEquals(layout(times.map((t) => 472 * t / 28), 472), 0);
});

Deno.test("extreme density keeps one list entry per hidden pin at any width", () => {
  for (const width of [0, 1, 23, 24, 95, 472, 1000]) {
    const xs = Array.from(
      { length: 1000 },
      (_, i) => Math.floor(i / 10) * width / 99,
    );
    assert(layout(xs, width) > 0);
  }
  assertEquals(layout(Array(100).fill(240), 480), 90);
});

// Run the entire player for input/transport interactions. The doubles expose
// DOM state and media operations only, never implement timeline behavior.
class Control extends EventTarget {
  hidden = false;
  textContent = "";
  className = "";
  title = "";
  attributes = new Map<string, string>();
  value = "";
  style = { setProperty() {} };
  dataset: Record<string, string> = {};
  children: Control[] = [];
  clientWidth = 480;
  onclick = () => {};
  onchange = () => {};
  onkeydown = (_e: { key: string; preventDefault(): void }) => {};
  append(...children: Control[]) {
    this.children.push(...children);
  }
  insertBefore(child: Control, next: Control | null) {
    if (next) this.children.splice(this.children.indexOf(next), 0, child);
    else this.append(child);
  }
  replaceChildren(...nodes: Control[]) {
    this.children = nodes;
  }
  querySelector(selector: string) {
    if (selector === ".event-name") {
      return this.children.find((node) => node.className === "event-name");
    }
    return selector === "use" ? this : null;
  }
  closest() {
    return null;
  }
  contains() {
    return false;
  }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, value);
  }
  removeAttribute(key: string) {
    this.attributes.delete(key);
  }
  setPointerCapture() {}
  getBoundingClientRect() {
    return { left: 0, width: this.clientWidth };
  }
  emit(type: string, props = {}) {
    this.dispatchEvent(Object.assign(new Event(type), props));
  }
}
class Media extends Control {
  duration = 120;
  readyState = 4;
  paused = false;
  ended = false;
  playbackRate = 1;
  src = "/media";
  autoplay = true;
  plays = 0;
  writes: number[] = [];
  time = 0;
  seekable = { length: 1, start: () => 0, end: () => 120 };
  get currentTime() {
    return this.time;
  }
  set currentTime(t: number) {
    this.time = t;
    this.writes.push(t);
  }
  pause() {
    this.paused = true;
    this.emit("pause");
  }
  play() {
    this.plays++;
    this.paused = false;
    this.emit("play");
    return Promise.resolve();
  }
  load() {
    this.time = 0;
  }
}

const runPlayer = new Function(
  "document",
  "location",
  "WebSocket",
  "fetch",
  "ResizeObserver",
  "matchMedia",
  script,
);
function player(health: Record<string, unknown> = {}) {
  const video = new Media();
  const nodes = new Map(
    Array.from(
      html.matchAll(/\sid="([^"]+)"/g),
      (m) => [m[1], new Control()] as const,
    ),
  );
  const el = (id: string) => nodes.get(id)!;
  nodes.set("replay-video", video);
  el("event-list").hidden = true;
  let socket!: EventTarget;
  runPlayer(
    {
      getElementById: el,
      createElement: () => new Control(),
      createElementNS: () => new Control(),
      querySelectorAll: (selector: string) => {
        const buttons = [...el("pins").children, ...el("event-list").children];
        if (selector === "[data-event-id]") return buttons;
        return buttons.filter((b) =>
          selector === '[data-event-id="' + b.dataset.eventId + '"]'
        );
      },
    },
    { protocol: "http:", host: "127.0.0.1:12345" },
    class extends EventTarget {
      constructor(url: string) {
        super();
        assertEquals(new URL(url).search, "?role=player");
        socket = this;
      }
    },
    () =>
      Promise.resolve({
        json: () => ({ mode: "file", realtime: false, ...health }),
      }),
    class {
      observe() {}
    },
    () => ({ matches: false, addEventListener() {} }),
  );
  const send = (message: unknown) =>
    socket.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(message) }),
    );
  return { video, el, send };
}

Deno.test("late kill labels patch the selected pin and list row in place after EOF", () => {
  const { video, el, send } = player();
  const hit = mark(1, 11.4);
  const death = mark(2, 11.4, "death");
  const event = { ...hit, label: "ナオ" };
  const packetAtEnd = (events: unknown[], replace = false) =>
    packet(120, events, { status: "complete", replace });
  video.paused = video.ended = true;
  send(packetAtEnd([event, { ...death, label: "ignored" }], true));
  el("event-list-toggle").onclick();
  const pin = el("pins").children[0];
  const row = el("event-list").children[0];
  assertEquals(row.title, "我的击杀 · ナオ · 00:11.4");
  row.onclick();
  const label = "ナオ · <b>小直</b>";
  for (let i = 0; i < 2; i++) send(packetAtEnd([{ ...hit, label }]));
  assert(el("pins").children[0] === pin);
  assert(el("event-list").children[0] === row);
  const title = "我的击杀 · " + label + " · 00:11.4";
  for (const button of [pin, row]) {
    assertEquals(button.title, title);
    assertEquals(button.attributes.get("aria-label"), title);
    assertEquals(button.attributes.get("aria-current"), "true");
  }
  assertEquals(
    row.querySelector(".event-name")?.textContent,
    "我的击杀 · " + label,
  );
  assertEquals(el("selection").textContent, title);
  assertEquals(el("selection").title, title);
  assertEquals(el("pins").children[1].title, "我的死亡 · 00:11.4");
  assertEquals(Number(el("kills").textContent), 1);
  assertEquals(Number(el("deaths").textContent), 1);
  assertEquals(video.writes, [11.4]);
  assert(video.paused);
  assertEquals(video.plays, 0);
});

Deno.test("translations only apply to the exact kill and a reconnect replaces old names", () => {
  const { el, send } = player();
  const hit = mark(8, 21.6);
  send(packet(30, [hit]));
  const pin = el("pins").children[0];
  pin.onclick();
  for (
    const invalid of [
      { battle: 2 },
      { t: 21.7 },
      { kind: "assist" },
      { label: 42 },
      { label: "  " },
    ]
  ) {
    send(packet(31, [{ ...hit, label: "wrong", ...invalid }]));
  }
  assertEquals(pin.title, "我的击杀 · 00:21.6");
  send(packet(32, [{ ...hit, label: "アキ\n· 秋" }]));
  assertEquals(pin.title, "我的击杀 · アキ · 秋 · 00:21.6");
  el("event-list-toggle").onclick();
  assertEquals(el("event-list").children[0].title, pin.title);
  send(packet(33, [hit], { replace: true }));
  assertEquals(el("selection").textContent, "我的击杀 · 00:21.6");
  assertEquals(el("event-list").children[0].title, "我的击杀 · 00:21.6");
  send(packet(34, [{ ...hit, battle: 2 }], { replace: true }));
  send(packet(35, [{ ...hit, label: "wrong battle" }]));
  assertEquals(el("selection").textContent, "");
  assertEquals(el("pins").children[0].title, "我的击杀 · 00:21.6");
  assertEquals(Number(el("kills").textContent), 1);
});

Deno.test("slow, stalled and faster-than-playback analysis never changes media time, rate or play state", () => {
  const { video, el, send } = player();
  el("rate").value = "1.25";
  el("rate").onchange();
  for (const [position, through] of [[4, 3], [38, 30], [66, 30], [80, 117]]) {
    video.time = position;
    video.emit("timeupdate");
    send(packet(through));
    assertEquals(video.currentTime, position);
    assertEquals(video.playbackRate, 1.25);
    assertEquals(video.paused, false);
  }
  el("play").onclick();
  send(packet(119, [mark(1, 4), mark(2, 85, "death")]));
  send({ type: "state", t: 119, kills: 7, deaths: 8 });
  assertEquals(el("pins").children.length, 2);
  assertEquals(video.paused, true);
  assertEquals(video.currentTime, 80);
  el("play").onclick();
  assertEquals(video.currentTime, 80);
  video.emit("waiting");
  send(packet(120, [], { status: "complete" }));
  assertEquals(video.writes, []);
  assertEquals(video.playbackRate, 1.25);
  assertEquals(video.plays, 1);
});

Deno.test("manual drag, cancellation and keyboard seeking stay local to one viewer", () => {
  const a = player(), b = player();
  const rail = a.el("timeline");
  const pointer = (clientX: number) => ({ clientX, button: 0, pointerId: 1 });
  rail.emit("pointerdown", pointer(0));
  rail.emit("pointermove", pointer(240));
  a.send(packet(100, [mark(1, 23)]));
  rail.emit("pointercancel");
  assertEquals(a.video.writes, []);
  rail.emit("pointerdown", pointer(240));
  rail.emit("pointerup", pointer(120));
  a.el("cursor").onkeydown({ key: "ArrowRight", preventDefault() {} });
  for (const viewer of [a, b]) {
    viewer.send(
      packet(120, [mark(1, 23)], { replace: true, status: "complete" }),
    );
  }
  assertEquals(a.video.writes, [30, 35]);
  assertEquals(b.video.writes, []);
  assertEquals(b.el("pins").children.length, 1);
});

Deno.test("legacy realtime mode accepts an interrupted analysis without moving the recording", async () => {
  const { video, el, send } = player({ realtime: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  video.time = 78;
  send(packet(40, [mark(1, 22.4)], { status: "error" }));
  assertEquals(el("analysis-status").dataset.status, "error");
  assertEquals(video.writes, []);
  assertEquals(video.playbackRate, 1);
  assertEquals(video.paused, false);
  el("pins").children[0].onclick();
  assertEquals(video.writes, [22.4]);
  assertEquals(video.paused, false);
  send(packet(120, [], { replace: true, status: "complete" }));
  assertEquals(el("selection").textContent, "");
  assertEquals(el("pins").children.length, 0);
  assertEquals(video.writes, [22.4]);
});

Deno.test("looping a recording waits for media EOF, not analysis completion", async () => {
  const { video, send, el } = player({ loop_playback: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  video.time = 1;
  send(packet(120, [mark(1, 114)], { status: "complete" }));
  assertEquals(video.writes, []);
  assertEquals(video.plays, 0);
  video.time = 120;
  video.paused = video.ended = true;
  video.emit("ended");
  assertEquals(video.writes, [0]);
  assertEquals(video.plays, 1);
  assertEquals(el("pins").children.length, 1);
});

Deno.test("EOF keeps late events clickable and paused, even when markers are grouped", () => {
  const { el, video, send } = player();
  video.time = 120;
  video.paused = video.ended = true;
  video.emit("ended");
  send(
    packet(120, Array.from({ length: 20 }, (_, i) => mark(i + 1, 60.7)), {
      status: "complete",
    }),
  );
  const group = el("pins").children.find((p) => p.dataset.more);
  assert(group);
  group.onclick();
  assertEquals(el("event-list").children.length, 20);
  assertEquals(video.writes, []);
  el("event-list").children.at(-1)!.onclick();
  assertEquals(video.writes, [60.7]);
  assert(video.paused);
  assertEquals(video.plays, 0);
});

Deno.test("auto conversion respects initial autoplay, manual pause and subsequent resume", () => {
  for (const action of ["initial", "pause", "resume"]) {
    const { video, el } = player();
    if (action === "initial") {
      video.paused = true;
      video.readyState = 0;
    } else {
      video.time = 24;
      el("play").onclick();
      if (action === "resume") el("play").onclick();
    }
    const before = video.plays;
    video.emit("error");
    assert(video.src.includes("video=h264"));
    assertEquals(video.autoplay, action !== "pause", action);
    assertEquals(video.plays - before, action === "pause" ? 0 : 1, action);
  }
});

Deno.test("a non-zero start is applied once after metadata and never replaces a user seek", async () => {
  const initial = player({ start: 60 }), scrubbed = player({ start: 60 });
  initial.video.readyState = 0;
  scrubbed.send(packet(10));
  scrubbed.el("cursor").onkeydown({ key: "ArrowRight", preventDefault() {} });
  // Let the asynchronous health response supply the configured start.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(initial.video.writes, []);
  initial.video.readyState = 1;
  initial.video.emit("loadedmetadata");
  initial.video.emit("loadedmetadata");
  assertEquals(initial.video.writes, [60]);
  assertEquals(scrubbed.video.writes, [5]);
  initial.send(packet(100, [mark(1, 74.8)], { start: 60 }));
  initial.el("pins").children[0].onclick();
  assertEquals(initial.video.writes, [60, 74.8]);
});

Deno.test("markers may arrive before remux metadata; apply only the last click to the whole file", async () => {
  const { el, video, send } = player({ start: 5 });
  video.readyState = 0;
  video.duration = NaN;
  video.seekable.length = 0;
  video.paused = true;
  send(packet(20, [mark(1, 6.7), mark(2, 11.4, "death")]));
  el("pins").children[0].onclick();
  el("pins").children[1].onclick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(video.src, "/media");
  assertEquals(video.writes, []);
  video.readyState = 1;
  video.duration = 120;
  video.seekable.length = 1;
  video.emit("loadedmetadata");
  video.emit("loadedmetadata");
  assertEquals(video.writes, [11.4]);
  assertEquals(el("elapsed").textContent, "00:11");
  assertEquals(video.plays, 0);
});

Deno.test("seeking outside the buffered transcode reloads at the absolute time without autoplay", () => {
  const { el, video, send } = player();
  video.duration = Infinity;
  video.seekable.length = 0;
  el("play").onclick();
  send(packet(115, [mark(1, 88.4), mark(2, 105.3, "death")]));
  el("pins").children[1].onclick();
  assertEquals(video.src, "/media?video=h264&start=105.3");
  assertEquals(el("elapsed").textContent, "01:45");
  el("pins").children[0].onclick();
  assertEquals(video.src, "/media?video=h264&start=88.4");
  assertEquals(el("elapsed").textContent, "01:28");
  assertEquals(video.plays, 0);
  assertEquals(video.writes, []);
});

Deno.test("only the analyzed part is seekable, including after stalls, errors and a fresh snapshot", () => {
  const { video, el, send } = player();
  const key = (key: string) =>
    el("cursor").onkeydown({ key, preventDefault() {} });
  video.paused = true;
  key("End");
  assertEquals(video.writes, []);
  send(packet(72.4, [], { start: 60 }));
  key("Home");
  el("analysis-status").onclick();
  assertEquals(video.writes, [60, 72.4]);
  assert(el("analysis-status").textContent.includes("01:12"));
  assertEquals(el("cursor").attributes.get("aria-valuemax"), "72.4");
  send(packet(66, [], { start: 60 }));
  key("ArrowRight");
  send(packet(88.8, [], { start: 60, status: "error" }));
  key("End");
  send(packet(10, [], { replace: true }));
  key("End");
  send(packet(119.9, [], { status: "complete" }));
  key("End");
  assertEquals(video.writes, [60, 72.4, 72.4, 88.8, 10, 120]);
  assert(video.paused);
});

Deno.test("a bounded scan never unlocks the rest of the source, including pending seeks", () => {
  const { video, el, send } = player();
  video.readyState = 0;
  send(packet(88, [], { start: 60, limit: 100 }));
  el("analysis-status").onclick();
  assertEquals(video.writes, []);
  send(packet(65, [], { start: 60, limit: 100, replace: true }));
  video.readyState = 1;
  video.emit("loadedmetadata");
  assertEquals(video.writes, [65]);
  send(packet(99.9, [], { start: 60, limit: 100, status: "complete" }));
  el("cursor").onkeydown({ key: "End", preventDefault() {} });
  assertEquals(video.writes, [65, 100]);
});

Deno.test("event rows retain identity and order while tactical signals stay off the personal rail", () => {
  const { video, el, send } = player();
  el("event-list-toggle").onclick();
  const rows = el("event-list").children;
  const enemy = { ...mark(1, 9, "wipeout"), side: "enemy" };
  const ready = { ...mark(3, 5, "special_ready"), side: "self", slot: 1 };
  send(packet(10, [enemy, mark(2, 9), mark(8, 15), mark(9, 5, "constructor")]));
  assertEquals(rows.length, 2);
  const first = rows[0];
  first.onclick();
  assertEquals(first.title, "敌方被团灭 · 00:09.0");
  send(packet(12, [enemy, ready, mark(4, 11, "death_end")]));
  assertEquals(rows.map((r) => Number(r.dataset.time)), [5, 9, 9, 11]);
  assert(first === rows[1]);
  assertEquals(rows[1].attributes.get("aria-current"), "true");
  assertEquals(el("pins").children.length, 1);
  assertEquals(Number(el("kills").textContent), 1);
  assertEquals(Number(el("deaths").textContent), 0);
  assertEquals(rows[0].title, "我方 2 号 · 大招就绪 · 00:05.0");
  rows[0].onclick();
  assertEquals(video.writes, [9, 5]);
  assertEquals(el("selection").textContent, rows[0].title);
});

Deno.test("the end of a rounded MP4 probe seeks to the player's actual end without reloading", async () => {
  const { video, send, el } = player({
    media: { mode: "copy", duration: 59.97 },
  });
  video.duration = 59.967;
  video.seekable.end = () => video.duration;
  video.emit("durationchange");
  await new Promise((resolve) => setTimeout(resolve, 0));
  send(packet(59.9, [], { status: "complete" }));
  el("analysis-status").onclick();
  assertEquals(video.src, "/media");
  assertEquals(video.currentTime, 59.967);
});

Deno.test("a stream seek to EOF requests a decodable tail, never an empty stream after EOF", async () => {
  const { video, send, el } = player({ media: { mode: "h264", duration: 60 } });
  video.duration = Infinity;
  video.seekable.length = 0;
  video.paused = true;
  await new Promise((resolve) => setTimeout(resolve, 0));
  send(packet(59.9, [], { status: "complete" }));
  el("cursor").onkeydown({ key: "End", preventDefault() {} });
  const at = Number(
    new URL(video.src, "http://localhost").searchParams.get("start"),
  );
  assert(at >= 59.8 && at < 60);
  assertEquals(video.plays, 0);
});

Deno.test("a duration limit longer than unknown media never extends EOF", () => {
  const { video, send, el } = player();
  video.duration = Infinity;
  video.emit("durationchange");
  send(packet(20, [], { limit: 360, status: "complete" }));
  el("analysis-status").onclick();
  assertEquals(video.writes, [20]);
});
