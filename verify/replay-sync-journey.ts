/**
 * Exercise the actual Chromium player with an independently advancing analysis.
 * No models, camera, user data or active analyzer process are required.
 * deno run -A verify/replay-sync-journey.ts [screenshot-directory]
 */
import { join } from "node:path";
import { fileRangeResponse } from "../video-analyzer/live_next/media.ts";
import { CdpPage } from "./cdp.ts";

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

// Intentionally place several IDs at the same instant. A dense cluster must
// stay separately selectable in the list even if its markers share a pixel.
const events = [
  { id: 1, kind: "kill", t: 2 },
  { id: 2, kind: "death", t: 11.4 },
  { id: 3, kind: "assist", t: 11.4 },
  { id: 4, kind: "kill", t: 11.4 },
  { id: 5, kind: "death", t: 11.5 },
  { id: 6, kind: "assist", t: 11.6 },
  { id: 7, kind: "death", t: 20 },
  { id: 8, kind: "kill", t: 25.4 },
  { id: 9, kind: "assist", t: 27.5 },
].map((event) => ({ ...event, battle: 1 }));

class TimelineFeed {
  socket?: WebSocket;
  connections = 0;
  through = 0;
  readonly remux = Promise.withResolvers<void>();
  readonly mediaRequests: URL[] = [];

  connect(req: Request) {
    if (new URL(req.url).searchParams.get("role") !== "player") {
      return new Response("player only", { status: 403 });
    }
    const { response, socket } = Deno.upgradeWebSocket(req);
    socket.onopen = () => {
      this.socket = socket;
      this.connections++;
      this.advance(this.through, true);
    };
    return response;
  }

  advance(
    through: number,
    replace = false,
    updates?: ((typeof events)[number] & { label?: string })[],
  ) {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      throw new Error("Player socket missing");
    }
    this.socket.send(JSON.stringify({
      type: "timeline",
      replace,
      through,
      start: 0,
      status: through === 28 ? "complete" : "analyzing",
      events: updates ??
        events.filter((e) => e.t <= through && (replace || e.t > this.through)),
    }));
    this.through = through;
  }
}

function check(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new Error(detail);
}

// Use real hit testing. Calling element.click() would also activate buttons
// hidden behind another marker, outside a scroll area or under the video.
async function click(page: CdpPage, selector: string) {
  const point = await page.eval<{ x: number; y: number }>(`(async () => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({block: "nearest", inline: "nearest", behavior: "instant"});
    // ResizeObserver can reposition a marker during the first frame after
    // a viewport change. Target the button at its painted location.
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  })()`);
  check(point, "Not reachable by mouse: " + selector);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await page.send("Input.dispatchMouseEvent", {
      ...point,
      type,
      button: "left",
      clickCount: 1,
    });
  }
}

async function timeline(page: CdpPage, through: number) {
  const expected = events.filter((e) => e.t <= through).map((
    { id, kind, t },
  ) => [id, kind, t]);
  const status = through === 28 ? "complete" : "analyzing";
  await page.waitFor(
    `document.querySelector("#analysis-status")?.dataset.status === "${status}"
    && Math.abs(document.querySelector("#analysis-progress")?.position - ${
      through / 28
    }) < 0.02
    && document.querySelectorAll("#timeline button[data-event-id]").length === ${expected.length}`,
    6000,
    "timeline at " + through,
  );
  const actual = await page.eval(
    `[...document.querySelectorAll("#timeline button[data-event-id]")]
    .map(({dataset: d}) => [Number(d.eventId), d.kind, Number(d.time)]).sort((a,b) => a[0] - b[0])`,
  );
  check(
    JSON.stringify(actual) === JSON.stringify(expected),
    "Wrong or duplicate timeline markers",
  );
  const totals = await page.eval<number[]>(
    '["kills", "deaths", "assists"].map(id => Number(document.getElementById(id).textContent))',
  );
  const counts = ["kill", "death", "assist"].map((kind) =>
    expected.filter(([, eventKind]) => eventKind === kind).length
  );
  check(totals.join() === counts.join(), "Stale timeline counts " + totals);
}

