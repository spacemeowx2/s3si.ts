/**
 * Real live and replay servers, one simulated OBS browser source and two
 * independent replay viewers. Both analyzers read short clips from local
 * media. No physical camera, browser profile, shared port or external service.
 *
 * deno run -A --config video-analyzer/deno.json verify/parallel-journey.ts <media-dir>
 */
import { join, resolve } from "node:path";
import { runLiveJourney } from "./live-journey.ts";
import { type PausedReplay, runReplayJourney } from "./replay-journey.ts";

const out = resolve(import.meta.dirname!, "../artifacts/parallel-journey");
const video = 'document.querySelector("#replay-video")';

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function health(base: string, mode: "live" | "file") {
  const response = await fetch(new URL("/healthz", base), {
    signal: AbortSignal.timeout(2500),
  });
  const h = await response.json();
  const live = mode === "live";
  check(
    response.ok && h.mode === mode && !h.state.error && h.state.frames > 0 &&
      h.clients === (live ? 1 : 2) && h.obs_clients === (live ? 1 : 0) &&
      h.replay_clients === (live ? 0 : 2) && h.preview_clients === 0 &&
      h.companion_clients === 0 &&
      h.replay_url === (live ? null : base + "/player"),
    `Unexpected ${mode} server or client roles`,
  );
  return {
    mode,
    port: Number(new URL(base).port),
    obs: h.obs_clients as number,
    players: h.replay_clients as number,
    frames: h.state.frames as number,
    active: h.state.active === true,
  };
}

async function checkPlayers({ a, b, pausedAt }: PausedReplay) {
  const [held, playing] = await Promise.all([
    a.eval<boolean>(`${video}.paused && ${video}.currentTime === ${pausedAt} &&
      document.querySelector("#replay-overlay").contentDocument
        .querySelector("#hud:not(.idle) #score")
        ?.checkVisibility({ opacityProperty: true, visibilityProperty: true })`),
    b.eval<number>(`${video}.paused ? -1 : ${video}.currentTime`),
  ]);
  check(held && playing > 0, "Replay viewers lost independent playback");
  return playing;
}

async function parallelJourney(media: string) {
  const paused = Promise.withResolvers<PausedReplay | null>();
  const proof: Record<string, unknown> = {};
  let firstTime = 0;
  let activeTime = 0;
  let activeFrames = 0;
  const live = runLiveJourney(media, join(out, "live"), {
    async beforeCapture() {
      // The adapter holds frame zero until both real players have a HUD.
      check(await paused.promise, "Replay ended before camera start");
    },
    async inBattle(base, inputKey) {
      const viewers = await paused.promise;
      check(viewers, "Missing replay viewers");
      const [capture, replay, playing, denied] = await Promise.all([
        health(base, "live"),
        health(viewers.base, "file"),
        checkPlayers(viewers),
        // Even the live desktop credential cannot get a frame from a replay.
        fetch(viewers.base + "/input-frame", {
          headers: { "x-s3si-input": inputKey },
          signal: AbortSignal.timeout(2500),
        }),
      ]);
      await denied.body?.cancel();
      check(denied.status === 404, "Replay exposed a camera frame");
      const marker = await fetch(viewers.base + "/obs-test", {
        method: "POST",
        headers: { "x-s3si-input": inputKey },
        signal: AbortSignal.timeout(2500),
      });
      await marker.body?.cancel();
      check(marker.status === 404, "Replay accepted a live test marker");
      check(
        capture.port !== replay.port && capture.active && replay.active,
        "Expected simultaneous battles on different ports",
      );
      check(
        playing > firstTime,
        "Second viewer stalled during live recognition",
      );
      activeTime = playing;
      activeFrames = replay.frames;
      proof.overlap = {
        capture,
        replay,
        pausedAt: viewers.pausedAt,
        playing,
        inputFrameStatus: denied.status,
        obsTestStatus: marker.status,
      };
    },
  });
  const replay = runReplayJourney(
    media,
    join(out, "replay"),
    async (viewers) => {
      firstTime = await checkPlayers(viewers);
      paused.resolve(viewers);
      // runLiveJourney resolves only after its child and browser have exited.
      await live;
      const stoppedAt = await checkPlayers(viewers);
      await viewers.b.waitFor(
        `${video}.currentTime > ${stoppedAt + 1.2}`,
        5000,
        "replay continuing after live shutdown",
      );
      const [server, playing] = await Promise.all([
        health(viewers.base, "file"),
        checkPlayers(viewers),
      ]);
      check(
        playing > activeTime && server.frames > activeFrames,
        "Replay analysis stopped with live capture",
      );
      proof.afterLiveStop = { server, stoppedAt, playing };
    },
  ).finally(() => paused.resolve(null));

  // On startup failure release the other side and await both cleanup paths.
  const results = await Promise.allSettled([replay, live]);
  for (const r of results) if (r.status === "rejected") throw r.reason;
  await Deno.writeTextFile(
    join(out, "result.json"),
    JSON.stringify(proof, null, 2) + "\n",
  );
  console.log(JSON.stringify(proof));
}

if (import.meta.main) {
  const media = Deno.args[0] ?? Deno.env.get("S3SI_GOLDEN_MEDIA_ROOT");
  check(media, "Pass the local golden media directory");
  await parallelJourney(media);
  Deno.exit(0);
}
