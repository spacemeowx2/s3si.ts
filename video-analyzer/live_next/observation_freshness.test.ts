/**
 * Freshness guard tests: a recording must never be silently reused after the
 * model or sensor stack changed.
 */
import { assert, assertEquals } from "../../dev_deps.ts";
import {
  type ActiveObservationPins,
  activeObservationPins,
  buildObservationHeader,
  compareObservationFreshness,
  formatStaleObservations,
  SENSOR_FINGERPRINT_FILES,
  sensorFingerprint,
} from "./observation_freshness.ts";
import {
  decodeObservationHeader,
  encodeObservationHeader,
  type FrameObservation,
  OBSERVATION_HEADER_KIND,
  OBSERVATION_VERSION,
  ObservationDecodeError,
} from "./kernel/observation.ts";
import { createObservationRecorder } from "./observation_record.ts";
import { loadTrace } from "./replay.ts";
import { freshnessExitCode, parseReplayArgs } from "./kernel_replay.ts";

async function sensorDir(): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "s3si-sensor-" });
  for (const file of SENSOR_FINGERPRINT_FILES) {
    await Deno.writeTextFile(
      `${dir}/${file}`,
      `// ${file}\nexport const SENSOR = 1;\n`,
    );
  }
  return dir;
}

function active(
  modelSha256: string | null,
  fingerprint: string,
): ActiveObservationPins {
  return {
    modelSha256,
    sensorFingerprint: fingerprint,
    sensorFiles: SENSOR_FINGERPRINT_FILES,
    modelPath: "/models/assist-yolo.onnx",
  };
}

Deno.test("observation header round-trips and rejects malformed pins", () => {
  const header = {
    kind: OBSERVATION_HEADER_KIND,
    schemaVersion: OBSERVATION_VERSION,
    modelSha256: "a".repeat(64),
    sensorFingerprint: "b".repeat(64),
  } as const;
  assertEquals(
    decodeObservationHeader(encodeObservationHeader(header)),
    header,
  );
  try {
    decodeObservationHeader(
      JSON.stringify({ ...header, modelSha256: "not-a-sha" }),
    );
    throw new Error("expected a decode error");
  } catch (error) {
    assert(error instanceof ObservationDecodeError);
  }
});

