import { assert, assertEquals } from "../../dev_deps.ts";
import { join, resolve } from "node:path";
import {
  buildKernelReplayArgs,
  DEGRADED_EXIT_CODE,
  probeGoldenObservations,
} from "./replay_golden.ts";

const HERE = import.meta.dirname ?? resolve(".");
const ROOT = resolve(HERE, "..", "..");
const SCRIPT = join(HERE, "replay_golden.ts");

async function runDriver(obsDir: string): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  const res = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", SCRIPT],
    cwd: ROOT,
    env: { ...Deno.env.toObject(), S3SI_GOLDEN_OBS_DIR: obsDir },
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: res.code,
    stdout: new TextDecoder().decode(res.stdout),
    stderr: new TextDecoder().decode(res.stderr),
  };
}

Deno.test("replay:golden probe reports missing observation dir explicitly", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "s3si-replay-golden-missing-" });
  try {
    const missing = join(tmp, "does-not-exist");
    const probe = await probeGoldenObservations(missing);
    assertEquals(probe.status, "missing-dir");
    assertEquals(probe.streams, []);
    assert(probe.notice?.includes("DEGRADED"));
    assert(probe.notice?.includes("not found"));
    assert(probe.notice?.includes("S3SI_GOLDEN_OBS_DIR"));
    assert(probe.notice?.includes("fixtures"));
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("replay:golden probe reports no matching streams explicitly", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "s3si-replay-golden-empty-" });
  try {
    await Deno.writeTextFile(join(tmp, "notes.txt"), "not a stream\n");
    const probe = await probeGoldenObservations(tmp);
    assertEquals(probe.status, "no-streams");
    assertEquals(probe.streams, []);
    assert(probe.notice?.includes("DEGRADED"));
    assert(probe.notice?.includes("no *.jsonl streams"));
    assert(probe.notice?.includes("S3SI_GOLDEN_OBS_DIR"));
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("replay:golden probe sorts real streams and builds strict args", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "s3si-replay-golden-ok-" });
  try {
    await Deno.writeTextFile(join(tmp, "b.jsonl"), "{}\n");
    await Deno.writeTextFile(join(tmp, "a.jsonl"), "{}\n");
    await Deno.writeTextFile(join(tmp, "ignore.json"), "{}\n");
    const probe = await probeGoldenObservations(tmp);
    assertEquals(probe.status, "ready");
    assertEquals(probe.notice, null);
    assertEquals(probe.streams, [join(tmp, "a.jsonl"), join(tmp, "b.jsonl")]);
    assertEquals(buildKernelReplayArgs(probe.streams), [
      "--input",
      join(tmp, "a.jsonl"),
      "--input",
      join(tmp, "b.jsonl"),
      "--strict-freshness",
    ]);
    assertEquals(buildKernelReplayArgs([]), ["--strict-freshness"]);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("replay:golden exits with degraded code and clear hint on missing/empty dirs", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "s3si-replay-golden-cli-" });
  try {
    const missing = join(tmp, "missing");
    const missingRes = await runDriver(missing);
    assertEquals(missingRes.code, DEGRADED_EXIT_CODE);
    assert(missingRes.stderr.includes("DEGRADED"));
    assert(missingRes.stderr.includes("not found"));
    assert(missingRes.stderr.includes("S3SI_GOLDEN_OBS_DIR"));
    assert(missingRes.stderr.includes("fixtures"));
    assert(missingRes.stdout.includes("observations:"));

    const empty = join(tmp, "empty");
    await Deno.mkdir(empty);
    await Deno.writeTextFile(join(empty, "notes.txt"), "not a stream\n");
    const emptyRes = await runDriver(empty);
    assertEquals(emptyRes.code, DEGRADED_EXIT_CODE);
    assert(emptyRes.stderr.includes("DEGRADED"));
    assert(emptyRes.stderr.includes("no *.jsonl streams"));
    assert(emptyRes.stdout.includes("observations:"));
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});
