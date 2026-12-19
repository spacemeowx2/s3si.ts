import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { crc32, deflateSync } from "node:zlib";
import { qaCollection, qaPort } from "./obs-client.ts";
import { expectLive, expectReplay, runStage, withOBS } from "./obs-host.ts";
import { decodeShot, height, inspectShots, width } from "./obs-pixels.ts";

function chunk(name: string, bytes: Uint8Array) {
  const part = Buffer.alloc(bytes.length + 12);
  part.writeUInt32BE(bytes.length);
  part.write(name, 4);
  part.set(bytes, 8);
  part.writeUInt32BE(crc32(part.subarray(4, -4)), part.length - 4);
  return part;
}

function png(frame: Uint8Array) {
  const rows = Buffer.alloc(height + frame.length);
  const stride = width * 4;
  for (let y = 0; y < height; y++) {
    rows.set(
      frame.subarray(y * stride, (y + 1) * stride),
      y * (stride + 1) + 1,
    );
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 6], 8);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Tiny orange and blue patches in the score digit regions and a patterned
// underlay. These prove the verifier's rejection rules, never actual OBS.
function image(hud: boolean, game: boolean) {
  const frame = new Uint8Array(width * height * 4);
  if (game) {
    for (let i = 0; i < frame.length; i += 4) {
      frame[i + 1] = i % 255;
      frame[i + 3] = 255;
    }
  }
  if (hud) {
    for (let y = 34; y < 42; y++) {
      for (let x = 56; x < 65; x++) {
        frame.set([255, 138, 0, 255], (y * width + x) * 4);
        frame.set([122, 167, 255, 255], (y * width + x + 80) * 4);
      }
    }
  }
  return frame;
}

Deno.test("OBS rejects a covered source, hidden game, stale program score and corrupt PNG", () => {
  const hud = image(true, false), game = image(false, true);
  const blank = image(false, false), both = image(true, true);
  assert(inspectShots(hud, both).visible);
  assert(inspectShots(blank, game, game).hidden);
  assert(!inspectShots(blank, game).hidden);
  assert(!inspectShots(hud, game).visible);
  assert(!inspectShots(both, both).visible);
  assert(!inspectShots(hud, hud).visible);
  assert(!inspectShots(blank, both, game).hidden);
  assert(!inspectShots(blank, blank, blank).hidden);
  assert.throws(
    () => inspectShots(blank, game, game.subarray(1)),
    /dimensions/,
  );
  const bytes = png(hud);
  assert.deepEqual(decodeShot(bytes), hud);
  bytes[50] ^= 1;
  assert.throws(() => decodeShot(bytes), /Corrupt/);
});

Deno.test("OBS settlement colours may overlap the score but an added digit must be rejected", () => {
  const blank = image(false, false);
  const game = image(false, true);
  function patch(target: Uint8Array, start: number, n: number, rgb: number[]) {
    for (let i = 0; i < n; i++) {
      const y = 26 + Math.floor(i / 54);
      target.set([...rgb, 255], (y * width + start + i % 54) * 4);
    }
  }
  // Counts seen in the held results frame on Windows with OBS 31.1.2.
  const orange = [255, 138, 0];
  patch(game, 37, 341, orange);
  patch(game, 117, 254, [122, 167, 255]);
  const program = game.slice();
  patch(program, 37, 348, orange);
  const result = inspectShots(blank, program, game);
  assert(result.hidden);
  assert.equal(result.extraDigits, 7);
  patch(program, 37, 356, orange);
  assert(inspectShots(blank, program, game).hidden);
  patch(program, 37, 357, orange);
  assert(!inspectShots(blank, program, game).hidden);
  patch(program, 37, 341 + 72, orange);
  assert(!inspectShots(blank, program, game).hidden);
  assert(!inspectShots(image(true, false), game, game).hidden);
});

Deno.test("the same live battle must advance through replay and a different battle must follow", () => {
  const sample = {
    port: 34345,
    mode: "live" as const,
    obs: 1,
    players: 0,
    frames: 63,
    battle: 1,
    active: true,
    context: "hud",
    entry: "in_match",
    timer: 220,
    timerValid: true,
    timerSource: "inset",
    kills: 0,
    deaths: 1,
  };
  assert(expectLive("parallel", sample, 62));
  assert.throws(() => expectLive("after-replay", sample, 63));
  assert.throws(() =>
    expectLive("parallel", { ...sample, obs: 0, players: 1 }, 62)
  );
  assert.throws(() =>
    expectLive("battle", { ...sample, timerValid: false }, 62)
  );
  assert.throws(() => expectLive("next-battle", sample, 62));
  assert(expectLive("next-battle", { ...sample, battle: 2 }, 62));
  const player = { ...sample, mode: "file" as const, obs: 0, players: 1 };
  expectReplay(player, 62);
  assert.throws(() => expectReplay(player, 63));
  assert.throws(() => expectReplay({ ...player, players: 0 }, 62));
  assert.throws(() => expectReplay({ ...player, obs: 1 }, 62));
});

Deno.test("the OBS verifier refuses default ports and non-disposable collections before connecting", () => {
  const key = "S3SI_OBS_QA";
  const saved = Deno.env.get(key);
  try {
    for (const value of ["0", "4455", "8765", "65536", "1.5", "invalid"]) {
      Deno.env.set(key, value);
      assert.throws(() => qaPort(key), /disposable/);
    }
    for (const value of ["Default", "s3si-qa-123", "s3si-qa-0".repeat(8)]) {
      Deno.env.set(key, value);
      assert.throws(() => qaCollection(), /random hex/);
    }
  } finally {
    if (saved === undefined) Deno.env.delete(key);
    else Deno.env.set(key, saved);
  }
});