async function jump(
  page: CdpPage,
  id: number,
  source: "timeline" | "event-list" | "next-event" | "previous" = "timeline",
) {
  const target = events.find((e) => e.id === id)!.t;
  const button = 'button[data-event-id="' + id + '"]';
  await click(
    page,
    source === "timeline" || source === "event-list"
      ? "#" + source + " " + button
      : "#" + source,
  );
  // The seek is not done until Chromium has actually presented the target frame.
  await page.waitFor(
    `probe.video.paused && !probe.video.seeking
    && Math.abs(probe.video.currentTime - ${target}) < 0.02
    && Math.abs(probe.frame - ${target}) <= 1 / 15 + 0.005
    && document.querySelector('#timeline ${button}[aria-current="true"]')
    && (() => {
      const rect = id => document.getElementById(id).getBoundingClientRect();
      const rail = rect("rail"), t = rail.width * ${target} / 28;
      return rail.width > 0 && Math.abs(rect("cursor").left - rail.left - t) < 1 &&
        Math.abs(rect("played").width - t) < 1;
    })()`,
    3000,
    "paused on decoded event " + id,
  );
}

// A kill can acquire a name after the last frame, then a translation. Patch
// that same ID while the user is paused on it with the event list open.
async function lateKillLabels(page: CdpPage, feed: TimelineFeed) {
  await click(page, "#event-list-toggle");
  await jump(page, 1, "event-list");
  const playback =
    `JSON.stringify([probe.seeks, probe.pauses, probe.rateChanges,
    probe.frame, probe.video.currentTime, probe.video.paused, probe.video.seeking,
    probe.video.muted, probe.video.playbackRate])`;
  const before = await page.eval(playback);
  const labels = [
    "くらげ",
    'くらげ · <svg onload="probe.injected=1"></svg>' + "很长的译名".repeat(5),
  ];
  for (const [i, label] of labels.entries()) {
    if (i === 1) await page.setViewport(512, 288);
    feed.advance(28, false, [{ ...events[0], label }]);
    await page.waitFor(
      `(() => {
        const selected = 'button[data-event-id="1"][aria-current="true"]';
        const pin = document.querySelector("#pins " + selected);
        const row = document.querySelector("#event-list " + selected);
        const selection = document.getElementById("selection");
        const label = ${JSON.stringify(label)};
        return row?.checkVisibility() && row.textContent.includes(label)
          && pin?.title.includes(label) && pin.getAttribute("aria-label") === pin.title
          && selection.textContent.includes(label) && selection.title.includes(label);
      })()`,
      2000,
      "late kill label in the selected row, timeline and transport",
    );
    await timeline(page, 28);
    // Timeline markers are reflowed by ResizeObserver on the next frame.
    const layout = await page.eval<Record<string, number>>(`(async () => {
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      const list = document.getElementById("event-list");
      const row = list.querySelector('[aria-current="true"]');
      const time = row.querySelector("time").getBoundingClientRect();
      const hint = document.getElementById("selection");
      return {
        injected: probe.injected || document.querySelectorAll("[onload]").length,
        rows: list.querySelectorAll("button[data-event-id]").length,
        hintWidth: hint.clientWidth, hintFont: parseFloat(getComputedStyle(hint).fontSize),
        listWidth: list.clientWidth, listScroll: list.scrollWidth,
        pageWidth: innerWidth, pageScroll: document.documentElement.scrollWidth,
        timeWidth: time.width, timeRight: time.right,
      };
    })()`);
    check(
      await page.eval(playback) === before,
      "A late label sought or changed the paused video",
    );
    check(layout.injected === 0, "A kill label created executable markup");
    check(layout.rows === events.length, "A kill label duplicated a list row");
    check(
      layout.listScroll <= layout.listWidth + 1 &&
        layout.pageScroll <= layout.pageWidth + 1 &&
        layout.hintWidth > 0 && layout.hintFont > 0 &&
        layout.timeWidth > 0 && layout.timeRight <= layout.pageWidth,
      "Kill label overflow or timestamp clipped: " + JSON.stringify(layout),
    );
  }
}

