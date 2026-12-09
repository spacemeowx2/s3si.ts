import { assert, assertEquals } from "../dev_deps.ts";
import { type SampleIO, SampleStore, validateSample } from "./store.ts";

const sample = {
  schema: "s3si-share/1",
  kind: "battle_events",
  sample_id: "0123456789abcdef",
  captured_at: "2026-12-09T04:05:06Z",
  local_source: "live_next",
  battle: { rule: "AREA", mode: "REGULAR", duration_s: 120.5, knockout: true },
  self: { kills: 3, deaths: 2 },
  events: [{ kind: "kill", t: 31.235 }, { kind: "death", t: 60 }],
};

function valid(overrides: Record<string, unknown> = {}) {
  return { ...sample, ...overrides };
}

Deno.test("validateSample keeps the allowlisted shape", () => {
  const result = validateSample(valid());
  assert(result.ok);
  assertEquals(result.sample.schema, "s3si-share/1");
  assertEquals(result.sample.sample_id, "0123456789abcdef");
  assertEquals(result.sample.self, { kills: 3, deaths: 2 });
  assertEquals(result.sample.events, [
    { kind: "kill", t: 31.235 },
    { kind: "death", t: 60 },
  ]);
});

Deno.test("validateSample drops unknown keys and rejects identity fields", () => {
  const result = validateSample(valid({
    player: { name: "Space" },
    token: "sekret",
    match_id: "2026-11-29_07-04-37",
    replay_code: "ABCD1234",
  }));
  assert(result.ok);
  const text = JSON.stringify(result.sample);
  for (const leaked of ["Space", "sekret", "2026-11-29", "ABCD1234"]) {
    assertEquals(text.includes(leaked), false, `stored ${leaked}`);
  }
});

Deno.test("validateSample rejects malformed envelopes", () => {
  for (
    const bad of [
      null,
      [],
      valid({ schema: "other" }),
      valid({ kind: "other" }),
      valid({ sample_id: "not-a-hash" }),
      valid({ sample_id: "0123456789ABCDEF" }),
      valid({ captured_at: "yesterday" }),
      { ...valid(), battle: undefined, self: undefined, events: undefined },
    ]
  ) {
    const result = validateSample(bad);
    assertEquals(result.ok, false, `accepted ${JSON.stringify(bad)}`);
  }
});

Deno.test("validateSample requires diffs for a diff sample", () => {
  const base = valid({ kind: "diff_sample" });
  assertEquals(validateSample(base).ok, false);
  const withDiffs = validateSample({
    ...base,
    diffs: [
      {
        field: "self.deaths",
        status: "mismatch",
        local: 7,
        truth: 8,
        delta: -1,
      },
      { field: "bad field", status: "mismatch" },
      { field: "self.kills", status: "weird" },
    ],
  });
  assert(withDiffs.ok);
  assertEquals(withDiffs.sample.diffs, [
    { field: "self.deaths", status: "mismatch", local: 7, truth: 8, delta: -1 },
  ]);
});

const memoryIO = (): SampleIO => {
  const files = new Map<string, string>();
  return {
    ensureDir() {
      return Promise.resolve();
    },
    read(path) {
      return Promise.resolve(files.get(path) ?? null);
    },
    append(path, line) {
      files.set(path, (files.get(path) ?? "") + line);
      return Promise.resolve();
    },
  };
};

Deno.test("SampleStore is idempotent by sample_id and reloads ids", async () => {
  const io = memoryIO();
  const store = await SampleStore.open("/samples", io);
  const parsed = validateSample(valid());
  assert(parsed.ok);

  assertEquals(await store.add(parsed.sample, new Date(0)), true);
  assertEquals(await store.add(parsed.sample, new Date(0)), false);
  assertEquals(store.size, 1);

  const reopened = await SampleStore.open("/samples", io);
  assertEquals(reopened.size, 1);
  assertEquals(await reopened.add(parsed.sample, new Date(0)), false);

  const other = validateSample(valid({ sample_id: "fedcba9876543210" }));
  assert(other.ok);
  assertEquals(await reopened.add(other.sample, new Date(0)), true);
  assertEquals(reopened.size, 2);

  const lines = ((await io.read(reopened.file())) ?? "").trim().split("\n");
  assertEquals(lines.length, 2);
  const first = JSON.parse(lines[0]);
  assertEquals(first.sample_id, "0123456789abcdef");
  assertEquals(first.received_at, new Date(0).toISOString());
});

const writeGranted =
  (await Deno.permissions.query({ name: "write", path: "." })).state ===
    "granted";

Deno.test({
  name: "SampleStore writes samples.jsonl on disk",
  ignore: !writeGranted,
  async fn() {
    const dir = await Deno.makeTempDir();
    try {
      const store = await SampleStore.open(dir);
      const parsed = validateSample(valid());
      assert(parsed.ok);
      assertEquals(await store.add(parsed.sample, new Date(0)), true);
      const lines = (await Deno.readTextFile(store.file())).trim().split("\n");
      assertEquals(lines.length, 1);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});
