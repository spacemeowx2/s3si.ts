import { join, resolve } from "node:path";
import type { RuntimeScenarioResult } from "./types.ts";
import { runCmd } from "./worktree.ts";

function collect(dir: string): string[] {
  const out: string[] = [];
  try {
    for (const entry of Deno.readDirSync(dir)) {
      if (entry.isFile && entry.name.endsWith(".png")) {
        out.push(join(dir, entry.name));
      }
    }
  } catch {
    // The screenshots are for reviewers; a missing folder is not a failure.
  }
  return out.sort();
}

/**
 * The main window is native UI, so the runtime check runs its Go view tests
 * instead of driving a web page in Chromium. The tests render the profiles, battles and live
 * pages, switch tabs, open the palette, diagnostics and every dialog, update
 * profile state, and write PNGs when S3SI_NATIVE_SHOT names a folder.
 */
export async function runNativeUIRuntime(
  targetDir: string,
  screenshotsDir: string,
): Promise<{
  scenario: RuntimeScenarioResult;
  screenshots: Array<{ name: string; path: string; caption: string }>;
}> {
  const guiDir = join(resolve(targetDir), "gui");
  const started = performance.now();
  const res = await runCmd(
    "go",
    ["test", "-count=1", "-run", "TestNative", "./..."],
    guiDir,
    { S3SI_NATIVE_SHOT: screenshotsDir },
  );
  const durationMs = Math.round(performance.now() - started);
  const output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
  const shots = collect(screenshotsDir);
  const scenario: RuntimeScenarioResult = {
    id: "gui-native-views",
    name:
      "Native UI views (profiles, battles, palette, diagnostics, live, dialogs)",
    featureId: "gui.profiles",
    status: res.ok ? "pass" : "fail",
    durationMs,
    details: res.ok
      ? `Native UI view tests passed; ${shots.length} screenshot(s) written.`
      : `go test failed with exit code ${res.code}: ${output.slice(-1200)}`,
    screenshots: shots,
    assertions: [
      {
        name: "Native view tests pass",
        passed: res.ok,
        detail: res.ok ? undefined : output.slice(-800),
      },
      {
        name: "Screenshots rendered",
        passed: shots.length > 0,
        detail: `${shots.length} PNG(s)`,
      },
    ],
  };
  return {
    scenario,
    screenshots: shots.map((path) => {
      const name = path.split(/[\\/]/).pop() ?? path;
      return {
        name: name.replace(/\.png$/i, ""),
        path,
        caption: `Native UI — ${name}`,
      };
    }),
  };
}
