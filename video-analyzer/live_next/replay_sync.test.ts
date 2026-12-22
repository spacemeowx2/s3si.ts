import { assertEquals } from "../../dev_deps.ts";

type Listener = (event?: unknown) => void;

class FakeClassList {
  #names = new Set<string>();
  add(...names: string[]) {
    for (const name of names) this.#names.add(name);
  }
  remove(...names: string[]) {
    for (const name of names) this.#names.delete(name);
  }
  toggle(name: string, force?: boolean) {
    const next = force ?? !this.#names.has(name);
    if (next) this.#names.add(name);
    else this.#names.delete(name);
    return next;
  }
  contains(name: string) {
    return this.#names.has(name);
  }
}

class FakeTarget {
  readonly listeners = new Map<string, Listener[]>();
  addEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type: string, event: unknown = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
}

class FakeElement extends FakeTarget {
  readonly style: Record<string, string> = {};
  readonly classList = new FakeClassList();
  textContent = "";
  hidden = false;
  clientWidth = 1920;
}

class FakeVideo extends FakeElement {
  paused = true;
  readyState = 4;
  duration = 300;
  seekable = { length: 1 };
  playbackRate = 1;
  currentTimeWrites: number[] = [];
  #currentTime = 0;
  get currentTime() {
    return this.#currentTime;
  }
  set currentTime(value: number) {
    this.#currentTime = value;
    this.currentTimeWrites.push(value);
  }
  play() {
    this.paused = false;
    this.dispatch("playing");
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
    this.dispatch("pause");
  }
  load() {}
  getVideoPlaybackQuality() {
    return { droppedVideoFrames: 0, totalVideoFrames: 120 };
  }
}

type Harness = {
  video: FakeVideo;
  displayed: Array<Record<string, unknown>>;
  overlay: FakeElement;
  align: FakeElement;
  badge: FakeElement;
  playButton: FakeElement;
  expireWait: () => void;
  window: FakeTarget & Record<string, unknown>;
  socket: FakeTarget & { url: string };
  setNow: (ms: number) => void;
  tick: () => void;
  sendState: (state: Record<string, unknown>) => void;
  snapshot: () => Record<string, number>;
};

