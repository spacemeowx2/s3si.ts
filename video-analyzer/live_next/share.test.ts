import { assertEquals, assertStringIncludes } from "../../dev_deps.ts";
import {
  buildSessionSample,
  type SessionEvent,
  writeSessionSample,
} from "./share.ts";

const base = {
  battleId: 4,
  sessionId: 1,
  startedAt: 10,
  endedAt: 130.5,
  kills: 3,
  deaths: 2,
  events: [
    { kind: "kill" as const, t: 31.23456 },
    { kind: "death" as const, t: 60 },
    { kind: "kill" as const, t: 90.005 },
  ],
};

Deno.test("buildSessionSample keeps counts, times and no identity", () => {
  const sample = buildSessionSample(base);
  assertEquals(sample && sample.kind, "battle_events");
  assertEquals(sample && sample.self, { kills: 3, deaths: 2 });
  assertEquals(sample && sample.battle, { duration_s: 120.5 });
  assertEquals(sample && sample.events, [
    { kind: "kill", t: 31.235 },
    { kind: "death", t: 60 },
    { kind: "kill", t: 90.005 },
  ]);
  // Assists must not be invented as 0: the pipeline does not count them.
  assertEquals(sample && "assists" in (sample.self as object), false);
  const text = JSON.stringify(sample);
  for (const leaked of ["victim", "player", "name", "token", "replay"]) {
    assertEquals(text.includes(leaked), false, `sample leaked ${leaked}`);
  }
});

Deno.test("buildSessionSample refuses menu noise and bad input", () => {
  assertEquals(buildSessionSample({ ...base, kills: 0, deaths: 0 }), null);
  assertEquals(buildSessionSample({ ...base, kills: Number.NaN }), null);
  assertEquals(buildSessionSample({ ...base, endedAt: Number.NaN }), null);
  assertEquals(buildSessionSample({ ...base, battleId: Number.NaN }), null);
});

Deno.test("buildSessionSample drops unknown event kinds and caps the list", () => {
  const events: SessionEvent[] = Array.from(
    { length: 4100 },
    (_, i) => ({
      kind: (i % 2 === 0 ? "kill" : "death") as "kill" | "death",
      t: i / 10,
    }),
  );
  events.push({ kind: "assist" as const, t: 1 });
  const sample = buildSessionSample({ ...base, events });
  assertEquals((sample?.events as unknown[]).length, 4000);
  const kinds = new Set(
    (sample?.events as { kind: string }[]).map((event) => event.kind),
  );
  assertEquals(kinds.has("assist"), false);
});

Deno.test("writeSessionSample creates the inbox and a readable file", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const sample = buildSessionSample(base)!;
    const path = await writeSessionSample(`${dir}/inbox/`, sample);
    assertStringIncludes(path.replaceAll("\\", "/"), "/inbox/");
    assertEquals(JSON.parse(await Deno.readTextFile(path)), sample);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
