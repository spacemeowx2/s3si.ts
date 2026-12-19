import {
  type AccessInput,
  companionTokenFrom,
  companionUrl,
  decideAccess,
  isLoopbackHost,
  normalizeRemoteHost,
  overlayClient,
  overlayClientCounts,
  resolveLiveRoute,
  tokenMatches,
} from "./companion.ts";

function assert(
  condition: unknown,
  message = "assertion failed",
): asserts condition {
  if (!condition) throw new Error(message);
}

function assertFalse(condition: unknown, message = "expected false"): void {
  if (condition) throw new Error(message);
}

function assertEquals<T>(actual: T, expected: T, message?: string): void {
  if (actual !== expected) {
    throw new Error(
      message ??
        `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

const LAN = "192.168.1.42";
const LOOPBACKS = [
  "127.0.0.1",
  "127.9.9.9",
  "::1",
  "[::1]",
  "::ffff:127.0.0.1",
];

Deno.test("resolveLiveRoute maps every public endpoint", () => {
  assertEquals(resolveLiveRoute("/"), "overlay");
  assertEquals(resolveLiveRoute("/overlay.html"), "overlay");
  assertEquals(resolveLiveRoute("/ws"), "ws");
  assertEquals(resolveLiveRoute("/layout.json"), "layout");
  assertEquals(resolveLiveRoute("/player"), "player");
  assertEquals(resolveLiveRoute("/replay"), "player");
  assertEquals(resolveLiveRoute("/media"), "media");
  assertEquals(resolveLiveRoute("/healthz"), "health");
  assertEquals(resolveLiveRoute("/companion"), "companion");
  assertEquals(resolveLiveRoute("/companion.html"), "companion");
  assertEquals(resolveLiveRoute("/companion/ws"), "companion-ws");
  assertEquals(resolveLiveRoute("/nope"), null);
});

Deno.test("file replay refuses live reconnects, including legacy clients without roles", () => {
  for (const role of [null, "overlay", "editor", "preview", "obs"]) {
    assertEquals(overlayClient(role, true), null);
    assertEquals(
      overlayClient(role, false),
      role === "obs" ? "obs" : "preview",
    );
  }
  for (const role of ["player", "replay"]) {
    assertEquals(overlayClient(role, true), "replay");
    assertEquals(overlayClient(role, false), null);
  }
  assertEquals(overlayClient("other", false), null);
  const counts = overlayClientCounts(["preview", "obs", "preview", "replay"]);
  assertEquals(counts.obs_clients, 1);
  assertEquals(counts.preview_clients, 2);
  assertEquals(counts.replay_clients, 1);
});

Deno.test("normalizeRemoteHost strips brackets, zones and proxies", () => {
  assertEquals(normalizeRemoteHost("[::1]"), "::1");
  assertEquals(normalizeRemoteHost("fe80::1%en0"), "fe80::1");
  assertEquals(normalizeRemoteHost("192.168.0.2:5000"), "192.168.0.2");
  assertEquals(normalizeRemoteHost(" ::FFFF:127.0.0.1 "), "::ffff:127.0.0.1");
  assertEquals(normalizeRemoteHost(undefined), "");
});

Deno.test("isLoopbackHost accepts loopback only", () => {
  for (const host of LOOPBACKS) assert(isLoopbackHost(host), host);
  assert(isLoopbackHost(undefined));
  assert(isLoopbackHost("localhost"));
  for (
    const host of [LAN, "10.0.0.5", "172.16.4.1", "::2", "0.0.0.0", "999.1.1.1"]
  ) {
    assertFalse(isLoopbackHost(host), host);
  }
});

Deno.test("loopback keeps the historical unrestricted behavior", () => {
  const writes: AccessInput[] = [
    {
      route: "layout",
      method: "POST",
      remoteHost: "127.0.0.1",
      lanEnabled: false,
    },
    {
      route: "ws",
      method: "GET",
      remoteHost: "::1",
      lanEnabled: false,
      upgrade: true,
    },
    {
      route: "media",
      method: "GET",
      remoteHost: "::ffff:127.0.0.1",
      lanEnabled: false,
    },
    {
      route: "overlay",
      method: "GET",
      remoteHost: "127.0.0.1",
      lanEnabled: true,
    },
  ];
  for (const input of writes) {
    const decision = decideAccess(input);
    assert(decision.allow, `${input.route} should be allowed on loopback`);
  }
});

Deno.test("LAN peers cannot reach writes, control or diagnostics", () => {
  const denied: AccessInput[] = [
    {
      route: "layout",
      method: "POST",
      remoteHost: LAN,
      lanEnabled: true,
      lanToken: "abc",
    },
    {
      route: "layout",
      method: "GET",
      remoteHost: LAN,
      lanEnabled: true,
      lanToken: "abc",
    },
    {
      route: "ws",
      method: "GET",
      remoteHost: LAN,
      lanEnabled: true,
      lanToken: "abc",
      upgrade: true,
    },
    {
      route: "overlay",
      method: "GET",
      remoteHost: LAN,
      lanEnabled: true,
      lanToken: "abc",
    },
    {
      route: "player",
      method: "GET",
      remoteHost: LAN,
      lanEnabled: true,
      lanToken: "abc",
    },
    {
      route: "media",
      method: "GET",
      remoteHost: LAN,
      lanEnabled: true,
      lanToken: "abc",
    },
    {
      route: "health",
      method: "GET",
      remoteHost: LAN,
      lanEnabled: true,
      lanToken: "abc",
    },
  ];
  for (const input of denied) {
    const decision = decideAccess({ ...input, token: "abc" });
    assertFalse(decision.allow, `${input.route} must stay loopback-only`);
    if (!decision.allow) assertEquals(decision.status, 403);
  }
});

Deno.test("LAN companion requires the toggle", () => {
  const decision = decideAccess({
    route: "companion",
    method: "GET",
    remoteHost: LAN,
    lanEnabled: false,
    lanToken: "abc",
    token: "abc",
  });
  assertFalse(decision.allow);
  if (!decision.allow) assertEquals(decision.reason, "lan-disabled");
});

Deno.test("LAN companion validates the process token", () => {
  const base: AccessInput = {
    route: "companion",
    method: "GET",
    remoteHost: LAN,
    lanEnabled: true,
    lanToken: "s3cret-8",
  };
  assert(decideAccess({ ...base, token: "s3cret-8" }).allow);
  assertFalse(decideAccess({ ...base, token: "s3cret-9" }).allow);
  assertFalse(decideAccess({ ...base, token: "" }).allow);
  assertFalse(decideAccess({ ...base }).allow);
  if (!decideAccess({ ...base, token: "nope" }).allow) {
    assertEquals(
      (decideAccess({ ...base, token: "nope" }) as { reason: string }).reason,
      "bad-token",
    );
  }
  // No configured token means the page is reachable without one.
  assert(decideAccess({ ...base, lanToken: "", token: "" }).allow);
});

Deno.test("companion page is read-only and its stream needs an upgrade", () => {
  const post = decideAccess({
    route: "companion",
    method: "POST",
    remoteHost: LAN,
    lanEnabled: true,
    lanToken: "abc",
    token: "abc",
  });
  assertFalse(post.allow);
  if (!post.allow) assertEquals(post.status, 405);

  const plain = decideAccess({
    route: "companion-ws",
    method: "GET",
    remoteHost: LAN,
    lanEnabled: true,
    lanToken: "abc",
    token: "abc",
  });
  assertFalse(plain.allow);
  if (!plain.allow) assertEquals(plain.status, 426);

  const upgraded = decideAccess({
    route: "companion-ws",
    method: "GET",
    remoteHost: LAN,
    lanEnabled: true,
    lanToken: "abc",
    token: "abc",
    upgrade: true,
  });
  assert(upgraded.allow);
});

Deno.test("unknown paths stay 404 for LAN peers", () => {
  const decision = decideAccess({
    route: null,
    method: "GET",
    remoteHost: LAN,
    lanEnabled: true,
    lanToken: "abc",
    token: "abc",
  });
  assertFalse(decision.allow);
  if (!decision.allow) assertEquals(decision.status, 404);
});

Deno.test("tokenMatches rejects prefixes and length tricks", () => {
  assert(tokenMatches("abcdefgh", "abcdefgh"));
  assert(tokenMatches("", ""));
  assert(tokenMatches(undefined, ""));
  assertFalse(tokenMatches("abcdefg", "abcdefgh"));
  assertFalse(tokenMatches("abcdefghi", "abcdefgh"));
  assertFalse(tokenMatches("", "abcdefgh"));
  assertFalse(tokenMatches(undefined, "abcdefgh"));
});

Deno.test("companion URL carries the token", () => {
  assertEquals(
    companionUrl("192.168.1.42", 8765, "a b/c"),
    "http://192.168.1.42:8765/companion?t=a%20b%2Fc",
  );
  assertEquals(
    companionUrl("10.0.0.7", 9000),
    "http://10.0.0.7:9000/companion",
  );
  const url = new URL("http://10.0.0.7:9000/companion?t=abcd1234");
  assertEquals(companionTokenFrom(url), "abcd1234");
  assertEquals(companionTokenFrom(new URL("http://x/companion")), "");
});

Deno.test("companion.html is a self-contained mobile screen", async () => {
  const html = await Deno.readTextFile(
    new URL("./companion.html", import.meta.url),
  );
  for (
    const needle of [
      "wakeLock",
      "requestFullscreen",
      "/companion/ws",
      'id="kd-k"',
      'id="kd-d"',
      'id="ours-alive"',
      'id="theirs-alive"',
      'id="team-k"',
      'id="team-d"',
      'id="objective"',
      'id="obj-lead"',
      'id="obj-ours-pen"',
      'id="obj-theirs-pen"',
      'id="advantage-title"',
      'id="chart"',
      'class="advantage-card"',
      'data-view="team"',
      'data-view="personal"',
      'data-view="kd"',
      'data-view="objective"',
      "chartPoints",
      "objectivePoints",
      "myLead",
      "myRemaining",
      "enemyRemaining",
      "modeLabel",
      "modeZones",
      "ResizeObserver",
      "drawSignedArea",
      "@media (orientation: landscape)",
      "visibilitychange",
    ]
  ) {
    assert(html.includes(needle), `companion.html is missing ${needle}`);
  }
  // Strictly offline: no external scripts, fonts or images.
  assertFalse(/https?:\/\/[^"'\s]+\.(?:js|css|png|jpg|svg)/.test(html));
});

type LayoutEvent = {
  event: string;
  t: number;
  side?: "self" | "enemy";
};

type LayoutOpts = {
  X: (t: number) => number;
  left: number;
  right: number;
  selfY: number;
  enemyY: number;
  markerR: number;
  minGap: number;
  overflowStaggerY?: number;
};

type PlacedMarker = {
  ev: LayoutEvent;
  side: "self" | "enemy";
  rawX: number;
  x: number;
  y: number;
};

/**
 * Extract the shipped `layoutTacticalMarkers` function directly from an HTML
 * page so unit tests always exercise the exact production implementation.
 */
async function loadLayoutHelper(
  filename: "./companion.html" | "./overlay.html",
): Promise<(events: LayoutEvent[], opts: LayoutOpts) => PlacedMarker[]> {
  const html = await Deno.readTextFile(new URL(filename, import.meta.url));
  const start = html.indexOf("function layoutTacticalMarkers(");
  assert(start >= 0, `${filename} is missing layoutTacticalMarkers`);
  // Match balanced braces for the function body.
  let depth = 0;
  let started = false;
  let end = -1;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (ch === "{") {
      depth++;
      started = true;
    } else if (ch === "}") {
      depth--;
      if (started && depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  assert(end > start, `${filename}: could not parse layoutTacticalMarkers`);
  const source = html.slice(start, end);
  const factory = new Function(`${source}; return layoutTacticalMarkers;`);
  return factory() as (
    events: LayoutEvent[],
    opts: LayoutOpts,
  ) => PlacedMarker[];
}

for (const page of ["./companion.html", "./overlay.html"] as const) {
  Deno.test(`${page}: layoutTacticalMarkers separates self/enemy lanes above plot`, async () => {
    const layout = await loadLayoutHelper(page);
    const X = (t: number) => 30 + (t / 150) * 300;
    const placed = layout(
      [
        { event: "special_used", t: 60, side: "self" },
        { event: "special_used", t: 60, side: "enemy" },
        { event: "death_with_special", t: 90, side: "enemy" },
        { event: "wipeout", t: 75, side: "enemy" },
      ],
      {
        X,
        left: 30,
        right: 330,
        selfY: 7.5,
        enemyY: 18.5,
        markerR: 3.5,
        minGap: 10,
        overflowStaggerY: 1.8,
      },
    );
    // Wipeout is excluded from the top gutter (spans plot area instead).
    assertEquals(placed.length, 3);
    const selfMarkers = placed.filter((m) => m.side === "self");
    const enemyMarkers = placed.filter((m) => m.side === "enemy");
    assertEquals(selfMarkers.length, 1);
    assertEquals(enemyMarkers.length, 2);
    assertEquals(selfMarkers[0].y, 7.5);
    assertEquals(enemyMarkers[0].y, 18.5);
    assertEquals(enemyMarkers[1].y, 18.5);
    // Same-timestamp self & enemy keep their exact X on distinct vertical lanes.
    assertEquals(selfMarkers[0].x, X(60));
    assertEquals(enemyMarkers[0].x, X(60));
  });

  Deno.test(`${page}: layoutTacticalMarkers resolves dense overlapping clusters deterministically`, async () => {
    const layout = await loadLayoutHelper(page);
    const left = 30;
    const right = 330;
    const markerR = 3.5;
    const minGap = 10;
    const X = (t: number) => left + (t / 150) * (right - left);
    // Reproduce the user's screenshot clusters around 1:20 (80s) & 1:40 (100s)
    // plus an edge pile at t = 0 and t = 150.
    const events: LayoutEvent[] = [
      { event: "special_used", t: 0, side: "enemy" },
      { event: "special_used", t: 0.5, side: "enemy" },
      { event: "special_used", t: 1, side: "enemy" },
      { event: "death_with_special", t: 79, side: "enemy" },
      { event: "special_used", t: 80, side: "self" },
      { event: "special_used", t: 80.5, side: "enemy" },
      { event: "special_used", t: 81.5, side: "enemy" },
      { event: "special_used", t: 99, side: "self" },
      { event: "death_with_special", t: 100, side: "self" },
      { event: "special_used", t: 100.5, side: "self" },
      { event: "special_used", t: 149, side: "enemy" },
      { event: "death_with_special", t: 150, side: "enemy" },
    ];
    const opts: LayoutOpts = {
      X,
      left,
      right,
      selfY: 7.5,
      enemyY: 18.5,
      markerR,
      minGap,
      overflowStaggerY: 1.8,
    };
    const placedA = layout(events, opts);
    const placedB = layout(events, opts);
    assertEquals(JSON.stringify(placedA), JSON.stringify(placedB));

    for (const side of ["self", "enemy"] as const) {
      const lane = placedA.filter((m) => m.side === side);
      for (let i = 0; i < lane.length; i++) {
        assert(
          lane[i].x >= left + markerR - 1e-6,
          `${side}[${i}] overflowed left edge: ${lane[i].x}`,
        );
        assert(
          lane[i].x <= right - markerR + 1e-6,
          `${side}[${i}] overflowed right edge: ${lane[i].x}`,
        );
        if (i > 0) {
          const dist = lane[i].x - lane[i - 1].x;
          assert(
            dist >= minGap - 1e-5,
            `${side}[${i - 1}..${i}] overlap: dist=${dist} < minGap=${minGap}`,
          );
        }
      }
    }
    // The 3-marker enemy cluster around t=80 stays centered near its mean rawX.
    const midCluster = placedA.filter(
      (m) => m.side === "enemy" && m.ev.t >= 78 && m.ev.t <= 83,
    );
    assertEquals(midCluster.length, 3);
    const meanRaw = (X(79) + X(80.5) + X(81.5)) / 3;
    const meanPlaced = (midCluster[0].x + midCluster[1].x + midCluster[2].x) /
      3;
    assert(
      Math.abs(meanPlaced - meanRaw) < 1e-6,
      `cluster drifted: placed=${meanPlaced} raw=${meanRaw}`,
    );
  });

  Deno.test(`${page}: layoutTacticalMarkers staggers vertically if lane overflows full width`, async () => {
    const layout = await loadLayoutHelper(page);
    const events: LayoutEvent[] = Array.from({ length: 30 }, (_, i) => ({
      event: i % 3 === 0 ? "death_with_special" : "special_used",
      t: i * 4,
      side: "self" as const,
    }));
    const placed = layout(events, {
      X: (t) => 30 + (t / 120) * 120,
      left: 30,
      right: 150,
      selfY: 8,
      enemyY: 19,
      markerR: 3.5,
      minGap: 10,
      overflowStaggerY: 1.8,
    });
    assertEquals(placed.length, 30);
    for (let i = 1; i < placed.length; i++) {
      assert(
        placed[i].y !== placed[i - 1].y,
        `expected alternating vertical stagger on overflow at index ${i}`,
      );
      assert(placed[i].x >= 33.5 - 1e-6 && placed[i].x <= 146.5 + 1e-6);
    }
  });
}

type DrawnArc = {
  x: number;
  y: number;
  r: number;
  kind: "fill" | "stroke";
  color: string;
};
type DrawnPoly = { points: Array<[number, number]>; color: string };
type DrawnLine = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  dash: number[];
};

/**
 * Boot the inline script of `companion.html` or `overlay.html` inside a
 * deterministic mock DOM + Canvas2D + WebSocket harness so we can feed real
 * wire messages and assert exact canvas draw geometry and timeline state.
 */
async function bootPageHarness(
  filename: "./companion.html" | "./overlay.html",
  size: { width: number; height: number },
  opts?: { search?: string; language?: string; obs?: boolean },
) {
  const html = await Deno.readTextFile(new URL(filename, import.meta.url));
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert(scriptMatch, `${filename}: missing inline <script>`);

  const arcs: DrawnArc[] = [];
  const polys: DrawnPoly[] = [];
  const lines: DrawnLine[] = [];
  const paths: Array<{ points: Array<[number, number]>; color: string }> = [];

  function clearDraws() {
    arcs.length = 0;
    polys.length = 0;
    lines.length = 0;
    paths.length = 0;
  }

  let curPoints: Array<[number, number]> = [];
  let curArc: { x: number; y: number; r: number } | null = null;
  let curDash: number[] = [];
  const stateStack: Array<{ dash: number[] }> = [];

  const mockCtx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    font: "",
    textAlign: "left",
    textBaseline: "middle",
    lineJoin: "miter",
    lineCap: "butt",
    shadowColor: "",
    shadowBlur: 0,
    setTransform: () => undefined,
    clearRect: () => clearDraws(),
    save: () => {
      stateStack.push({ dash: [...curDash] });
    },
    restore: () => {
      const prev = stateStack.pop();
      if (prev) curDash = prev.dash;
    },
    clip: () => undefined,
    rect: () => undefined,
    setLineDash: (d: number[]) => {
      curDash = [...d];
    },
    beginPath: () => {
      curPoints = [];
      curArc = null;
    },
    moveTo: (x: number, y: number) => {
      curPoints.push([x, y]);
    },
    lineTo: (x: number, y: number) => {
      curPoints.push([x, y]);
    },
    arcTo: () => undefined,
    closePath: () => undefined,
    arc: (x: number, y: number, r: number) => {
      curArc = { x, y, r };
    },
    fill: () => {
      if (curArc) {
        arcs.push({
          ...curArc,
          kind: "fill",
          color: String(mockCtx.fillStyle),
        });
      } else if (curPoints.length === 4) {
        polys.push({
          points: [...curPoints],
          color: String(mockCtx.fillStyle),
        });
      }
    },
    stroke: () => {
      if (curArc) {
        arcs.push({
          ...curArc,
          kind: "stroke",
          color: String(mockCtx.strokeStyle),
        });
      } else if (curPoints.length === 2) {
        lines.push({
          x1: curPoints[0][0],
          y1: curPoints[0][1],
          x2: curPoints[1][0],
          y2: curPoints[1][1],
          color: String(mockCtx.strokeStyle),
          dash: [...curDash],
        });
      } else if (curPoints.length > 2) {
        paths.push({
          points: [...curPoints],
          color: String(mockCtx.strokeStyle),
        });
      }
    },
    fillText: () => undefined,
    measureText: (s: string) => ({ width: s.length * 6 }),
    createLinearGradient: () => ({ addColorStop: () => undefined }),
  };

  class MockClassList {
    #set = new Set<string>();
    add(...names: string[]) {
      for (const n of names) this.#set.add(n);
    }
    remove(...names: string[]) {
      for (const n of names) this.#set.delete(n);
    }
    toggle(name: string, force?: boolean) {
      if (force === undefined) {
        if (this.#set.has(name)) this.#set.delete(name);
        else this.#set.add(name);
      } else if (force) this.#set.add(name);
      else this.#set.delete(name);
    }
    contains(name: string) {
      return this.#set.has(name);
    }
  }

  class MockElement {
    id: string;
    textContent = "";
    innerHTML = "";
    hidden = false;
    title = "";
    width = size.width;
    height = size.height;
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    classList = new MockClassList();
    children: MockElement[] = [];
    #attrs = new Map<string, string>();
    constructor(id = "") {
      this.id = id;
    }
    get childElementCount() {
      return this.children.length;
    }
    appendChild(el: MockElement) {
      this.children.push(el);
      return el;
    }
    append(...els: MockElement[]) {
      this.children.push(...els);
    }
    getAttribute(k: string) {
      return this.#attrs.get(k) ?? null;
    }
    setAttribute(k: string, v: string) {
      this.#attrs.set(k, v);
    }
    addEventListener() {}
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    getBoundingClientRect() {
      return { width: size.width, height: size.height };
    }
    getContext() {
      return mockCtx;
    }
    get offsetWidth() {
      return size.width;
    }
  }

  const elements = new Map<string, MockElement>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new MockElement(id);
      elements.set(id, el);
    }
    return el;
  };

  let onMessageListeners: Array<(ev: { data: string }) => void> = [];
  let socketURL = "";
  let wsInstance: {
    onmessage?: (ev: { data: string }) => void;
    onopen?: () => void;
    onclose?: () => void;
    close: () => void;
  } | null = null;

  class MockWebSocket {
    onmessage?: (ev: { data: string }) => void;
    onopen?: () => void;
    onclose?: () => void;
    onerror?: () => void;
    constructor(url: string) {
      socketURL = url;
      wsInstance = this;
      onMessageListeners = [];
    }
    addEventListener(type: string, fn: (ev: { data: string }) => void) {
      if (type === "message") onMessageListeners.push(fn);
    }
    close() {}
  }

  class MockPath2D {
    moveTo() {}
    lineTo() {}
    closePath() {}
  }

  const mockDoc = {
    documentElement: new MockElement("html"),
    body: new MockElement("body"),
    visibilityState: "visible",
    fullscreenElement: null,
    getElementById: (id: string) => getEl(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag: string) => new MockElement(tag),
    createTextNode: (text: string) => {
      const node = new MockElement("#text");
      node.textContent = text;
      return node;
    },
    addEventListener: () => undefined,
  };

  const mockWindow = {
    obsstudio: opts?.obs ? { pluginVersion: "fixture" } : undefined,
    devicePixelRatio: 1,
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    setInterval: () => 1,
    clearInterval: () => undefined,
    addEventListener: () => undefined,
    requestAnimationFrame: (fn: () => void) => {
      fn();
      return 1;
    },
  };

  const runner = new Function(
    "window",
    "document",
    "navigator",
    "location",
    "localStorage",
    "WebSocket",
    "Path2D",
    "ResizeObserver",
    "fetch",
    "setInterval",
    "clearInterval",
    "setTimeout",
    "clearTimeout",
    "performance",
    scriptMatch[1],
  );
  runner(
    mockWindow,
    mockDoc,
    { language: opts?.language ?? "zh-CN" },
    {
      protocol: "http:",
      host: "127.0.0.1:8765",
      search: opts?.search ?? "",
    },
    {
      getItem: () => null,
      setItem: () => undefined,
    },
    MockWebSocket,
    MockPath2D,
    undefined,
    () => Promise.resolve({ ok: false }),
    () => 1,
    () => undefined,
    () => 1,
    () => undefined,
    { now: () => 1000 },
  );

  assert(wsInstance, `${filename}: did not open WebSocket`);

  const send = (msg: unknown) => {
    const payload = { data: JSON.stringify(msg) };
    wsInstance?.onmessage?.(payload);
    for (const fn of onMessageListeners) fn(payload);
  };

  return {
    send,
    socketURL,
    arcs,
    polys,
    lines,
    paths,
    getEl,
    body: mockDoc.body,
    openSocket: () => wsInstance?.onopen?.(),
    closeSocket: () => wsInstance?.onclose?.(),
  };
}

Deno.test("companion.html: backdated event preserves history, clock reset clears tactical events, markers sit above +max", async () => {
  const h = await bootPageHarness("./companion.html", {
    width: 340,
    height: 280,
  });

  // Stream a normal match from 0:00 to 2:15 (135s) with tactical events.
  for (
    const [t, k, d] of [
      [0, 0, 0],
      [30, 1, 1],
      [60, 2, 2],
      [100, 3, 2],
      [135, 4, 3],
    ]
  ) {
    h.send({
      type: "state",
      active: true,
      battle_id: 7,
      battle_t: t,
      kills: k,
      deaths: d,
      alive_self: 4,
      alive_enemy: 4,
      team_kills: 0,
      team_deaths: 0,
    });
  }
  for (
    const ev of [
      { event: "special_used", battle_t: 80, side: "self" },
      { event: "death_with_special", battle_t: 80, side: "enemy" },
      { event: "special_used", battle_t: 81, side: "enemy" },
      { event: "special_used", battle_t: 82, side: "enemy" },
      { event: "wipeout", battle_t: 95, side: "enemy" },
      // Marker slightly past lastChartT (135s) to verify xMax includes it.
      { event: "death_with_special", battle_t: 145, side: "enemy" },
    ]
  ) {
    h.send({ type: "event", battle_id: 7, ...ev });
  }

  // Send a backdated death event (battle_t = 131 < lastChartT - 2 = 133).
  // Previously this wiped chartPoints mid-battle and created a fake diagonal ramp!
  h.send({
    type: "event",
    event: "death",
    battle_id: 7,
    battle_t: 131,
    kills: 4,
    deaths: 4,
    alive_self: 3,
    alive_enemy: 4,
    team_kills: 0,
    team_deaths: 0,
  });

  // Personal aux line (#b9c7ff) must keep all 6 points (not wiped down to 2!).
  const personalPath = h.paths.find((p) => p.color === "#b9c7ff");
  assert(personalPath, "expected personal aux line to be drawn");
  assertEquals(
    personalPath.points.length,
    6,
    `backdated death event wiped chart history: got ${personalPath.points.length} points`,
  );

  // Compact padT = 32. All special diamonds & rings must sit strictly above padT.
  const padT = 32;
  const diamonds = h.polys.filter(
    (p) => p.color === "#39d8ff" || p.color === "#ff5f7e",
  );
  assertEquals(diamonds.length, 3, "expected 3 special_used diamonds");
  for (const d of diamonds) {
    for (const [, y] of d.points) {
      assert(
        y < padT,
        `diamond collided with +max gridline: y=${y} >= ${padT}`,
      );
    }
  }
  const ringStrokes = h.arcs.filter(
    (a) =>
      a.kind === "stroke" &&
      (a.color === "#39d8ff" || a.color === "#ff5f7e"),
  );
  assertEquals(
    ringStrokes.length,
    2,
    "expected both death_with_special rings (including t=145 past lastChartT)",
  );
  for (const ring of ringStrokes) {
    assert(
      ring.y + ring.r < padT,
      `ring collided with +max gridline: bottom=${ring.y + ring.r} >= ${padT}`,
    );
  }
  // Wipeout dashed line must start at padT (never crossing into the top gutter).
  const wipeLine = h.lines.find(
    (l) => l.color === "#7dff9e" && l.dash.length === 2,
  );
  assert(wipeLine, "expected wipeout dashed line");
  assertEquals(wipeLine.y1, padT);
  assert(wipeLine.y2 > padT + 100);

  // Now simulate a clock reset via `state` (t drops from 135 to 4):
  // stale tactical markers MUST be cleared together with chartPoints.
  h.send({
    type: "state",
    active: true,
    battle_id: 7,
    battle_t: 4,
    kills: 0,
    deaths: 0,
    alive_self: 4,
    alive_enemy: 4,
    team_kills: 0,
    team_deaths: 0,
  });
  const leftoverDiamonds = h.polys.filter(
    (p) => p.color === "#39d8ff" || p.color === "#ff5f7e",
  );
  const leftoverRings = h.arcs.filter(
    (a) =>
      a.kind === "stroke" &&
      (a.color === "#39d8ff" || a.color === "#ff5f7e"),
  );
  assertEquals(
    leftoverDiamonds.length,
    0,
    "stale diamonds lingered after reset",
  );
  assertEquals(leftoverRings.length, 0, "stale rings lingered after reset");
});

Deno.test("companion.html: mid-battle join without hydrate does not fabricate a (0:00, 0) diagonal ramp", async () => {
  const h = await bootPageHarness("./companion.html", {
    width: 340,
    height: 280,
  });
  h.send({
    type: "state",
    active: true,
    battle_id: 9,
    battle_t: 132,
    kills: 4,
    deaths: 3,
    alive_self: 4,
    alive_enemy: 4,
    team_kills: 0,
    team_deaths: 0,
  });
  h.send({
    type: "state",
    active: true,
    battle_id: 9,
    battle_t: 133,
    kills: 4,
    deaths: 4,
    alive_self: 3,
    alive_enemy: 4,
    team_kills: 0,
    team_deaths: 0,
  });
  // Only 2 points (132s and 133s), drawn as a single segment (in `lines`), NOT
  // a 3-point path starting from x = padL (0:00).
  const personalLine = h.lines.find((l) => l.color === "#b9c7ff");
  assert(personalLine, "expected 2-point personal segment");
  assert(
    personalLine.x1 > 150,
    `mid-battle join fabricated a 0:00 origin ramp (x1=${personalLine.x1})`,
  );
});

Deno.test("overlay.html: backdated event preserves history, clock reset clears tactical events, markers sit above +max", async () => {
  const h = await bootPageHarness("./overlay.html", {
    width: 1000,
    height: 520,
  });

  for (
    const [t, k, d, tk, td] of [
      [0, 0, 0, 0, 0],
      [40, 2, 1, 5, 3],
      [80, 3, 2, 8, 6],
      [135, 4, 3, 12, 9],
    ]
  ) {
    h.send({
      type: "state",
      live: true,
      active: true,
      battle_id: 12,
      battle_t: t,
      kills: k,
      deaths: d,
      alive_self: 4,
      alive_enemy: 4,
      team_kills: tk,
      team_deaths: td,
    });
  }
  for (
    const ev of [
      { event: "special_used", battle_t: 80, side: "self" },
      { event: "death_with_special", battle_t: 80, side: "enemy" },
      { event: "special_used", battle_t: 81, side: "enemy" },
      { event: "wipeout", battle_t: 95, side: "enemy" },
    ]
  ) {
    h.send({ type: "event", battle_id: 12, ...ev });
  }

  // Backdated death event must NOT wipe chartPoints.
  h.send({
    type: "event",
    event: "death",
    battle_id: 12,
    battle_t: 130,
    kills: 4,
    deaths: 4,
    alive_self: 3,
    alive_enemy: 4,
    team_kills: 12,
    team_deaths: 10,
  });

  const personalPath = h.paths.find((p) => p.color === "#b9c7ff");
  assert(personalPath, "expected personal path in overlay");
  assertEquals(personalPath.points.length, 5);

  const padT = 76;
  const diamonds = h.polys.filter(
    (p) => p.color === "#39d8ff" || p.color === "#ff5f7e",
  );
  assertEquals(diamonds.length, 2);
  for (const d of diamonds) {
    for (const [, y] of d.points) {
      assert(y < padT, `overlay diamond collided with +max: y=${y} >= ${padT}`);
    }
  }
  const ringStrokes = h.arcs.filter(
    (a) =>
      a.kind === "stroke" &&
      (a.color === "#39d8ff" || a.color === "#ff5f7e"),
  );
  assertEquals(ringStrokes.length, 1);
  assert(ringStrokes[0].y + ringStrokes[0].r < padT);

  const wipeLine = h.lines.find(
    (l) => l.color === "#7dff9e" && l.dash.length === 2,
  );
  assert(wipeLine, "expected overlay wipeout dashed line");
  assertEquals(wipeLine.y1, padT);

  // Clock reset via state clears tactical markers too.
  h.send({
    type: "state",
    live: true,
    active: true,
    battle_id: 12,
    battle_t: 3,
    kills: 0,
    deaths: 0,
    alive_self: 4,
    alive_enemy: 4,
    team_kills: 0,
    team_deaths: 0,
  });
  const leftoverDiamonds = h.polys.filter(
    (p) => p.color === "#39d8ff" || p.color === "#ff5f7e",
  );
  const leftoverRings = h.arcs.filter(
    (a) =>
      a.kind === "stroke" &&
      (a.color === "#39d8ff" || a.color === "#ff5f7e"),
  );
  assertEquals(leftoverDiamonds.length, 0);
  assertEquals(leftoverRings.length, 0);
});

Deno.test("companion & overlay ignore stale historical event counters instead of drawing a vertical spike", async () => {
  for (
    const [file, size] of [
      ["./companion.html", { width: 340, height: 280 }],
      ["./overlay.html", { width: 1000, height: 520 }],
    ] as const
  ) {
    const h = await bootPageHarness(file, size);
    for (
      const [t, k, d, tk, td] of [
        [30, 2, 0, 3, 1],
        [40, 3, 1, 6, 3],
        [52, 4, 1, 9, 5],
        [64, 5, 1, 11, 6],
      ]
    ) {
      h.send({
        type: "state",
        live: true,
        active: true,
        battle_id: 42,
        battle_t: t,
        kills: k,
        deaths: d,
        alive_self: 3,
        alive_enemy: 2,
        team_kills: tk,
        team_deaths: td,
      });
    }
    // Replay an older kill event from t=40 after state has reached t=64.
    h.send({
      type: "event",
      event: "kill",
      battle_id: 42,
      battle_t: 40,
      kills: 3,
      deaths: 1,
      alive_self: 3,
      alive_enemy: 3,
      team_kills: 6,
      team_deaths: 3,
    });
    const personalPath = h.paths.find((p) => p.color === "#b9c7ff");
    assert(personalPath, `${file}: expected personal path`);
    assertEquals(
      personalPath.points.length,
      4,
      `${file}: stale event appended a backward spike at lastChartT`,
    );
  }
});

Deno.test("overlay identifies OBS separately and clears score and victims on disconnection", async () => {
  const size = { width: 1000, height: 520 };
  for (
    const [search, obs, role] of [
      ["", true, "obs"],
      ["", false, "overlay"],
      ["?preview=1", true, "preview"],
      ["?edit=1", true, "editor"],
      ["?replay=1", true, "replay"],
    ] as const
  ) {
    const h = await bootPageHarness("./overlay.html", size, { search, obs });
    assertEquals(new URL(h.socketURL).searchParams.get("role"), role);
  }
  const h = await bootPageHarness("./overlay.html", size, { obs: true });
  h.openSocket();
  h.send({
    type: "state",
    live: true,
    active: true,
    battle_id: 8,
    kills: 7,
    deaths: 8,
  });
  h.send({ type: "hydrate", victims: [{ victim: "Fixture", count: 7 }] });
  assertEquals(Number(h.getEl("kills").textContent), 7);
  assert(h.getEl("victim-list").innerHTML.includes("Fixture"));
  h.closeSocket();
  assert(h.getEl("hud").classList.contains("idle"));
  assertEquals(Number(h.getEl("kills").textContent), 0);
  assertEquals(Number(h.getEl("deaths").textContent), 0);
  assertFalse(h.getEl("victim-list").innerHTML.includes("Fixture"));
});

Deno.test("overlay.html: ?preview=1 shows an idle waiting hint and OBS stays untouched", async () => {
  const size = { width: 1000, height: 520 };

  // Default OBS browser-source URL: no preview element is even created.
  const obs = await bootPageHarness("./overlay.html", size);
  assertEquals(
    obs.body.children.some((el) => el.id === "preview-wait"),
    false,
    "OBS overlay must not get the preview waiting banner",
  );

  const preview = await bootPageHarness("./overlay.html", size, {
    search: "?preview=1",
    language: "zh-CN",
  });
  const wait = preview.body.children.find((el) => el.id === "preview-wait");
  assert(wait, "preview waiting banner was not created");
  assert(wait.classList.contains("show"), "banner hidden while idle");
  assert(
    wait.textContent.includes("正在连接 · 等待对局开始"),
    `connecting hint: ${wait.textContent}`,
  );

  preview.openSocket();
  assert(wait.classList.contains("connected"), "connected style missing");
  assert(
    wait.textContent.includes(
      "已连接 · 等待对局开始（进入对战后自动显示 HUD）",
    ),
    `connected hint: ${wait.textContent}`,
  );

  // An idle state update keeps the hint; an active battle hides it.
  preview.send({
    type: "state",
    live: true,
    active: false,
    battle_id: 1,
    battle_t: 0,
    kills: 0,
    deaths: 0,
  });
  assert(wait.classList.contains("show"), "banner hidden while idle state");
  preview.send({
    type: "state",
    live: true,
    active: true,
    battle_id: 1,
    battle_t: 1,
    kills: 0,
    deaths: 0,
  });
  assert(!wait.classList.contains("show"), "banner stayed during battle");
  preview.send({
    type: "state",
    live: true,
    active: false,
    battle_id: 1,
    battle_t: 1,
    kills: 0,
    deaths: 0,
  });
  assert(wait.classList.contains("show"), "banner did not return after battle");

  preview.closeSocket();
  assert(
    wait.textContent.includes("正在连接 · 等待对局开始"),
    `disconnected hint: ${wait.textContent}`,
  );

  const edit = await bootPageHarness("./overlay.html", size, {
    search: "?preview=1&edit=1",
  });
  assertEquals(
    edit.body.children.some((el) => el.id === "preview-wait"),
    false,
    "edit mode must not get the preview waiting banner",
  );

  const english = await bootPageHarness("./overlay.html", size, {
    search: "?preview=1",
    language: "en-US",
  });
  const enWait = english.body.children.find((el) => el.id === "preview-wait");
  assert(enWait, "english preview banner was not created");
  assert(
    enWait.textContent.includes("Connecting · Waiting for battle"),
    `english hint: ${enWait.textContent}`,
  );
});

Deno.test("overlay.html: ENEMIES keeps hidden victim counts across a late name merge", async () => {
  const h = await bootPageHarness("./overlay.html", {
    width: 1000,
    height: 520,
  });
  h.send({
    type: "state",
    live: true,
    active: true,
    battle_id: 7,
    battle_t: 30,
    kills: 0,
    deaths: 0,
    alive_self: 4,
    alive_enemy: 4,
    team_kills: 0,
    team_deaths: 0,
  });
  const kill = (id: number, victim: string, kills: number) => {
    h.send({
      type: "event",
      event: "kill",
      t: 30 + kills,
      battle_id: 7,
      battle_t: 30 + kills,
      kills,
      deaths: 0,
      alive_self: 4,
      alive_enemy: 4,
      team_kills: kills,
      team_deaths: 0,
      victim,
      victim_id: id,
    });
  };
  // Real 4-enemy roster plus a transient fifth OCR-split row.
  kill(1, "ん", 1);
  kill(2, "さとう", 2);
  kill(3, "Kouta", 3);
  kill(4, "うなぎチャハーン", 4);
  kill(5, "なーン", 5);

  const list = h.getEl("victim-list");
  assert(list.innerHTML.includes("+1 MORE"), list.innerHTML);
  assert(list.innerHTML.includes("x1"), list.innerHTML);
  // The top four rows are shown; the fifth stays in memory, not discarded.
  assertEquals((list.innerHTML.match(/class="victim-row"/g) ?? []).length, 4);

  // A late canonical name folds the hidden OCR-split row back into its owner;
  // its kill is recovered instead of lost to an earlier truncation.
  h.send({
    type: "name",
    id: 4,
    victim: "うなぎチャハーン",
    meaning: "鳗鱼茶饭",
    merged: [5],
  });
  assert(!list.innerHTML.includes("+1 MORE"), list.innerHTML);
  assert(list.innerHTML.includes("うなぎチャハーン"), list.innerHTML);
  assert(list.innerHTML.includes("x2"), list.innerHTML);
  assertEquals((list.innerHTML.match(/class="victim-row"/g) ?? []).length, 4);
});

Deno.test("overlay.html: hydrate keeps overflow rows and same-id fuller names win", async () => {
  const h = await bootPageHarness("./overlay.html", {
    width: 1000,
    height: 520,
  });
  h.send({
    type: "hydrate",
    battle_id: 9,
    victims: [
      { id: 1, victim: "ん", count: 3 },
      { id: 2, victim: "さとう", count: 1 },
      { id: 3, victim: "Kouta", count: 1 },
      { id: 4, victim: "なーン", count: 1 },
      { id: 5, victim: "あ", count: 1 },
    ],
    chartPoints: [],
    events: [],
    objectivePoints: [],
  });
  const list = h.getEl("victim-list");
  assert(list.innerHTML.includes("+1 MORE"), list.innerHTML);
  h.send({
    type: "name",
    id: 4,
    victim: "うなぎチャハーン",
    meaning: null,
    merged: [5],
  });
  assert(list.innerHTML.includes("うなぎチャハーン"), list.innerHTML);
  assert(!list.innerHTML.includes("+1 MORE"), list.innerHTML);
  assert(list.innerHTML.includes("x2"), list.innerHTML);

  // A same-cluster OCR upgrade replaces the clipped display text while
  // adding the kill to the same row.
  h.send({
    type: "event",
    event: "kill",
    t: 40,
    battle_id: 9,
    battle_t: 40,
    kills: 1,
    deaths: 0,
    alive_self: 4,
    alive_enemy: 4,
    team_kills: 1,
    team_deaths: 0,
    victim: "うなぎチャハーン",
    victim_id: 4,
  });
  assert(list.innerHTML.includes("うなぎチャハーン"), list.innerHTML);
  assert(list.innerHTML.includes("x3"), list.innerHTML);
});