async function createHarness(
  health: Record<string, unknown>,
): Promise<Harness> {
  const html = await Deno.readTextFile(
    new URL("./replay.html", import.meta.url),
  );
  const match = /<script>([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error("replay.html has no inline script");

  const elements = new Map<string, FakeElement>();
  const video = new FakeVideo();
  elements.set("replay-video", video);
  for (
    const id of [
      "replay-overlay",
      "stage",
      "bar",
      "reveal",
      "play",
      "mute",
      "overlay-toggle",
      "sync",
      "align",
      "player-status",
      "player-status-title",
      "player-status-detail",
      "player-retry",
    ]
  ) {
    elements.set(id, new FakeElement());
  }
  const displayed: Array<Record<string, unknown>> = [];
  const overlay = elements.get("replay-overlay")!;
  Object.assign(overlay, {
    contentWindow: {
      __s3siReplayDisplay: (message: Record<string, unknown>) =>
        displayed.push(message),
    },
  });

  let nowMs = 0;
  const fakePerformance = { now: () => nowMs };
  const intervals: Array<() => void> = [];
  const timeouts = new Map<number, () => void>();
  const window = new FakeTarget() as FakeTarget & Record<string, unknown>;
  class FakeSocket extends FakeTarget {
    url: string;
    constructor(url: string) {
      super();
      this.url = url;
      socket = this;
    }
  }
  let socket!: FakeSocket;
  class FakeResizeObserver {
    constructor(_cb: () => void) {}
    observe() {}
    disconnect() {}
  }

  const script = new Function(
    "window",
    "document",
    "location",
    "ResizeObserver",
    "WebSocket",
    "fetch",
    "performance",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "URLSearchParams",
    match[1],
  );
  script(
    window,
    { getElementById: (id: string) => elements.get(id) ?? null },
    { pathname: "/player", protocol: "http:", host: "127.0.0.1:8765" },
    FakeResizeObserver,
    FakeSocket,
    () => Promise.resolve({ json: () => Promise.resolve(health) }),
    fakePerformance,
    (callback: () => void, delay: number) => {
      timeouts.set(delay, callback);
      return delay;
    },
    (id: number) => timeouts.delete(id),
    (callback: () => void) => intervals.push(callback),
    URLSearchParams,
  );
  // Let `/healthz` resolve and configure file/realtime mode.
  for (let i = 0; i < 6; i++) await Promise.resolve();

  const metrics = window.__replayMetrics as {
    snapshot: () => Record<string, number>;
  };
  if (!metrics) throw new Error("window.__replayMetrics was not exposed");

  return {
    video,
    displayed,
    overlay,
    align: elements.get("align")!,
    badge: elements.get("sync")!,
    playButton: elements.get("play")!,
    expireWait: () => timeouts.get(5000)?.(),
    window,
    socket,
    setNow: (ms) => {
      nowMs = ms;
    },
    tick: () => intervals.forEach((fn) => fn()),
    sendState: (state) => {
      socket.dispatch("message", {
        data: JSON.stringify({ type: "state", ...state }),
      });
    },
    snapshot: () => metrics.snapshot(),
  };
}

Deno.test("sustained slow replay follows analysis without flashing or manual alignment", async () => {
  // Approximate a slow PC using one state per media second. Workload varies
  // from 0.64x to 1.12x over 76 seconds, then settles at normal speed.
  const h = await createHarness({ mode: "file", realtime: true });
  const wall = [
    0,
    5,
    10,
    16,
    21,
    26,
    31,
    36,
    41,
    46,
    51,
    56,
    61,
    66,
    71,
    76,
    96,
  ];
  const analyzed = [
    0,
    4.9,
    9,
    13.2,
    17.1,
    21.3,
    25.2,
    29.3,
    33,
    36.7,
    39.9,
    43.4,
    47.5,
    51.4,
    55.3,
    60.9,
    80.9,
  ];
  await h.video.play();
  let last = -1;
  let i = 1;
  for (let step = 0; step <= 96 * 20; step++) {
    const time = step / 20;
    if (time > wall[i]) i++;
    const progress = (time - wall[i - 1]) / (wall[i] - wall[i - 1]);
    const t = Math.floor(
      analyzed[i - 1] + progress * (analyzed[i] - analyzed[i - 1]),
    );
    h.setNow(time * 1000);
    if (step && !h.video.paused) {
      h.video.currentTime += h.video.playbackRate / 20;
      h.video.currentTimeWrites = [];
    }
    if (last !== t) {
      h.sendState({ t, kills: t, deaths: 0 });
      last = t;
    }
    if (step % 5 === 0) h.tick();
    h.video.dispatch("timeupdate");
    const detail = `wall=${time}, media=${h.video.currentTime}, analyzed=${t}`;
    assertEquals(h.overlay.style.visibility, "visible", detail);
    assertEquals(h.align.hidden, true, detail);
    assertEquals(h.video.currentTimeWrites, [], detail);
    assertEquals(h.video.paused, false, detail);
    const age = h.video.currentTime - Number(h.displayed.at(-1)?.kills);
    assertEquals(age >= -0.101 && age <= 2, true, detail);
    assertEquals(t - h.video.currentTime < 2, true, detail);
  }
  assertEquals(h.snapshot().hardSyncCount, 0);
  assertEquals(h.video.playbackRate, 1);
});

async function stalledReplay(afterPause = false) {
  const h = await createHarness({ mode: "file", realtime: true });
  await h.video.play();
  h.sendState({ t: 0, kills: 0 });
  if (afterPause) {
    h.video.pause();
    await h.video.play();
  }
  h.setNow(1750);
  h.video.currentTime = 1.75;
  h.video.currentTimeWrites = [];
  h.tick();
  assertEquals(h.video.paused, true);
  assertEquals(h.overlay.style.visibility, "visible");
  return h;
}

Deno.test("brief analysis stall holds a fresh frame then resumes without seeking", async () => {
  const h = await stalledReplay();
  h.setNow(3100);
  h.sendState({ t: 1, kills: 1 });
  assertEquals(h.video.paused, true);
  h.sendState({ t: 2, kills: 2 });
  h.tick();
  assertEquals(h.video.paused, false);
  assertEquals(h.video.currentTimeWrites, []);
  assertEquals(h.displayed.at(-1)?.kills, 1);
  assertEquals(h.overlay.style.visibility, "visible");
});

Deno.test("viewer pause during analysis wait cancels automatic resume", async () => {
  const h = await stalledReplay();
  h.playButton.dispatch("click");
  h.sendState({ t: 3, kills: 3 });
  h.expireWait();
  assertEquals(h.video.paused, true);
  assertEquals(h.video.currentTimeWrites, []);
});

Deno.test("a dead analyzer cannot keep pausing video at the same timestamp", async () => {
  const h = await stalledReplay();
  h.setNow(6750);
  h.expireWait();
  h.tick();
  assertEquals(h.video.paused, false);
  h.video.currentTime = 2.1;
  h.tick();
  assertEquals(h.overlay.style.visibility, "hidden");
  assertEquals(h.badge.textContent.includes("K/D"), false);
});

// The analyzer resumes after ten seconds, at 0.8x and at 0.5x after a
// manual pause. One simulation step is 250 ms.
for (const stepsPerState of [5, 8]) {
  Deno.test(`recover after a long outage at ${4 / stepsPerState}x, without manual alignment`, async () => {
    const h = await stalledReplay(stepsPerState === 8);
    h.setNow(6750);
    h.expireWait();
    let recovered = false;
    for (let step = 28; step <= 320; step++) {
      h.setNow(step * 250);
      if (!h.video.paused) {
        h.video.currentTime += h.video.playbackRate / 4;
        h.video.currentTimeWrites = [];
      }
      if (step > 40 && (step - 40) % stepsPerState === 0) {
        h.sendState({ t: (step - 40) / stepsPerState, kills: 2 });
      }
      h.tick();
      assertEquals(h.video.currentTimeWrites, []);
      const visible = h.overlay.style.visibility === "visible";
      if (step === 40) assertEquals(visible, false);
      if (step > 40 && visible) recovered = true;
      if (recovered) assertEquals(visible, true);
    }
    assertEquals(recovered, true);
    assertEquals(h.video.paused, false);
    assertEquals(h.align.hidden, true);
    assertEquals(h.snapshot().hardSyncCount, 0);
  });
}

Deno.test("player pause freezes score, events and resets without jumping on resume", async () => {
  const h = await createHarness({ mode: "file", realtime: true });
  assertEquals(new URL(h.socket.url).search, "?role=player");
  h.video.paused = false;
  h.video.currentTime = 173.3;
  h.sendState({ t: 173.3, kills: 4, deaths: 5 });
  h.video.currentTimeWrites = [];
  h.video.paused = true;
  h.video.dispatch("pause");
  h.socket.dispatch("message", {
    data: JSON.stringify({ type: "event", event: "kill", t: 174 }),
  });
  h.sendState({ t: 174, kills: 5, deaths: 5 });
  h.socket.dispatch("message", {
    data: JSON.stringify({ type: "reset", t: 260.4 }),
  });
  h.setNow(87_200);
  h.sendState({ t: 260.5, kills: 7, deaths: 8 });
  assertEquals(h.displayed.length, 1);
  assertEquals(h.badge.textContent.includes("K/D 4/5"), true);
  h.video.paused = false;
  h.video.dispatch("playing");
  h.sendState({ t: 261, kills: 7, deaths: 8 });
  assertEquals(h.video.currentTimeWrites, []);
  assertEquals(h.video.playbackRate, 1);
  assertEquals(h.displayed.length, 1);
  h.video.currentTime = 174;
  h.video.dispatch("timeupdate");
  assertEquals(h.displayed.map((x) => x.type), ["state", "event", "state"]);
  assertEquals(h.badge.textContent.includes("K/D 5/5"), true);
  h.video.currentTime = 260.5;
  h.video.dispatch("timeupdate");
  assertEquals(h.displayed.at(-2)?.type, "reset");
  assertEquals(h.badge.textContent.includes("K/D 7/8"), true);
  h.socket.dispatch("close");
  assertEquals(h.displayed.at(-1)?.type, "disconnect");
  assertEquals(h.overlay.style.visibility, "hidden");
  assertEquals(h.badge.textContent.includes("K/D"), false);
});

Deno.test("slow analysis never replays old segments or shows stale HUD; explicit alignment works", async () => {
  const h = await createHarness({ mode: "file", realtime: true });
  h.video.paused = false;
  h.video.currentTime = 100;
  h.video.currentTimeWrites = [];
  h.sendState({ t: 60, kills: 2, deaths: 4 });
  h.setNow(8000);
  h.sendState({ t: 65, kills: 3, deaths: 4 });
  assertEquals(h.video.currentTimeWrites, []);
  assertEquals(h.snapshot().hardSyncCount, 0);
  assertEquals(h.video.playbackRate, 1);
  assertEquals(h.overlay.style.visibility, "hidden");
  assertEquals(h.badge.textContent.includes("K/D"), false);
  assertEquals(h.align.hidden, false);
  h.align.dispatch("click");
  h.video.dispatch("timeupdate");
  assertEquals(h.video.currentTimeWrites, [65]);
  assertEquals(h.overlay.style.visibility, "visible");
  assertEquals(h.badge.textContent.includes("K/D 3/4"), true);
});

Deno.test("manual scrubbing is never reversed by a later analyzer update", async () => {
  const h = await createHarness({ mode: "file", realtime: true });
  h.video.paused = false;
  h.video.currentTime = 70;
  h.sendState({ t: 70, kills: 2, deaths: 3 });
  h.video.currentTime = 15;
  h.video.dispatch("seeking");
  h.video.dispatch("seeked");
  h.video.currentTimeWrites = [];
  h.setNow(5000);
  h.sendState({ t: 75, kills: 3, deaths: 3 });
  assertEquals(h.video.currentTimeWrites, []);
  assertEquals(h.overlay.style.visibility, "hidden");
});

Deno.test("buffering holds a viewer's place and a paused explicit seek refreshes the score", async () => {
  const h = await createHarness({ mode: "file", realtime: true });
  h.video.paused = false;
  h.video.currentTime = 10;
  h.video.dispatch("playing");
  h.sendState({ t: 10, kills: 1, deaths: 0 });
  h.video.currentTimeWrites = [];
  h.video.readyState = 1;
  h.video.dispatch("waiting");
  h.setNow(12000);
  h.sendState({ t: 22, kills: 2, deaths: 1 });
  h.video.readyState = 4;
  h.video.dispatch("playing");
  h.sendState({ t: 23, kills: 3, deaths: 1 });
  assertEquals(h.video.currentTimeWrites, []);
  assertEquals(h.badge.textContent.includes("K/D 1/0"), true);
  h.video.paused = true;
  h.video.dispatch("pause");
  h.align.dispatch("click");
  h.video.dispatch("seeking");
  h.video.dispatch("seeked");
  assertEquals(h.video.currentTimeWrites, [23]);
  assertEquals(h.badge.textContent.includes("K/D 3/1"), true);
  h.sendState({ t: 24, kills: 4, deaths: 1 });
  assertEquals(h.badge.textContent.includes("K/D 3/1"), true);
});

Deno.test("replay player never seeks or changes rate for --no-realtime health", async () => {
  const h = await createHarness({
    mode: "file",
    realtime: false,
    start: 0,
    media: null,
  });
  h.video.paused = false;
  h.video.currentTime = 1;
  h.video.currentTimeWrites = [];
  h.setNow(1000);
  h.sendState({ t: 40, kills: 0, deaths: 0 });
  assertEquals(h.video.currentTimeWrites, []);
  assertEquals(h.video.currentTime, 1);
  assertEquals(h.video.playbackRate, 1);
  const snap = h.snapshot();
  assertEquals(snap.hardSyncCount, 0);
  assertEquals(snap.seekingCount, 0);
  assertEquals(snap.playbackRate, 1);
  for (
    const key of [
      "seekingCount",
      "steadySeekingCount",
      "hardSyncCount",
      "playbackRate",
      "currentTime",
      "analyzerT",
      "drift",
      "droppedVideoFrames",
      "totalVideoFrames",
      "p95FrameDeltaMs",
      "maxFrameDeltaMs",
    ]
  ) {
    assertEquals(typeof snap[key], "number", `missing metric ${key}`);
  }
});

Deno.test("realtime replay uses deadband, rate glide and hard-seek only for jumps", async () => {
  const h = await createHarness({
    mode: "file",
    realtime: true,
    start: 0,
    media: null,
  });
  h.video.paused = false;
  h.video.currentTime = 10;
  h.video.currentTimeWrites = [];
  h.setNow(1000);

  // Deadband: 0.2 s drift holds 1.0x and never seeks.
  h.sendState({ t: 10.2 });
  assertEquals(h.video.playbackRate, 1);
  assertEquals(h.video.currentTimeWrites, []);

  // Glide: +1.0 s lag speeds up by 4 %, no seek.
  h.sendState({ t: 11 });
  assertEquals(h.video.playbackRate, 1.04);
  assertEquals(h.video.currentTimeWrites, []);
  assertEquals(h.snapshot().hardSyncCount, 0);

  // Glide clamps to [0.92, 1.08].
  h.sendState({ t: 13.9 });
  assertEquals(h.video.playbackRate, 1.08);
  h.sendState({ t: 7 });
  assertEquals(h.video.playbackRate, 0.92);
  assertEquals(h.video.currentTimeWrites, []);

  // Large jump (>4 s) hard-seeks once and resets to 1.0x with cooldown.
  h.setNow(2000);
  h.sendState({ t: 16 });
  assertEquals(h.video.currentTimeWrites, [16]);
  assertEquals(h.video.currentTime, 16);
  assertEquals(h.video.playbackRate, 1);
  assertEquals(h.snapshot().hardSyncCount, 1);

  // Within the 2.5 s cooldown another jump is ignored (no seek storm).
  h.setNow(3000);
  h.sendState({ t: 30 });
  assertEquals(h.video.currentTimeWrites, [16]);
  assertEquals(h.snapshot().hardSyncCount, 1);

  // After the cooldown a genuine jump can hard-seek again.
  h.setNow(5000);
  h.sendState({ t: 30 });
  assertEquals(h.video.currentTimeWrites, [16, 30]);
  assertEquals(h.snapshot().hardSyncCount, 2);
});

Deno.test("pause, ended and manual seeking reset playbackRate to 1.0", async () => {
  const h = await createHarness({
    mode: "file",
    realtime: true,
    start: 0,
    media: null,
  });
  h.video.paused = false;
  h.video.currentTime = 10;
  h.video.currentTimeWrites = [];
  h.setNow(1000);
  h.sendState({ t: 10.2 }); // first sync aligns the startup state
  h.sendState({ t: 11 });
  assertEquals(h.video.playbackRate, 1.04);

  h.video.dispatch("pause");
  assertEquals(h.video.playbackRate, 1);

  h.video.playbackRate = 1.04;
  h.video.dispatch("ended");
  assertEquals(h.video.playbackRate, 1);

  h.video.playbackRate = 0.96;
  h.video.dispatch("playing");
  h.setNow(4000); // >2 s of playback elapsed
  h.video.dispatch("seeking");
  assertEquals(h.video.playbackRate, 1);
  assertEquals(h.snapshot().seekingCount, 1);
  assertEquals(h.snapshot().steadySeekingCount, 1);
});

Deno.test("realtime player aligns the startup offset once before steady playback", async () => {
  const h = await createHarness({
    mode: "file",
    realtime: true,
    start: 0,
    media: null,
  });
  h.video.paused = false;
  h.video.currentTime = 0;
  h.video.currentTimeWrites = [];
  h.setNow(1000);
  // Analyzer is already 3.3 s ahead when the first video frame is playable.
  h.sendState({ t: 3.3 });
  assertEquals(h.video.currentTimeWrites, [3.3]);
  assertEquals(h.video.playbackRate, 1);
  assertEquals(h.snapshot().hardSyncCount, 1);

  // Once aligned, the same-size offset would glide instead of seeking.
  h.setNow(5000);
  h.video.currentTime = 10;
  h.video.currentTimeWrites = [];
  h.sendState({ t: 12 });
  assertEquals(h.video.currentTimeWrites, []);
  assertEquals(h.video.playbackRate, 1.08);
  assertEquals(h.snapshot().hardSyncCount, 1);
});

Deno.test("startup alignment waits for a seekable range instead of giving up", async () => {
  const h = await createHarness({
    mode: "file",
    realtime: true,
    start: 0,
    media: null,
  });
  h.video.paused = false;
  h.video.currentTime = 0;
  h.video.currentTimeWrites = [];
  h.video.seekable = { length: 0 };
  h.setNow(1000);
  h.sendState({ t: 2.2 }); // not seekable yet
  assertEquals(h.video.currentTimeWrites, []);
  assertEquals(h.snapshot().hardSyncCount, 0);

  h.video.seekable = { length: 1 };
  h.sendState({ t: 2.4 });
  assertEquals(h.video.currentTimeWrites, [2.4]);
  assertEquals(h.video.playbackRate, 1);
  assertEquals(h.snapshot().hardSyncCount, 1);
});

Deno.test("rate adjustments are quantized to avoid WebKit media hitches", async () => {
  const h = await createHarness({
    mode: "file",
    realtime: true,
    start: 0,
    media: null,
  });
  h.video.paused = false;
  h.video.currentTime = 10;
  h.video.currentTimeWrites = [];
  h.setNow(1000);
  // Startup align: deadband delta 0.2 marks the player aligned at 1.0x.
  h.sendState({ t: 10.2 });
  // 0.4 s needs 1.016x: within the 2% quantization step, stay at 1.0x.
  h.sendState({ t: 10.4 });
  assertEquals(h.video.playbackRate, 1);
  assertEquals(h.snapshot().rateAdjustCount, 0);
  // 0.6 s needs 1.024x: meaningful change applies once.
  h.sendState({ t: 10.6 });
  assertEquals(h.video.playbackRate, 1.024);
  assertEquals(h.snapshot().rateAdjustCount, 1);
  // Returning to the deadband always resets to 1.0x.
  h.sendState({ t: 10.2 });
  assertEquals(h.video.playbackRate, 1);
});
