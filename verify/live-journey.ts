/**
 * Drive the live camera reader, recognition, HTTP/WebSocket server and real
 * browser overlay with a short, local game recording. Only the physical
 * camera and the OBS host marker are simulated. No state messages are injected.
 *
 * deno run -A --config video-analyzer/deno.json verify/live-journey.ts <media-dir>
 */
import { join, resolve } from "node:path";
import {
  CTX_H,
  CTX_W,
  ffmpegCommand,
} from "../video-analyzer/live_next/camera.ts";
import type { PipelineState } from "../video-analyzer/live_next/pipeline.ts";
import { CdpPage } from "./cdp.ts";
import { checkModels, resultFrames, sample, sourceName } from "./live-entry.ts";

const root = resolve(import.meta.dirname!, "..");
const analyzer = join(root, "video-analyzer");
const device = "s3si-fixture";

type Health = {
  mode: string;
  obs_clients: number;
  preview_clients: number;
  replay_clients: number;
  state: PipelineState & { error?: string };
};

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function summary(s: PipelineState) {
  return {
    frames: s.frames,
    context: s.context,
    entry: s.entry_state,
    suppressed: s.entry_suppressed,
    active: s.active,
    battle: s.battle_id,
    timer: s.timer,
    timerSource: s.timer_source,
  };
}

async function waitForHealth(
  base: string,
  phase: string,
  matches: (s: PipelineState) => boolean,
) {
  const deadline = performance.now() + 10_000;
  let last: PipelineState | undefined;
  while (performance.now() < deadline) {
    const response = await fetch(base + "healthz", {
      signal: AbortSignal.timeout(2000),
    });
    const h: Health = await response.json();
    check(h.mode === "live" && h.state.source === device, "wrong input");
    check(!h.state.error, h.state.error ?? "analyzer error");
    check(h.preview_clients === 0 && h.replay_clients === 0, "wrong WS role");
    last = h.state;
    if (h.obs_clients === 1 && matches(h.state)) return h.state;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `Timed out at ${phase} ${JSON.stringify(last && summary(last))}`,
  );
}

async function buildAdapter(tmp: string) {
  // A Windows verification host may have the portable runtime but no Go SDK.
  // The supplied adapter is built from verify/fixtures/live-camera.go.
  const supplied = Deno.env.get("S3SI_FIXTURE_CAMERA");
  if (supplied) {
    check((await Deno.stat(supplied)).isFile, "Missing camera adapter");
    return resolve(supplied);
  }
  const path = join(tmp, Deno.build.os === "windows" ? "camera.exe" : "camera");
  const build = await new Deno.Command("go", {
    args: [
      "build",
      "-o",
      path,
      join(root, "verify", "fixtures", "live-camera.go"),
    ],
    env: { GOTOOLCHAIN: "local", CGO_ENABLED: "0" },
    stderr: "inherit",
  }).output();
  check(build.success, "Could not build the local camera adapter");
  return path;
}

type LiveHooks = {
  beforeCapture: () => Promise<void>;
  inBattle: (base: string, inputKey: string) => Promise<void>;
};