async function drive(
  page: CdpPage,
  url: string,
  feed: TimelineFeed,
  out: string,
) {
  // Page.navigate does not wait for the video response like page.navigate()
  // does. Let analysis populate the rail while the MKV remux is still pending.
  feed.through = 14;
  await page.send("Page.navigate", { url });
  await timeline(page, 14);
  await page.eval(`(() => {
    const video = document.querySelector("#replay-video");
    const p = window.probe = {video, frame: -1, seeks: 0, pauses: 0, rateChanges: 0};
    video.addEventListener("seeking", () => p.seeks++);
    video.addEventListener("pause", () => p.pauses++);
    video.addEventListener("ratechange", () => p.rateChanges++);
    function frame(now, meta) {
      p.frame = meta.mediaTime;
      video.requestVideoFrameCallback(frame);
    }
    video.requestVideoFrameCallback(frame);
  })()`);
  const early = '#timeline button[data-event-id="2"]';
  await click(page, early);
  check(
    feed.mediaRequests.length && await page.eval(
      `probe.video.readyState === 0 && document.querySelector('${early}[aria-current="true"]') !== null`,
    ),
    "Event was not selected before loadedmetadata",
  );
  // Hold the first seek at its requested frame even on autoplay browsers.
  await page.eval(
    'probe.video.addEventListener("seeked", () => probe.video.pause(), {once:true})',
  );
  feed.remux.resolve();
  await page.waitFor("probe.video.readyState >= 2", 6000, "seekable remux");
  check(
    !feed.mediaRequests.some((u) => u.searchParams.has("start")),
    "Player requested an offset stream before discovering byte ranges",
  );
  await page.waitFor(
    `probe.video.paused && !probe.video.seeking
    && Math.abs(probe.video.currentTime - 11.4) < 0.10
    && Math.abs(probe.frame - 11.4) <= 1 / 15 + 0.005`,
    3000,
    "pre-metadata selection decoded at 11.4 seconds",
  );

  // Reset only the fixture and explicit test seek, keeping the same player
  // and socket to check ordinary playback, stalls and reconnections below.
  feed.advance(0, true);
  await timeline(page, 0);
  await page.eval("probe.video.currentTime = 0");
  await page.waitFor(
    "!probe.video.seeking && probe.frame === 0",
    3000,
    "first frame",
  );
  await page.eval(
    "Object.assign(probe, {seeks: 0, pauses: 0, rateChanges: 0}); void 0",
  );
  if (await page.eval("probe.video.paused")) await click(page, "#play");
  await page.waitFor("probe.video.currentTime >= 3", 6000, "recording started");
  feed.advance(2);
  await timeline(page, 2);
  // Fall more than four seconds behind the video, then race ahead without
  // dragging the playhead, changing speed or interrupting the picture.
  await page.waitFor(
    "probe.video.currentTime > 6.5",
    5500,
    "playback during analyzer stall",
  );
  feed.advance(14);
  await timeline(page, 14);
  await page.waitFor(
    "probe.video.currentTime > 7.2",
    2500,
    "playback during fast analysis",
  );
  check(
    await page.eval(`!probe.seeks && !probe.pauses && !probe.rateChanges
    && probe.video.playbackRate === 1 && probe.video.currentTime < 9
    && !document.querySelector("iframe, #align, #hud, #replay-overlay")
    && document.querySelector("#timeline").getBoundingClientRect().top >=
        probe.video.getBoundingClientRect().bottom - 1`),
    "Analysis took over playback or obscured video",
  );

  await click(page, "#play");
  await page.waitFor("probe.video.paused", 1000, "manual pause");
  const paused = await page.eval<number>("probe.video.currentTime");
  const muted = await page.eval<boolean>("probe.video.muted");
  await click(page, "#mute");
  await page.eval(`(() => {
    const select = document.querySelector("#rate");
    select.value = "1.25";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  const preferences =
    `probe.video.muted !== ${muted} && probe.video.playbackRate === 1.25`;
  await page.waitFor(preferences, 1000, "volume and rate controls");
  feed.advance(20);
  await timeline(page, 20);
  await page.screenshot(join(out, "timeline-analyzing.png"));

  // A missed update during a disconnect is supplied in a full replacement.
  feed.through = 26;
  feed.socket!.close(4001, "fixture disconnect");
  await timeline(page, 26);
  check(feed.connections === 2, "Unexpected player socket count");
  feed.advance(27); // no new events
  await timeline(page, 27);
  check(
    await page.eval(`probe.video.paused && probe.video.currentTime === ${paused}
      && probe.seeks === 0 && ${preferences}`),
    "Reconnect moved the paused recording or reset preferences",
  );

  await jump(page, 1);
  await jump(page, 7);
  await page.setViewport(512, 288);
  await jump(page, 1);
  check(
    await page.eval(`[...document.querySelectorAll('#pins button')].every(b => {
    const r = b.getBoundingClientRect();
    return r.width > 0 && r.left >= 0 && r.right <= innerWidth &&
      b.contains(document.elementFromPoint(r.left+r.width/2, r.top+r.height/2));
  })`),
    "Adjacent timeline icons must remain individually clickable",
  );
  await jump(page, 2);
  await jump(page, 5);
  await click(page, "#event-list-toggle");
  await page.waitFor(
    'document.querySelector("#event-list button[data-event-id]")?.checkVisibility()',
    1500,
    "event list opened",
  );
  check(
    await page.eval(
      `document.querySelectorAll("#event-list button[data-event-id]").length === 8 &&
    document.documentElement.scrollWidth <= innerWidth + 1`,
    ),
    "Crowded events lost or clipped",
  );
  await page.screenshot(join(out, "timeline-list-narrow.png"));
  await jump(page, 3, "event-list");
  if (
    await page.eval(
      'document.querySelector("#event-list button")?.checkVisibility()',
    )
  ) {
    await click(page, "#event-list-toggle");
  }
  // Two adjacent items have the same timestamp. Select by ID in either direction.
  await jump(page, 4, "next-event");
  await jump(page, 3, "previous");
  await jump(page, 8);
  await click(page, "#play");
  await page.waitFor(
    "probe.video.currentTime > 25.8 && !probe.video.paused",
    1500,
    "resume",
  );
  await page.waitFor("probe.video.ended", 5000, "video ended independently");
  // The final assist arrives after EOF. It must neither restart playback nor
  // require reopening the recording before the viewer can select it.
  feed.advance(28);
  await timeline(page, 28);
  check(await page.eval("probe.video.ended"), "Analysis restarted playback");
  await jump(page, 9);
  await jump(page, 7);
  await page.screenshot(join(out, "timeline-narrow.png"));
  await page.setViewport(960, 660);
  await jump(page, 1);
  await timeline(page, 28);
  check(await page.eval(preferences), "Events reset speed or mute");
  await page.screenshot(join(out, "timeline-complete.png"));
  await click(page, "#event-list-toggle");
  await jump(page, 3, "event-list");
  await page.screenshot(join(out, "timeline-list.png"));
  // A restarted analyzer must replace the old index, not merge into it.
  feed.through = 0;
  feed.socket!.close(4001, "fixture restart");
  await timeline(page, 0);
  check(
    await page.eval(
      `probe.video.paused && Math.abs(probe.video.currentTime - 11.4) < 0.02
       && document.querySelector("#event-list").hidden
       && !document.querySelector('[data-event-id][aria-current="true"]')`,
    ),
    "Fresh snapshot changed playback",
  );
  feed.advance(28);
  await timeline(page, 28);
  await lateKillLabels(page, feed);
  check(
    !page.pageErrors.length && !page.consoleErrors.length,
    "Player console errors: " +
      JSON.stringify([page.pageErrors, page.consoleErrors]),
  );
  if (import.meta.main) {
    console.log({
      paused,
      connections: feed.connections,
      events: events.length,
      out,
    });
  }
}

export async function runReplaySyncJourney(
  source = join(import.meta.dirname!, "../video-analyzer/live_next"),
  out = join(import.meta.dirname!, "../artifacts/replay-sync-journey"),
  executablePath?: string,
) {
  const tmp = await Deno.makeTempDir({ prefix: "s3si-sync-" });
  try {
    const file = join(tmp, "fixture.mp4");
    await recording(file);
    const player = await Deno.readTextFile(join(source, "replay.html"));
    await Deno.mkdir(out, { recursive: true });
    const feed = new TimelineFeed();
    const html = { headers: { "content-type": "text/html; charset=utf-8" } };
    const server = Deno.serve({
      hostname: "127.0.0.1",
      port: 0,
      onListen: () => {},
    }, async (req) => {
      switch (new URL(req.url).pathname) {
        case "/player":
          return new Response(player, html);
        case "/healthz":
          return Response.json({
            mode: "file",
            start: 0,
            realtime: false,
            loop_playback: false,
            media: { duration: 28, mode: "copy" },
          });
        case "/media":
          feed.mediaRequests.push(new URL(req.url));
          await feed.remux.promise;
          return fileRangeResponse(
            file,
            "video/mp4",
            req.method,
            req.headers.get("range"),
          );
        case "/ws":
          return feed.connect(req);
        case "/favicon.ico":
          return new Response(null, { status: 204 });
        default:
          return new Response(null, { status: 404 });
      }
    });
    try {
      const page = await CdpPage.launch({
        width: 960,
        height: 660,
        executablePath,
      });
      try {
        await drive(
          page,
          `http://127.0.0.1:${server.addr.port}/player`,
          feed,
          out,
        );
      } finally {
        // Let Chromium shut down its media subprocesses and close their
        // inherited stderr handles before CDP's force-close fallback.
        await page.send("Browser.close").catch(() => undefined);
        await page.close();
      }
    } finally {
      feed.remux.resolve();
      await server.shutdown();
    }
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
}

if (import.meta.main) await runReplaySyncJourney(undefined, Deno.args[0]);
