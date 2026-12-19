/**
 * Exercise a real, isolated OBS instance. The driver owns OBS lifetime,
 * plays a local clip in the current scene and starts/stops the app services.
 * See .agents/skills/verify-s3si/references/features/obs-overlay.md.
 */
import { join } from "node:path";
import {
  type ObsRequest,
  qaCollection,
  qaPort,
  withOBS,
} from "./obs-client.ts";
import { decodeShot, height, inspectShots, width } from "./obs-pixels.ts";

export { withOBS };
export type { ObsRequest };

const stages = [
  "attach",
  "idle",
  "battle",
  "parallel",
  "after-replay",
  "after-battle",
  "next-battle",
  "end",
  "cleanup",
] as const;

type Stage = typeof stages[number];
type Item = {
  sourceName: string;
  sourceUuid: string;
  inputKind: string;
  sceneItemId: number;
  sceneItemIndex: number;
  sceneItemEnabled: boolean;
};

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

async function waitFor<T>(
  condition: () => Promise<T>,
  deadline = performance.now() + 12000,
) {
  while (true) {
    try {
      return await condition();
    } catch (error) {
      if (performance.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 125));
    }
  }
}

async function health(port: number, mode: "file" | "live") {
  const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
    redirect: "error",
    signal: AbortSignal.timeout(2000),
  });
  const raw = await response.json();
  check(
    response.ok && raw.mode === mode && !raw.state?.error,
    `Expected a healthy ${mode} server`,
  );
  const s = raw.state;
  // Preserve counters needed to diagnose a failed stage, never a file path,
  // a player name, an endpoint, or arbitrary response data.
  return {
    port,
    mode,
    obs: raw.obs_clients,
    players: raw.replay_clients,
    frames: s?.frames,
    battle: s?.battle_id,
    active: s?.active,
    context: s?.context,
    entry: s?.entry_state,
    timer: s?.timer,
    timerValid: s?.timer_valid,
    timerSource: s?.timer_source,
    kills: s?.kills,
    deaths: s?.deaths,
  };
}

type Snapshot = Awaited<ReturnType<typeof health>>;
type StageResult = {
  stage: Stage;
  collection: string;
  livePort: number;
  browserId: number;
  browserUuid: string;
  run: string;
  live?: Snapshot;
  replay?: Snapshot;
};

async function stopped(port: number) {
  // Only a refusal proves shutdown. A hung or non-HTTP server is a failure.
  try {
    const socket = await Deno.connect({
      hostname: "127.0.0.1",
      port,
      signal: AbortSignal.timeout(4000),
    });
    socket.close();
  } catch (error) {
    if (error instanceof Deno.errors.ConnectionRefused) return;
    throw error;
  }
  throw new Error("Replay server is still listening");
}

async function screenshot(request: ObsRequest, sourceName: string) {
  const { imageData } = await request("GetSourceScreenshot", {
    sourceName,
    imageFormat: "png",
    imageWidth: width,
    imageHeight: height,
  });
  const prefix = "data:image/png;base64,";
  check(
    typeof imageData === "string" && imageData.startsWith(prefix),
    "Missing OBS PNG",
  );
  return Uint8Array.fromBase64(imageData.slice(prefix.length));
}

export function expectLive(stage: Stage, live: Snapshot, priorFrames: number) {
  const battle = stage === "idle"
    ? 0
    : stage === "next-battle" || stage === "end"
    ? 2
    : 1;
  const visible = !["idle", "after-battle", "end"].includes(stage);
  const matches = live.obs === 1 && live.players === 0 &&
    live.frames > priorFrames &&
    live.battle === battle && live.active === visible &&
    (visible
      ? live.entry === "in_match" && live.timerValid === true
      : live.entry === "waiting_hud" &&
        ["menu", "result_screen"].includes(live.context));
  check(matches, `${stage}: unexpected live health ${JSON.stringify(live)}`);
  return visible;
}

export function expectReplay(replay: Snapshot, priorFrames: number) {
  check(
    replay.mode === "file" && replay.obs === 0 && replay.players >= 1 &&
      replay.active === true && replay.frames > priorFrames,
    `Expected playback in its own viewer without OBS ${JSON.stringify(replay)}`,
  );
}

