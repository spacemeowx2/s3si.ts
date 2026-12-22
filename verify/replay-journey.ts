/**
 * Local probe of the actual /player, overlay, analyzer and two independent
 * viewers. One pauses in battle while the other reaches the result screen.
 * deno run -A --config video-analyzer/deno.json verify/replay-journey.ts <media-dir>
 */
import { join, resolve } from "node:path";
import { ffmpegCommand } from "../video-analyzer/live_next/camera.ts";
import { defaultOverlayLayout } from "../video-analyzer/live_next/overlay-layout.ts";
import { CdpPage } from "./cdp.ts";
import { checkModels, sourceName } from "./live-entry.ts";

const root = resolve(import.meta.dirname!, "..");

function check(value: unknown, detail: string): asserts value {
  if (!value) throw new Error(detail);
}

async function sample(media: string, file: string) {
  const src = join(media, sourceName);
  // End on a result screen long enough for the two viewers to diverge.
  const filter = [
    "[0:v]fps=10,trim=end_frame=50,setpts=PTS-STARTPTS[battle]",
    "[1:v]fps=10,trim=end_frame=8,setpts=PTS-STARTPTS," +
    "tpad=stop_mode=clone:stop_duration=20[result]",
    "[battle][result]concat=n=2:v=1:a=0[out]",
  ].join(";");
  const command = new Deno.Command(ffmpegCommand(), {
    args: [
      "-nostdin",
      "-v",
      "error",
      "-ss",
      "80",
      "-t",
      "5.5",
      "-i",
      src,
      "-ss",
      "320",
      "-t",
      "1",
      "-i",
      src,
      "-filter_complex",
      filter,
      "-map",
      "[out]",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      file,
    ],
    stderr: "inherit",
  });
  check((await command.output()).success, "Could not prepare replay fixture");
}

function playerURL(server: Deno.ChildProcess) {
  const ready = Promise.withResolvers<string>();
  let log = "";
  const drain = server.stdout.pipeThrough(new TextDecoderStream()).pipeTo(
    new WritableStream({
      write(chunk) {
        log += chunk;
        const m = log.match(/replay:\s+(http:\/\/127\.0\.0\.1:\d+\/player)/);
        if (m) ready.resolve(m[1]);
      },
      close() {
        ready.reject(new Error("Replay exited before listening"));
      },
    }),
  );
  drain.catch(ready.reject);
  const timer = setTimeout(
    () => ready.reject(new Error("Replay startup timed out")),
    30_000,
  );
  return ready.promise.finally(() => clearTimeout(timer));
}

async function rejectLiveSocket(base: string, query: string) {
  const ws = new WebSocket(base.replace("http:", "ws:") + "/ws" + query);
  const error = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => error.resolve(false), 3000);
  ws.onerror = () => error.resolve(true);
  ws.onopen = () => error.resolve(false);
  try {
    check(await error.promise, "Live socket accepted by a replay server");
  } finally {
    clearTimeout(timer);
    ws.close();
  }
}

const video = 'document.querySelector("#replay-video")';
const frame = 'document.querySelector("#replay-overlay")';
const active = `(${frame}.style.visibility === "visible" &&
  ${frame}.contentDocument.querySelector("#hud:not(.idle) #score")
    ?.checkVisibility({ opacityProperty: true, visibilityProperty: true }))`;
const metrics = "window.__replayMetrics.snapshot()";

export type PausedReplay = {
  base: string;
  a: CdpPage;
  b: CdpPage;
  pausedAt: number;
};
type OnPause = (viewers: PausedReplay) => Promise<void>;

