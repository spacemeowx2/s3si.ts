import { assertEquals } from "../../dev_deps.ts";
import { resolveAssistAsync } from "./pipeline.ts";

Deno.test("resolveAssistAsync honors explicit assistAsync overrides", () => {
  assertEquals(resolveAssistAsync({ assistAsync: true }), true);
  assertEquals(
    resolveAssistAsync({
      assistAsync: true,
      file: "match.mp4",
      realtime: false,
    }),
    true,
  );
  assertEquals(
    resolveAssistAsync({ assistAsync: true, file: "match.mp4" }),
    true,
  );
  assertEquals(resolveAssistAsync({ assistAsync: false }), false);
  assertEquals(
    resolveAssistAsync({
      assistAsync: false,
      file: "match.mp4",
      realtime: true,
    }),
    false,
  );
  assertEquals(
    resolveAssistAsync({
      assistAsync: false,
      file: "match.mp4",
      realtime: false,
    }),
    false,
  );
});

Deno.test("resolveAssistAsync enables worker mode for live capture", () => {
  assertEquals(resolveAssistAsync({}), true);
  assertEquals(resolveAssistAsync({ realtime: true }), true);
  assertEquals(resolveAssistAsync({ realtime: false }), true);
});

Deno.test("resolveAssistAsync enables worker mode for realtime file replay and sync for offline file runs", () => {
  // Interactive GUI / server.ts --file <path> (args.realtime defaults to true)
  assertEquals(
    resolveAssistAsync({ file: "recording.mp4", realtime: true }),
    true,
  );
  // Offline evaluation: eval_lomo.ts, run_file.ts, server.ts --no-realtime
  assertEquals(
    resolveAssistAsync({ file: "recording.mp4", realtime: false }),
    false,
  );
  // File mode with omitted realtime stays deterministic/sync
  assertEquals(
    resolveAssistAsync({ file: "recording.mp4", realtime: undefined }),
    false,
  );
});
