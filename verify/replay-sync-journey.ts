/**
 * Play a generated recording in Chromium with a slower-than-realtime analyzer.
 * No models, camera, user data or active analyzer process are required.
 * deno run -A verify/replay-sync-journey.ts
 */
import { join } from "node:path";
import { fileRangeResponse } from "../video-analyzer/live_next/media.ts";
import { CdpPage } from "./cdp.ts";

const resultAt = 22;

async function recording(file: string) {
  // Keep this fixture independent of camera.ts and its native ONNX imports.
  const ffmpeg = Deno.env.get("S3SI_FFMPEG")?.trim() || "ffmpeg";
  const cmd = new Deno.Command(ffmpeg, {
    args: [
      "-nostdin",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=15:duration=28",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-movflags",
      "+faststart",
      file,
    ],
    stderr: "inherit",
  });
  if (!(await cmd.output()).success) throw new Error("FFmpeg fixture failed");
}

// The server publishes one state per analyzed second. Reproduce a 0.78x
// machine, a short extra delay, then a recovery to 1x near the results.
function analyzer(socket: WebSocket) {
  let t = 0;
  let timer: ReturnType<typeof setTimeout>;
  const tick = () => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({
      type: "state",
      live: true,
      active: t < resultAt,
      t,
      battle_t: t,
      battle_id: 1,
      kills: Math.floor(t / 3),
      deaths: 0,
    }));
    timer = setTimeout(tick, t === 8 ? 2950 : t < 17 ? 1280 : 1000);
    t++;
  };
  socket.onopen = tick;
  socket.onclose = () => clearTimeout(timer);
}

async function drive(page: CdpPage, url: string) {
  await page.navigate(url);
  await page.waitFor(
    'document.querySelector("#replay-overlay")?.contentDocument?.querySelector("#hud")',
    5000,
    "player loaded overlay",
  );
  // Observe each paint opportunity, not just the times messages arrive.
  // Brief disappearances between successive states caused the reported flash.
  await page.eval(`(() => {
    const video = document.querySelector("#replay-video");
    const frame = document.querySelector("#replay-overlay");
    const p = window.probe = { video, samples: 0, flashes: 0, scores: [],
      seeks: 0, early: 0, late: 0, alignPrompts: 0 };
    video.addEventListener("seeking", () => p.seeks++);
    let visible = false;
    function sample() {
      const t = video.currentTime;
      const doc = frame.contentDocument;
      const options = { opacityProperty: true, visibilityProperty: true };
      const score = doc.querySelector("#hud:not(.idle) #score");
      const showing = !!(frame.checkVisibility(options) && score?.checkVisibility(options));
      p.kills = Number(doc.querySelector("#kills")?.textContent);
      if (showing && t < ${resultAt} - 0.15) {
        p.samples++;
        if (p.scores.at(-1) !== p.kills) p.scores.push(p.kills);
        if (p.kills * 3 > t + 0.11) p.early++;
        if ((p.kills + 1) * 3 + 2 < t) p.late++;
      }
      if (visible && !showing && t < ${resultAt} - 0.15) p.flashes++;
      if (t < 14 && !document.querySelector("#align").hidden) p.alignPrompts++;
      visible = showing;
      p.ended = t >= ${resultAt} && !!doc.querySelector("#hud.idle") &&
        !doc.querySelector("#score")?.checkVisibility(options);
      requestAnimationFrame(sample);
    }
    sample();
  })()`);
  await page.waitFor(
    "probe.video.currentTime > 14.3 && !probe.video.paused",
    30000,
    "slow playback progress",
  );
  await page.click("#play");
  const paused = await page.eval<number>("probe.video.currentTime");
  const held = await page.eval<number>("probe.kills");
  // The desktop's minimum window leaves roughly 512 px for the player.
  await page.setViewport(512, 288);
  await new Promise((resolve) => setTimeout(resolve, 2600));
  await page.waitFor(
    '!document.querySelector("#align").hidden',
    3500,
    "manual alignment offered while paused",
  );
  if (
    !await page.eval(`(() => {
    window.dispatchEvent(new Event("pointermove"));
    const menu = document.querySelector("#reveal").getBoundingClientRect();
    return [...document.querySelectorAll("#bar button, #sync")].every(el => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.left >= 0 && rect.right <= menu.left &&
        el.scrollWidth <= el.clientWidth + 1;
    });
  })()`)
  ) throw new Error("Playback controls clipped or covered by the menu");
  await page.setViewport(960, 540);
  if (
    !await page.eval(
      `probe.video.paused && probe.video.currentTime === ${paused} && probe.kills === ${held}`,
    )
  ) {
    throw new Error("Paused video or score advanced");
  }
  await page.click("#play");
  await page.waitFor(
    `probe.video.currentTime > ${paused} + 0.3`,
    2500,
    "resume",
  );
  if (await page.eval(`probe.video.currentTime > ${paused} + 1.5`)) {
    throw new Error("Resume skipped the held segment");
  }
  await page.waitFor("probe.ended", 18000, "results hid HUD");
  const data = await page.eval<{
    scores: number[];
    samples: number;
    flashes: number;
    early: number;
    late: number;
    seeks: number;
    alignPrompts: number;
  }>("(({video, ...samples}) => samples)(probe)");
  console.log({
    ...data,
    paused,
    pageErrors: page.pageErrors,
    consoleErrors: page.consoleErrors,
  });
  if (
    data.flashes || data.early || data.late || data.seeks ||
    data.alignPrompts ||
    data.samples < 100 || data.scores.join() !== "0,1,2,3,4,5,6,7" ||
    page.pageErrors.length || page.consoleErrors.length
  ) {
    throw new Error("Replay did not stay synchronized");
  }
}

export async function runReplaySyncJourney(
  source = join(import.meta.dirname!, "../video-analyzer/live_next"),
) {
  const tmp = await Deno.makeTempDir({ prefix: "s3si-sync-" });
  try {
    const file = join(tmp, "fixture.mp4");
    await recording(file);
    const player = await Deno.readTextFile(join(source, "replay.html"));
    const overlay = await Deno.readTextFile(join(source, "overlay.html"));
    const html = { headers: { "content-type": "text/html; charset=utf-8" } };
    const server = Deno.serve({
      hostname: "127.0.0.1",
      port: 0,
      onListen: () => {},
    }, (req) => {
      switch (new URL(req.url).pathname) {
        case "/player":
          return new Response(player, html);
        case "/overlay.html":
          return new Response(overlay, html);
        case "/layout.json":
          return Response.json({});
        case "/healthz":
          return Response.json({ mode: "file", realtime: true });
        case "/media":
          return fileRangeResponse(
            file,
            "video/mp4",
            req.method,
            req.headers.get("range"),
          );
        case "/ws": {
          const { response, socket } = Deno.upgradeWebSocket(req);
          analyzer(socket);
          return response;
        }
        case "/favicon.ico":
          return new Response(null, { status: 204 });
        default:
          return new Response(null, { status: 404 });
      }
    });
    try {
      const page = await CdpPage.launch({ width: 960, height: 540 });
      try {
        await drive(page, `http://127.0.0.1:${server.addr.port}/player`);
      } finally {
        // Let Chromium shut down its media subprocesses and close their
        // inherited stderr handles before CDP's force-close fallback.
        await page.send("Browser.close").catch(() => undefined);
        await page.close();
      }
    } finally {
      await server.shutdown();
    }
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
}

if (import.meta.main) await runReplaySyncJourney();
