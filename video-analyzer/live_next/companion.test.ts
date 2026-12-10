import {
  type AccessInput,
  companionTokenFrom,
  companionUrl,
  decideAccess,
  isLoopbackHost,
  normalizeRemoteHost,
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