Deno.test("sensor fingerprint changes when a sensor file changes", async () => {
  const dir = await sensorDir();
  try {
    const before = await sensorFingerprint(dir);
    await Deno.writeTextFile(
      `${dir}/ocr.ts`,
      "// ocr.ts\nexport const SENSOR = 2;\n",
    );
    const after = await sensorFingerprint(dir);
    assert(before !== after, "a changed sensor file must change the hash");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("buildObservationHeader pins the model and sensor identity", async () => {
  const dir = await sensorDir();
  try {
    const header = await buildObservationHeader({
      liveNextDir: dir,
      modelSha256: "c".repeat(64),
      recordedAt: "2026-12-14T00:00:00.000Z",
    });
    assertEquals(header.kind, OBSERVATION_HEADER_KIND);
    assertEquals(header.schemaVersion, OBSERVATION_VERSION);
    assertEquals(header.modelSha256, "c".repeat(64));
    assertEquals(header.sensorFingerprint, await sensorFingerprint(dir));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a missing header is unpinned, never stale", () => {
  const result = compareObservationFreshness(
    null,
    active("a".repeat(64), "b".repeat(64)),
  );
  assertEquals(result.status, "unpinned");
});

Deno.test("matching pins are fresh; a changed model or sensor is stale", () => {
  const fingerprint = "b".repeat(64);
  const header = {
    kind: OBSERVATION_HEADER_KIND,
    schemaVersion: OBSERVATION_VERSION,
    modelSha256: "a".repeat(64),
    sensorFingerprint: fingerprint,
  } as const;
  assertEquals(
    compareObservationFreshness(
      header,
      active("a".repeat(64), fingerprint),
    ).status,
    "fresh",
  );
  const model = compareObservationFreshness(
    header,
    active("c".repeat(64), fingerprint),
  );
  assertEquals(model.status, "stale");
  assert(model.reasons.some((reason) => reason.includes("recorded_sha")));
  assert(model.reasons.some((reason) => reason.includes("active_sha")));
  assertEquals(
    compareObservationFreshness(
      header,
      active("a".repeat(64), "d".repeat(64)),
    ).status,
    "stale",
  );
});

Deno.test("a missing active model is unpinned, not a fabricated mismatch", () => {
  const header = {
    kind: OBSERVATION_HEADER_KIND,
    schemaVersion: OBSERVATION_VERSION,
    modelSha256: "a".repeat(64),
    sensorFingerprint: "b".repeat(64),
  } as const;
  assertEquals(
    compareObservationFreshness(header, active(null, "b".repeat(64))).status,
    "unpinned",
  );
});

Deno.test("stale output names both shas and the re-record command", () => {
  const header = {
    kind: OBSERVATION_HEADER_KIND,
    schemaVersion: OBSERVATION_VERSION,
    modelSha256: "1".repeat(64),
    sensorFingerprint: "2".repeat(64),
  } as const;
  const freshness = compareObservationFreshness(
    header,
    active("3".repeat(64), "4".repeat(64)),
  );
  const text = formatStaleObservations(
    "stream.jsonl.gz",
    freshness,
    "record it",
  );
  assert(text.includes("STALE_OBSERVATIONS"));
  assert(text.includes("recorded_sha"));
  assert(text.includes("active_sha"));
  assert(text.includes("record it"));
});

Deno.test("activeObservationPins includes the pre-session timer sensor", async () => {
  const dir = await sensorDir();
  try {
    const pins = await activeObservationPins(dir, `${dir}/assist-yolo.onnx`);
    assertEquals(pins.modelSha256, null);
    assertEquals(pins.sensorFiles, SENSOR_FINGERPRINT_FILES);
    assert(pins.sensorFiles.includes("entry_timer.ts"));
    assertEquals(pins.sensorFingerprint.length, 64);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("replay args accept the npm-style isolated -- separator", () => {
  const args = parseReplayArgs([
    "--",
    "--input",
    "stream.jsonl",
    "--strict-freshness",
  ]);
  assertEquals(args.inputs, ["stream.jsonl"]);
  assertEquals(args.strictFreshness, true);
});

Deno.test("strict freshness exits non-zero only for a stale stream", () => {
  const fresh = compareObservationFreshness(
    {
      kind: OBSERVATION_HEADER_KIND,
      schemaVersion: OBSERVATION_VERSION,
      modelSha256: null,
      sensorFingerprint: "b".repeat(64),
    },
    active(null, "b".repeat(64)),
  );
  const stale = compareObservationFreshness(
    {
      kind: OBSERVATION_HEADER_KIND,
      schemaVersion: OBSERVATION_VERSION,
      modelSha256: "a".repeat(64),
      sensorFingerprint: "b".repeat(64),
    },
    active("c".repeat(64), "b".repeat(64)),
  );
  assertEquals(freshnessExitCode([fresh], true), 0);
  assertEquals(freshnessExitCode([stale], false), 0);
  assertEquals(freshnessExitCode([stale], true), 1);
});

Deno.test("the recorder writes the header as the first JSONL line", async () => {
  const dir = await sensorDir();
  const path = `${dir}/stream.jsonl`;
  try {
    const header = await buildObservationHeader({
      liveNextDir: dir,
      modelSha256: "e".repeat(64),
      recordedAt: "2026-12-14T00:00:00.000Z",
    });
    const recorder = await createObservationRecorder(path, { header });
    const frame: FrameObservation = {
      v: OBSERVATION_VERSION,
      frame: 0,
      t: 0,
      screen: {
        active: true,
        map_open: null,
        hud: true,
        menu: null,
        finish_banner: null,
        result_screen: null,
      },
      timer: null,
      death_banner: null,
      respawn: null,
      feed: { observed: true, cards: [], rows: [], events: [] },
      assists: [],
      markers: { width: 640, height: 360 },
      enemy: { slots: null, count: null },
      objective: null,
      special: null,
    };
    await recorder.write(frame);
    await recorder.close();
    const loaded = await loadTrace(path);
    assertEquals(loaded.header?.modelSha256, "e".repeat(64));
    assertEquals(loaded.scenarios[0].frames.length, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("icon, sampling and special changes invalidate stored observations", async () => {
  const dir = await sensorDir();
  try {
    let before = await sensorFingerprint(dir);
    for (
      const name of [
        "team.ts",
        "roster.ts",
        "pipeline.ts",
        "special_hud.ts",
        "two_stage_gate.ts",
      ]
    ) {
      await Deno.writeTextFile(dir + "/" + name, "// modified\n", {
        append: true,
      });
      const after = await sensorFingerprint(dir);
      assert(before !== after, name);
      before = after;
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