Deno.test("disposable obs-websocket handshake, source lifetime and staged evidence", async () => {
  const dir = await Deno.makeTempDir();
  const nonce = "s3si-qa-0123456789abcdef";
  let collection = "other", running = false, enabled = true, hud = false;
  let auth = false, recording = false;
  let active = false, frames = 0, battle = 0, epoch = 0;
  const listen = { hostname: "127.0.0.1", port: 0, onListen: () => {} };
  const status = (mode: string) =>
    Response.json({
      mode,
      obs_clients: mode === "live" ? 1 : 0,
      replay_clients: mode === "file" ? 1 : 0,
      state: {
        active,
        battle_id: battle,
        frames: ++frames,
        entry_state: active ? "in_match" : "waiting_hud",
        context: active ? "hud" : "result_screen",
        timer_valid: active,
        source: "private-camera",
      },
    });
  const live = Deno.serve(listen, () => status("live"));
  const replay = Deno.serve(listen, () => status("file"));
  const obs = Deno.serve(listen, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req, {
      protocol: "obswebsocket.json",
    });
    const send = (op: number, d: unknown) =>
      socket.send(JSON.stringify({ op, d }));
    socket.onopen = () =>
      send(0, {
        rpcVersion: 1,
        authentication: auth
          ? { salt: "salt", challenge: "challenge" }
          : undefined,
      });
    socket.onmessage = (e) => {
      const { op, d } = JSON.parse(e.data);
      if (op === 1) {
        assert.equal(
          d.authentication,
          "wtNl4bCre1jKH/LQaBWuQ5RrNgQOpSbCIItIW+zdSEA=",
        );
        send(2, { negotiatedRpcVersion: 1 });
        return;
      }
      const { requestType, requestId, requestData } = d;
      const sceneItems: unknown[] = [{
        inputKind: "ffmpeg_source",
        sourceName: nonce + "-game",
        sceneItemEnabled: true,
        sceneItemIndex: 0,
      }];
      if (hud) {
        sceneItems.push({
          inputKind: "browser_source",
          sourceName: nonce + "-hud",
          sceneItemEnabled: enabled,
          sceneItemId: 1,
          sceneItemIndex: 1,
          sourceUuid: "u" + epoch,
        });
      }
      const responses: Record<string, unknown> = {
        GetSceneCollectionList: { currentSceneCollectionName: collection },
        GetStreamStatus: { outputActive: running },
        GetRecordStatus: { outputActive: recording },
        GetCurrentProgramScene: { sceneName: "test" },
        GetSceneItemList: { sceneItems },
        GetVideoSettings: { baseWidth: 1920, baseHeight: 1080 },
        GetVersion: { obsVersion: "fixture" },
        GetInputSettings: {
          inputSettings: { url: `http://127.0.0.1:${live.addr.port}/` },
        },
        GetSourceActive: { videoShowing: true, videoActive: true },
      };
      if (requestType === "GetSourceScreenshot") {
        const game = requestData.sourceName === nonce + "-game";
        const program = requestData.sourceName === "test";
        responses[requestType] = {
          imageData: "data:image/png;base64," +
            png(image(active && !game, program || game)).toString("base64"),
        };
      }
      if (requestType === "CreateInput") {
        assert.equal(requestData.inputKind, "browser_source");
        hud = true;
        responses[requestType] = { sceneItemId: 1, inputUuid: "u" + epoch };
      }
      if (requestType === "RemoveInput") {
        assert.equal(requestData.inputUuid, "u0");
        hud = false;
        responses[requestType] = {};
      }
      assert(requestType in responses, requestType);
      send(7, {
        requestType,
        requestId,
        requestStatus: { result: true },
        responseData: responses[requestType],
      });
    };
    return response;
  });
  const env = {
    S3SI_OBS_QA: nonce,
    S3SI_OBS_PASSWORD: "test-secret",
    S3SI_OBS_PORT: String(obs.addr.port),
    S3SI_LIVE_PORT: String(live.addr.port),
    S3SI_REPLAY_PORT: String(replay.addr.port),
  };
  const saved = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  const stage = (s: Parameters<typeof runStage>[0]) => runStage(s, dir);
  try {
    for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
    await assert.rejects(() => stage("attach"), /unauthenticated/);
    auth = true;
    await assert.rejects(() => stage("attach"), /Wrong OBS scene collection/);
    collection = nonce;
    running = true;
    await assert.rejects(() => stage("attach"), /offline/);
    assert(!hud);
    running = false;
    recording = true;
    await assert.rejects(() => stage("attach"), /offline/);
    assert(!hud);
    recording = false;
    await assert.rejects(() => withOBS((r) => r("StartStream")), /Unsupported/);
    await assert.rejects(() => withOBS((r) => r("StartRecord")), /Unsupported/);
    await stage("attach");
    await assert.rejects(() => stage("battle"), Deno.errors.NotFound);
    await stage("idle");
    enabled = false;
    await assert.rejects(() => stage("battle"), /HUD/);
    enabled = true;
    active = true;
    battle = 1;
    await stage("battle");
    await stage("parallel");
    await replay.shutdown();
    await stage("after-replay");
    active = false;
    await stage("after-battle");
    active = true;
    battle = 2;
    await stage("next-battle");
    active = false;
    await stage("end");
    const report = await Deno.readTextFile(dir + "/end.json");
    assert(!report.includes("private-camera"));
    assert.equal(JSON.parse(report).live.battle, 2);
    epoch++;
    await assert.rejects(() => stage("cleanup"), /unrelated/);
    epoch--;
    await stage("cleanup");
    assert(!hud);
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
    await Promise.all([live.shutdown(), replay.shutdown(), obs.shutdown()]);
    await Deno.remove(dir, { recursive: true });
  }
});
