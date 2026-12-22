/**
 * Local probe of the actual /player, timeline, analyzer and two independent
 * viewers. One pauses while analysis indexes personal events for both.
 * deno run -A --config video-analyzer/deno.json verify/replay-journey.ts [--mkv] <media-dir>
 */
import { join, resolve } from "node:path";
import { ffmpegCommand } from "../video-analyzer/live_next/camera.ts";
import { defaultOverlayLayout } from "../video-analyzer/live_next/overlay-layout.ts";
import { CdpPage } from "./cdp.ts";
import { checkModels, sourceName } from "./live-entry.ts";

const root = resolve(import.meta.dirname!, "..");
type Container = "mp4" | "mkv";

function check(value: unknown, detail: string): asserts value {
  if (!value) throw new Error(detail);
}

async function sample(media: string, file: string) {
  const src = join(media, sourceName);
  // The source includes a personal kill at ~236.7s and death at ~239.7s.
  // Keep the result screen to prove both markers survive the match boundary.
  const filter = [
    "[0:v]fps=10,trim=end_frame=150,setpts=PTS-STARTPTS[battle]",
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
      "230",
      "-t",
      "15.5",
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

function playerURL(server: Deno.ChildProcess, exited: Promise<never>) {
  const ready = Promise.withResolvers<string>();
  let log = "";
  const drain = server.stdout.pipeThrough(new TextDecoderStream()).pipeTo(
    new WritableStream({
      write(chunk) {
        log += chunk;
        const m = log.match(/replay:\s+(http:\/\/127\.0\.0\.1:\d+\/player)/);
        if (m) ready.resolve(m[1]);
      },
    }),
  );
  drain.catch(ready.reject);
  const timer = setTimeout(
    () => ready.reject(new Error("Replay startup timed out")),
    30_000,
  );
  return Promise.race([ready.promise, exited]).finally(() =>
    clearTimeout(timer)
  );
}

async function verifyRemux(tmp: string, player: string, viewers: CdpPage[]) {
  // Confirm that the players created one shared faststart file before this
  // test makes any /media request of its own.
  const cache = [];
  for await (const entry of Deno.readDir(tmp)) {
    if (entry.isDirectory && entry.name.startsWith("s3si-remux-")) {
      cache.push(join(tmp, entry.name, "replay.mp4"));
    }
  }
  check(
    cache.length === 1,
    "Expected one shared MKV remux, got " + cache.length,
  );
  const { size } = await Deno.stat(cache[0]);
  const media = new URL("/media", player);
  for (const page of viewers) {
    check(
      await page.eval(`${video}.currentSrc`) === media.href,
      "Player fell back to an offset or transcoded stream",
    );
  }
  const range = await fetch(media, {
    method: "HEAD",
    headers: { range: "bytes=0-15" },
  });
  check(
    size > 16 && range.status === 206 &&
      range.headers.get("content-type") === "video/mp4" &&
      range.headers.get("content-range") === "bytes 0-15/" + size,
    "MKV playback did not serve byte ranges from the cached MP4",
  );
  return size;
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
const ready = `document.querySelector("#timeline") &&
  !document.querySelector("iframe, #replay-overlay, #hud, #align") &&
  document.querySelector("#analysis-status")?.dataset.status !== "connecting"`;
const finished =
  'document.querySelector("#analysis-status")?.dataset.status === "complete"';
const markers =
  '[...document.querySelectorAll("#timeline [data-event-id]")].map(b=>[b.dataset.kind,Number(b.dataset.time)])';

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
  onPause?: OnPause,
) {
  const base = new URL(player).origin;
  await Promise.all([a.navigate(player), b.navigate(player)]);
  await Promise.all(
    [a, b].map((p) =>
      p.waitFor(
        `${video}.currentTime > 0.3 && ${ready}`,
        9000,
        "recording and timeline",
      )
    ),
  );
  await a.click("#play");
  await a.waitFor(`${video}.paused`, 1000, "first viewer paused");
  const pausedAt = await a.eval<number>(`${video}.currentTime`);
  await a.eval(`window.unexpectedSeeks = 0;
    ${video}.addEventListener("seeking", () => window.unexpectedSeeks++);`);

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

  // A completed analysis stays addressable even after the last session has
  // closed. Neither the independent viewer nor analysis can move a paused clip.
  await Promise.all(
    [a, b].map((page) => page.waitFor(finished, 65_000, "timeline finished")),
  );
  const events = await a.eval<[string, number][]>(markers);
  check(
    JSON.stringify(events) === JSON.stringify(await b.eval(markers)),
    "Viewers disagree on events",
  );
  check(
    await a.eval(
      `${video}.paused && ${video}.currentTime === ${pausedAt} && ${ready}`,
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
    await a.eval(
      `${video}.currentTime < ${pausedAt + 2} && window.unexpectedSeeks === 0`,
    ),
    "Analysis skipped past paused footage",
  );
  await a.click("#play");
  const after = await (await fetch(base + "/healthz")).json();
  check(
    after.replay_analysis?.status === "complete" && !after.state.active,
    "Replay did not finish at results",
  );
  // Check the actual frame submitted to the compositor. A successful seek
  // on the element alone can still display the wrong frame after a remux.
  const decodedFrames = [];
  await a.eval(`(() => {
    const video = ${video};
    function presented(_, metadata) {
      window.decodedTime = metadata.mediaTime;
      video.requestVideoFrameCallback(presented);
    }
    video.requestVideoFrameCallback(presented);
  })()`);
  for (const [kind, expected] of [["kill", 6.7], ["death", 9.7]] as const) {
    const t = events.find(([k]) => k === kind)?.[1];
    check(
      t !== undefined && Math.abs(t - expected) < 1,
      "Missing/mistimed personal " + kind + ": " + JSON.stringify(events),
    );
    await a.eval("window.decodedTime = null");
    await a.click('#timeline button[data-kind="' + kind + '"]');
    await a.waitFor(
      `${video}.paused && !${video}.seeking && Math.abs(${video}.currentTime - ${t}) < 0.1 &&
       Number.isFinite(window.decodedTime) && Math.abs(window.decodedTime - ${t}) <= 0.100001`,
      3000,
      "decoded 10 fps frame for " + kind + " at " + t + "s",
    );
    decodedFrames.push({
      kind,
      target: t,
      decoded: await a.eval<number>("window.decodedTime"),
    });
  }
  const held = await a.eval<number>(`${video}.currentTime`);
  await b.navigate(player);
  await b.waitFor(finished, 5000, "late viewer receives completed timeline");
  check(
    JSON.stringify(events) === JSON.stringify(await b.eval(markers)),
    "Late viewer lost events",
  );
  check(
    await a.eval(`${video}.paused && ${video}.currentTime === ${held}`),
    "Second viewer moved first viewer",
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
    eventsSeekable: true,
    events,
    decodedFrames,
    lateViewerRestored: true,
    layoutReadOnly: true,
    cleanVideo: true,
  };
}

async function journey(
  tmp: string,
  media: string,
  dir: string,
  container: Container,
  onPause?: OnPause,
) {
  await checkModels();
  const file = join(tmp, "fixture." + container);
  const layout = join(tmp, "overlay-layout.json");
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
        // The overlap probe deliberately paces frames so both servers can
        // be observed in the same match. Desktop analysis runs unpaced.
        ...(onPause ? [] : ["--no-realtime"]),
        "--auto-layout",
        "--fps",
        "10",
      ],
      // Live output settings inherited from the shell must not affect replay.
      env: {
        TMPDIR: tmp,
        TMP: tmp,
        TEMP: tmp,
        S3SI_LAN_COMPANION: "1",
        S3SI_OVERLAY_LAYOUT: layout,
      },
      stdin: "null",
      stdout: "piped",
      stderr: "inherit",
    }).spawn();
    // A native analyzer crash otherwise looks like a browser timeout.
    const exited = server.status.then(({ code, signal }) => {
      throw new Error(
        `Replay backend exited early (code=${code}, signal=${
          signal ?? "none"
        })`,
      );
    });
    const player = await playerURL(server, exited);
    const result = await Promise.race([
      exited,
      verifyPlayer(pages[0], pages[1], player, layout, onPause).then(
        async (proof) => ({
          ...proof,
          container,
          remuxBytes: container === "mkv"
            ? await verifyRemux(tmp, player, pages)
            : undefined,
        }),
      ),
    ]);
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
  container: Container = "mp4",
) {
  const temp = await Deno.makeTempDir({ prefix: "s3si-replay-journey-" });
  try {
    await journey(temp, media, out, container, onPause);
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
}

if (import.meta.main) {
  const container = Deno.args.includes("--mkv") ? "mkv" : "mp4";
  const media = Deno.args.find((arg) => arg !== "--mkv") ??
    Deno.env.get("S3SI_GOLDEN_MEDIA_ROOT");
  check(media, "Pass the local golden media directory");
  const out = container === "mkv" ? "replay-journey-mkv" : "replay-journey";
  await runReplayJourney(
    media,
    join(root, "artifacts", out),
    undefined,
    container,
  );
  // Chromium's updater can inherit the CDP stderr pipe after both browsers
  // have exited. All our child processes and temporary files are gone.
  Deno.exit(0);
}