async function verifyPlayer(
  a: CdpPage,
  b: CdpPage,
  player: string,
  layout: string,
  replayLayout: string,
  onPause?: OnPause,
) {
  const base = new URL(player).origin;
  await Promise.all([a.navigate(player), b.navigate(player)]);
  await Promise.all(
    [a, b].map((p) =>
      p.waitFor(`${video}.currentTime > 0.3 && ${active}`, 6500, "battle HUD")
    ),
  );
  await a.click("#play");
  await a.waitFor(`${video}.paused`, 1000, "first viewer paused");
  const pausedAt = await a.eval<number>(`${video}.currentTime`);
  const initialJumps = await a.eval<number>(`${metrics}.hardSyncCount`);

  const health = await (await fetch(base + "/healthz")).json();
  check(
    health.mode === "file" && health.replay_url === player &&
      !health.lan_companion && new URL(player).port !== "8765",
    "Replay advertised the wrong mode or player URL",
  );
  check(
    health.replay_clients === 2 && health.obs_clients === 0 &&
      health.preview_clients === 0,
    "Incorrect client roles",
  );
  for (const query of ["", "?role=obs", "?role=preview"]) {
    await rejectLiveSocket(base, query);
  }
  for (const path of ["/", "/overlay.html", "/?preview=1", "/?edit=1"]) {
    const response = await fetch(base + path);
    check(response.status === 404, "Replay answered an old OBS or preview URL");
    await response.body?.cancel();
  }
  const liveLayout = await Deno.readTextFile(layout);
  for (const method of ["PUT", "POST"]) {
    const response = await fetch(base + "/layout.json", { method, body: "{}" });
    check(response.status === 405, "Replay accepted a layout write");
    await response.body?.cancel();
  }
  const snapshot = await (await fetch(base + "/layout.json")).json();
  check(
    JSON.stringify(snapshot) === JSON.stringify(defaultOverlayLayout()) &&
      await Deno.readTextFile(layout) === liveLayout,
    "Replay inherited or modified the hidden live layout",
  );
  await onPause?.({ base, a, b, pausedAt });

  // Emulate the desktop editor's atomic save. Both views must refresh the
  // replay layout, even while one is paused, without reloading either video.
  const edited = defaultOverlayLayout();
  edited.modules.score = { x: 41, y: -19, scale: 0.85, visible: true };
  edited.chartStyle = "classic";
  const changeLayout = async (doc: typeof edited) => {
    await Deno.writeTextFile(replayLayout + ".tmp", JSON.stringify(doc));
    await Deno.rename(replayLayout + ".tmp", replayLayout);
    const mod = doc.modules.score;
    const transform = `translate(${mod.x}px, ${mod.y}px) scale(${mod.scale})`;
    const hud = `${frame}.contentDocument`;
    await Promise.all([a, b].map((page) =>
      page.waitFor(
        `${hud}.querySelector("#score").style.transform === ${
          JSON.stringify(transform)
        }
          && ${hud}.querySelector("#chart-panel").dataset.chartStyle === "${doc.chartStyle}"`,
        5000,
        "replay layout updated on both players",
      )
    ));
    check(
      await Deno.readTextFile(layout) === liveLayout,
      "Live layout changed",
    );
  };
  await changeLayout(edited);
  await changeLayout(defaultOverlayLayout());

  const idle =
    `${video}.currentTime >= 7 && ${frame}.style.visibility === "visible" &&
    ${frame}.contentDocument.querySelector("#hud.idle") !== null`;
  await b.waitFor(idle, 26000, "second viewer reached results");
  check(
    await a.eval(
      `${video}.paused && ${video}.currentTime === ${pausedAt} && ${active}`,
    ),
    "Paused player advanced",
  );
  await a.click("#play");
  await a.waitFor(
    `${video}.currentTime > ${pausedAt + 0.3}`,
    2000,
    "play resumed",
  );
  check(
    await a.eval(`${video}.currentTime < ${pausedAt + 2} && ${active}`),
    "Skipped past paused HUD",
  );
  await a.waitFor(idle, 26000, "first viewer reached results");
  check(
    await a.eval(`${metrics}.hardSyncCount === ${initialJumps}`),
    "Unexpected jump after pause",
  );
  for (const page of [a, b]) {
    check(
      !page.pageErrors.length && !page.consoleErrors.length,
      "Player console or page error",
    );
  }
  return {
    viewers: health.replay_clients,
    obs: health.obs_clients,
    pausedAt,
    isolated: true,
    resumedWithoutJump: true,
    resultsHidden: true,
    layoutReadOnly: true,
    independentLayout: true,
    layoutUpdatedWhilePaused: true,
  };
}

async function journey(
  tmp: string,
  media: string,
  dir: string,
  onPause?: OnPause,
) {
  await checkModels();
  const file = join(tmp, "fixture.mp4");
  const layout = join(tmp, "overlay-layout.json");
  const replayLayout = join(tmp, "replay-layout.json");
  await sample(media, file);
  const hidden = defaultOverlayLayout();
  for (const mod of Object.values(hidden.modules)) mod.visible = false;
  hidden.postMatchLingerSec = 0;
  await Deno.writeTextFile(layout, JSON.stringify(hidden));
  const pages: CdpPage[] = [];
  let server: Deno.ChildProcess | undefined;
  try {
    for (let i = 0; i < 2; i++) {
      pages.push(await CdpPage.launch({ width: 960, height: 540 }));
    }
    server = new Deno.Command(Deno.execPath(), {
      cwd: join(root, "video-analyzer"),
      args: [
        "run",
        "-A",
        "live_next/server.ts",
        "--file",
        file,
        "--host",
        "127.0.0.1",
        "--no-llm",
        "--replay-layout-file",
        replayLayout,
        "--auto-layout",
        "--fps",
        "10",
      ],
      // Live output settings inherited from the shell must not affect replay.
      env: { S3SI_LAN_COMPANION: "1", S3SI_OVERLAY_LAYOUT: layout },
      stdin: "null",
      stdout: "piped",
      stderr: "inherit",
    }).spawn();
    const result = await verifyPlayer(
      pages[0],
      pages[1],
      await playerURL(server),
      layout,
      replayLayout,
      onPause,
    );
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      join(dir, "result.json"),
      JSON.stringify(result, null, 2) + "\n",
    );
    console.log(JSON.stringify(result));
  } finally {
    if (server) {
      try {
        server.kill("SIGKILL");
      } catch { /* already exited */ }
      await server.status;
    }
    await Promise.all(pages.map((p) => p.close()));
  }
}

export async function runReplayJourney(
  media: string,
  out: string,
  onPause?: OnPause,
) {
  const temp = await Deno.makeTempDir({ prefix: "s3si-replay-journey-" });
  try {
    await journey(temp, media, out, onPause);
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
}

if (import.meta.main) {
  const media = Deno.args[0] ?? Deno.env.get("S3SI_GOLDEN_MEDIA_ROOT");
  check(media, "Pass the local golden media directory");
  await runReplayJourney(media, join(root, "artifacts", "replay-journey"));
  // Chromium's updater can inherit the CDP stderr pipe after both browsers
  // have exited. All our child processes and temporary files are gone.
  Deno.exit(0);
}