async function journey(
  tmp: string,
  media: string,
  out: string,
  hooks?: LiveHooks,
) {
  await checkModels();
  const file = join(tmp, "inset.mkv");
  const start = join(tmp, "start");
  const inputKey = crypto.randomUUID();
  const adapter = await buildAdapter(tmp);
  await sample(join(media, sourceName), file, true);
  await Deno.mkdir(out, { recursive: true });
  const page = await CdpPage.launch({ width: 1920, height: 1080 });
  let server: Deno.ChildProcess | undefined;
  try {
    // This is the single OBS environment capability the real page checks
    // before choosing its role. The application owns its socket and display.
    await page.addInitScript("window.obsstudio = Object.freeze({})");
    server = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        "--config",
        join(analyzer, "deno.json"),
        join(analyzer, "live_next", "server.ts"),
        "--source",
        device,
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--no-llm",
        "--auto-layout",
        "--fps",
        "10",
      ],
      env: {
        S3SI_LAN_COMPANION: "0",
        S3SI_OVERLAY_LAYOUT: join(tmp, "overlay-layout.json"),
        S3SI_FFMPEG: adapter,
        S3SI_INPUT_KEY: inputKey,
        S3SI_FIXTURE_FFMPEG: ffmpegCommand(),
        S3SI_FIXTURE_CLIP: file,
        S3SI_FIXTURE_START: start,
      },
      stdin: "null",
      stdout: "piped",
      stderr: "inherit",
    }).spawn();

    // Use only the ephemeral address reported by this process. No shared or
    // default application port is probed, reserved, reused or stopped here.
    const ready = Promise.withResolvers<string>();
    let log = "";
    const drain = server.stdout.pipeThrough(new TextDecoderStream()).pipeTo(
      new WritableStream<string>({
        write(chunk) {
          log += chunk;
          const match = log.match(
            /OBS overlay:\s+(http:\/\/127\.0\.0\.1:\d+\/)/,
          );
          if (match) ready.resolve(match[1]);
        },
        close() {
          ready.reject(new Error("Live server exited before listening"));
        },
      }),
    );
    drain.catch(ready.reject);
    const timeout = setTimeout(
      () => ready.reject(new Error("Live server did not start")),
      30_000,
    );
    const base = await ready.promise.finally(() => clearTimeout(timeout));
    const unauthorized = await fetch(base + "input-frame", {
      signal: AbortSignal.timeout(2000),
    });
    await unauthorized.body?.cancel();
    check(unauthorized.status === 404, "unauthenticated camera preview");
    await page.navigate(base);
    await waitForHealth(base, "browser connection", (s) => s.frames === 0);
    const testMarker = async (key: string) => {
      const r = await fetch(base + "obs-test", {
        method: "POST",
        headers: { "x-s3si-input": key },
        signal: AbortSignal.timeout(2000),
      });
      await r.body?.cancel();
      return r.status;
    };
    check(await testMarker("invalid") === 404, "unauthorized OBS test");
    check(await testMarker(inputKey) === 204, "OBS test not delivered");
    const marker = 'document.getElementById("obs-test")';
    await page.waitFor(
      marker +
        ".checkVisibility({opacityProperty:true}) && document.querySelector('#hud.idle') !== null",
      2000,
      "test marker while the score is transparent",
    );
    if (!hooks) {
      await page.screenshot(join(out, "obs-test.png"));
      await page.waitFor(marker + ".hidden", 6500, "test marker expiry");
    }
    await hooks?.beforeCapture();
    await Deno.writeTextFile(start, "ready");
    const idle = await waitForHealth(
      base,
      "result screen",
      (s) => s.frames <= resultFrames && s.entry_suppressed === true,
    );
    check(
      !idle.active && idle.battle_id === 0 &&
        idle.entry_state === "waiting_hud" &&
        (idle.context === "result_screen" || idle.context === "menu"),
      "premature session",
    );
    check(
      await page.eval(`document.querySelector("#hud.idle") !== null &&
      getComputedStyle(document.querySelector("#hud")).opacity === "0"`),
      "waiting HUD must stay transparent",
    );

    const live = await waitForHealth(
      base,
      "battle",
      (s) => s.frames > resultFrames && s.active && s.timer_valid === true,
    );
    check(
      live.battle_id === 1 && live.entry_state === "in_match" &&
        !live.entry_suppressed && live.timer_source === "inset",
      "session did not use the recovered clock",
    );
    check(await testMarker(inputKey) === 409, "OBS test allowed during play");
    await page.waitFor(marker + ".hidden", 1500, "test marker hidden in play");
    // Request one fresh frame with the desktop-only credential. Check the
    // recovered clock outline in memory and keep no copy of the input.
    const preview = await fetch(base + "input-frame", {
      headers: { "x-s3si-input": inputKey },
      signal: AbortSignal.timeout(2500),
    });
    const pixels = new Uint8Array(await preview.arrayBuffer());
    const box = live.timer_box;
    check(
      preview.ok && preview.headers.get("cache-control") === "no-store" &&
        pixels.length === CTX_W * CTX_H * 3 && box,
      "missing transient desktop preview",
    );
    const corner = (Math.floor(box.y1 * CTX_H / 1080) * CTX_W +
      Math.floor(box.x1 * CTX_W / 1920)) * 3;
    check(
      pixels[corner] === 0 && pixels[corner + 1] === 223 &&
        pixels[corner + 2] === 255,
      "input preview missing the actual timer outline",
    );
    await page.waitFor(
      `(() => {
      const hud = document.querySelector("#hud:not(.idle)");
      const score = document.querySelector("#score");
      if (!hud || !score || getComputedStyle(hud).opacity !== "1") return false;
      const box = score.getBoundingClientRect();
      return [score, document.querySelector("#kills"), document.querySelector("#deaths")]
        .every(el => el?.checkVisibility({opacityProperty: true, visibilityProperty: true})) &&
        box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
    })()`,
      3000,
      "painted K/D panel",
    );
    check(
      (log.match(/\[live\] session_start /g) ?? []).length === 1,
      "expected one session",
    );
    check(
      !page.consoleErrors.length && !page.pageErrors.length,
      "overlay page error",
    );
    await hooks?.inBattle(base, inputKey);
    await page.screenshot(join(out, "live.png"));
    const result = {
      input: "scaled recording through simulated camera",
      browser: "Chromium with OBS host marker",
      role: "obs",
      inputPreview: "protected and aligned",
      obsTest: hooks
        ? "cleared on match entry"
        : "expires and cannot interrupt play",
      idle: summary(idle),
      live: summary(live),
      visible: true,
    };
    await Deno.writeTextFile(
      join(out, "result.json"),
      JSON.stringify(result, null, 2) + "\n",
    );
    console.log(JSON.stringify(result));
  } finally {
    if (server) {
      try {
        server.kill("SIGKILL");
      } catch {
        // Process may already have exited.
      }
      await server.status;
    }
    await page.close();
  }
}

// Windows locks the temporary .exe until the adapter sees the closed
// camera pipe or reaches its own bounded deadline on early failure.
async function removeFixture(tmp: string) {
  const deadline = performance.now() + 20_000;
  while (true) {
    try {
      await Deno.remove(tmp, { recursive: true });
      return;
    } catch (error) {
      if (Deno.build.os !== "windows" || performance.now() >= deadline) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

export async function runLiveJourney(
  media: string,
  out: string,
  hooks?: LiveHooks,
) {
  const tmp = await Deno.makeTempDir({ prefix: "s3si-journey-" });
  try {
    await journey(tmp, media, out, hooks);
  } finally {
    await removeFixture(tmp);
  }
}

if (import.meta.main) {
  const media = Deno.args[0] ?? Deno.env.get("S3SI_GOLDEN_MEDIA_ROOT");
  check(media, "Pass the local golden media directory");
  await runLiveJourney(media, join(root, "artifacts", "live-journey"));
}
