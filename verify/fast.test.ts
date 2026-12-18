import { assertEquals } from "../dev_deps.ts";
import { join } from "node:path";
import { goldenReplayStep } from "./fast.ts";

async function withRepo(
  tasks: Record<string, string>,
  fn: (root: string, obsDir: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "s3si-fast-test-" });
  const obsDir = join(root, "observations");
  try {
    await Deno.writeTextFile(
      join(root, "deno.json"),
      JSON.stringify({ tasks }) + "\n",
    );
    await fn(root, obsDir);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("goldenReplayStep: replay:golden is never called when no streams exist", async () => {
  const tasks = {
    "replay:golden":
      'sh -c \'for f in "$obs_dir"/*.jsonl; do set -- "$@" --input "$f"; done; exec deno run -A kernel_replay.ts "$@" --strict-freshness\'',
  };
  await withRepo(tasks, async (root, obsDir) => {
    // Missing observation directory: fall back to checked-in fixtures.
    const missing = await goldenReplayStep(root, { obsDir });
    assertEquals(missing.args, [
      "task",
      "replay:kernel",
      "--",
      "--strict-freshness",
    ]);
    assertEquals(missing.name.includes("fixtures"), true);

    // Empty observation directory (no *.jsonl): still fall back to fixtures.
    await Deno.mkdir(obsDir, { recursive: true });
    await Deno.writeTextFile(join(obsDir, "notes.txt"), "not a stream\n");
    const empty = await goldenReplayStep(root, { obsDir });
    assertEquals(empty.args, [
      "task",
      "replay:kernel",
      "--",
      "--strict-freshness",
    ]);
    assertEquals(empty.name.includes("fixtures"), true);
  });
});

Deno.test("goldenReplayStep: replay:golden is used only when streams exist", async () => {
  await withRepo(
    { "replay:golden": "sh -c '...'" },
    async (root, obsDir) => {
      await Deno.mkdir(obsDir, { recursive: true });
      await Deno.writeTextFile(join(obsDir, "a.jsonl"), "{}\n");
      const step = await goldenReplayStep(root, { obsDir });
      assertEquals(step.args, ["task", "replay:golden"]);
      assertEquals(step.name.includes("1 stream(s)"), true);
      assertEquals(step.name.includes("replay:golden"), true);
    },
  );
});

Deno.test("goldenReplayStep: streams without replay:golden call kernel replay with sorted inputs", async () => {
  await withRepo({}, async (root, obsDir) => {
    await Deno.mkdir(obsDir, { recursive: true });
    await Deno.writeTextFile(join(obsDir, "b.jsonl"), "{}\n");
    await Deno.writeTextFile(join(obsDir, "a.jsonl"), "{}\n");
    await Deno.writeTextFile(join(obsDir, "ignore.json"), "{}\n");
    const step = await goldenReplayStep(root, { obsDir });
    assertEquals(step.args, [
      "task",
      "replay:kernel",
      "--",
      "--input",
      join(obsDir, "a.jsonl"),
      "--input",
      join(obsDir, "b.jsonl"),
      "--strict-freshness",
    ]);
    assertEquals(step.name.includes("2 stream(s)"), true);
    assertEquals(step.name.includes("replay:kernel"), true);
  });
});