async function verifyStage(
  request: ObsRequest,
  sceneName: string,
  browser: string,
  gameName: string,
  prior: StageResult,
  stage: Stage,
  livePort: number,
  outDir: string,
) {
  const priorFrames = prior.live?.frames ?? 0;
  const replayPort = stage === "parallel"
    ? qaPort("S3SI_REPLAY_PORT")
    : undefined;
  check(replayPort !== livePort, "Replay must not own the OBS port");
  const base = `http://127.0.0.1:${livePort}/`;
  const settings = await request<{ inputSettings: { url: string } }>(
    "GetInputSettings",
    { inputName: browser },
  );
  check(
    settings.inputSettings.url === base,
    "Browser source is no longer using the live URL",
  );
  const deadline = performance.now() + 12000;
  const samples = await waitFor(async () => {
    const live = await health(livePort, "live");
    const visible = expectLive(stage, live, priorFrames);
    const replay = replayPort ? await health(replayPort, "file") : undefined;
    if (replay) expectReplay(replay, 0);
    const active = await request("GetSourceActive", { sourceName: browser });
    check(
      active.videoActive && active.videoShowing,
      "Browser source is not in the OBS program",
    );
    const overlay = await screenshot(request, browser);
    const program = await screenshot(request, sceneName);
    // Keep the media reference in memory only.
    const gameShot = await screenshot(request, gameName);
    const pixels = inspectShots(
      decodeShot(overlay),
      decodeShot(program),
      decodeShot(gameShot),
    );
    check(
      visible ? pixels.visible : pixels.hidden,
      `${stage}: OBS pixels ${JSON.stringify(pixels)}`,
    );
    // Screenshots may take less than one camera frame. Require a new sample
    // in the same phase before accepting the two images.
    const after = await waitFor(async () => {
      const next = await health(livePort, "live");
      expectLive(stage, next, live.frames);
      return next;
    }, deadline);
    const playing = replay && await waitFor(async () => {
      const next = await health(replay.port, "file");
      expectReplay(next, replay.frames);
      return next;
    }, deadline);
    return { overlay, program, live: after, replay: playing, pixels };
  }, deadline);
  if (stage === "after-replay") {
    const port = prior.replay?.port;
    check(
      Number.isInteger(port) && port !== undefined && port > 1023 &&
        port <= 65535 &&
        ![4455, 8765, livePort].includes(port),
      "Missing previous replay port",
    );
    await waitFor(() => stopped(port));
  }
  const { overlay, program, ...result } = samples;
  await Deno.writeFile(join(outDir, stage + "-overlay.png"), overlay);
  await Deno.writeFile(join(outDir, stage + "-program.png"), program);
  return result;
}

export async function runStage(stage: Stage, outDir: string) {
  check(
    stages.includes(stage) && outDir,
    `Pass one of ${stages.join(", ")} and a private output directory`,
  );
  const collection = qaCollection();
  const browser = collection + "-hud";
  await Deno.mkdir(outDir, { recursive: true });
  const file = (name: string) => join(outDir, name + ".json");
  const read = async (name: string): Promise<StageResult> =>
    JSON.parse(await Deno.readTextFile(file(name)));
  const save = async (result: StageResult) => {
    await Deno.writeTextFile(
      file(stage),
      JSON.stringify(result, null, 2) + "\n",
    );
    return result;
  };
  return await withOBS(async (request, sceneName) => {
    const { sceneItems } = await request<{ sceneItems: Item[] }>(
      "GetSceneItemList",
      { sceneName },
    );
    const hud = sceneItems.find((i) =>
      i.inputKind === "browser_source" && i.sourceName === browser
    );
    if (stage === "cleanup") {
      if (hud) {
        const attached = await read("attach");
        check(
          attached.collection === collection &&
            attached.browserId === hud.sceneItemId &&
            attached.browserUuid && attached.browserUuid === hud.sourceUuid,
          "Refusing to remove an unrelated source",
        );
        await request("RemoveInput", { inputUuid: hud.sourceUuid });
      }
      return { stage, removed: !!hud };
    }
    const livePort = qaPort("S3SI_LIVE_PORT");
    const game = sceneItems.find((i) =>
      i.inputKind === "ffmpeg_source" && i.sceneItemEnabled
    );
    check(
      game?.sourceName && sceneItems.length === (stage === "attach" ? 1 : 2),
      "Use an isolated scene containing one enabled Media Source and the test HUD",
    );
    const video = await request("GetVideoSettings");
    check(
      video.baseWidth === 1920 && video.baseHeight === 1080,
      "Expected a 1920x1080 OBS canvas",
    );
    if (stage === "attach") {
      await waitFor(() => health(livePort, "live"));
      const version = await request("GetVersion");
      const source = await request<{ sceneItemId: number; inputUuid: string }>(
        "CreateInput",
        {
          sceneName,
          inputName: browser,
          inputKind: "browser_source",
          sceneItemEnabled: true,
          inputSettings: {
            url: `http://127.0.0.1:${livePort}/`,
            width: 1920,
            height: 1080,
            is_local_file: false,
            shutdown: false,
          },
        },
      );
      const record = {
        stage,
        collection,
        livePort,
        run: crypto.randomUUID(),
        browserId: source.sceneItemId,
        browserUuid: source.inputUuid,
        obsVersion: version.obsVersion,
        websocket: version.obsWebSocketVersion,
      };
      return await save(record);
    }
    const attached = await read("attach");
    const previous = stages[stages.indexOf(stage) - 1];
    const prior = await read(previous);
    check(
      hud?.sceneItemEnabled && hud.sceneItemIndex > game.sceneItemIndex,
      "HUD must be visible and above the Media Source",
    );
    check(
      attached.collection === collection && attached.livePort === livePort &&
        attached.browserId === hud.sceneItemId && attached.browserUuid &&
        attached.browserUuid === hud.sourceUuid && attached.run &&
        prior.stage === previous &&
        prior.run === attached.run,
      "Wrong OBS session or out-of-order stage",
    );
    const result = await verifyStage(
      request,
      sceneName,
      browser,
      game.sourceName,
      prior,
      stage,
      livePort,
      outDir,
    );
    return await save({ ...attached, stage, ...result });
  });
}

if (import.meta.main) {
  const result = await runStage(Deno.args[0] as Stage, Deno.args[1]);
  console.log(JSON.stringify(result));
}
