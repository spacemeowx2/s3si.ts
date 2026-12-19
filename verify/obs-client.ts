/**
 * Minimal obs-websocket v5 RPC for a disposable, authenticated OBS instance.
 * The launcher creates a fresh scene collection and chooses the high port.
 * No RPC which starts a recording, stream, output or replay buffer is exposed.
 * https://github.com/obsproject/obs-websocket/blob/5.5.4/docs/generated/protocol.md
 */
import { createHash } from "node:crypto";

type Fields = Record<string, unknown>;
export type ObsRequest = <T = Fields>(
  requestType: string,
  requestData?: Fields,
) => Promise<T>;

export function qaCollection(): string {
  const name = Deno.env.get("S3SI_OBS_QA") ?? "";
  if (!/^s3si-qa-[0-9a-f]{16,64}$/i.test(name)) {
    throw new Error("Expected S3SI_OBS_QA=s3si-qa-<random hex nonce>");
  }
  return name;
}

export function qaPort(key: string): number {
  const port = Number(Deno.env.get(key));
  if (
    !Number.isInteger(port) || port < 1024 || port > 65535 ||
    port === 4455 || port === 8765
  ) throw new Error(`A disposable port is required for ${key}`);
  return port;
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("base64");
}

function receive(socket: WebSocket, op: number, id?: string): Promise<Fields> {
  return new Promise((resolve, reject) => {
    const fail = () =>
      done(new Error(`OBS RPC ${op} disconnected or timed out`));
    const timer = setTimeout(fail, 6000);
    function done(value: Fields | Error) {
      clearTimeout(timer);
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("close", fail);
      socket.removeEventListener("error", fail);
      if (value instanceof Error) reject(value);
      else resolve(value);
    }
    function onMessage(event: MessageEvent) {
      try {
        const frame = JSON.parse(event.data);
        if (frame.op === op && frame.d && (!id || frame.d.requestId === id)) {
          done(frame.d);
        }
      } catch {
        done(new Error("Invalid OBS response"));
      }
    }
    socket.addEventListener("message", onMessage);
    socket.addEventListener("close", fail);
    socket.addEventListener("error", fail);
  });
}

const writes = new Set([
  "CreateInput",
  "RemoveInput",
  "SetInputSettings",
  "SetInputMute",
  "SetSceneItemTransform",
  "SetSceneItemIndex",
  "SetSceneItemEnabled",
  "TriggerMediaInputAction",
  "SetMediaInputCursor",
  "StartVirtualCam",
  "StopVirtualCam",
]);

export async function withOBS<T>(
  drive: (request: ObsRequest, sceneName: string) => Promise<T>,
): Promise<T> {
  const collection = qaCollection();
  const port = qaPort("S3SI_OBS_PORT");
  const password = Deno.env.get("S3SI_OBS_PASSWORD");
  if (!password) throw new Error("A disposable OBS password is required");
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, "obswebsocket.json");
  try {
    const hello = await receive(ws, 0);
    const auth = hello.authentication as Fields | undefined;
    if (typeof auth?.salt !== "string" || typeof auth.challenge !== "string") {
      throw new Error("Refusing an unauthenticated OBS instance");
    }
    const authentication = digest(
      digest(password + auth.salt) + auth.challenge,
    );
    ws.send(JSON.stringify({
      op: 1,
      d: { rpcVersion: 1, authentication, eventSubscriptions: 0 },
    }));
    await receive(ws, 2);
    const request = async <R = Fields>(
      requestType: string,
      requestData: Fields = {},
    ): Promise<R> => {
      if (!requestType.startsWith("Get") && !writes.has(requestType)) {
        throw new Error(`Unsupported OBS acceptance operation: ${requestType}`);
      }
      if (ws.readyState !== WebSocket.OPEN) {
        throw new Error("OBS socket closed");
      }
      const requestId = crypto.randomUUID();
      ws.send(JSON.stringify({
        op: 6,
        d: { requestType, requestId, requestData },
      }));
      const result = await receive(ws, 7, requestId);
      const status = result.requestStatus as Fields;
      if (result.requestType !== requestType || status?.result !== true) {
        // Raw responses may contain local paths or source settings.
        throw new Error(`OBS ${requestType} returned code ${status?.code}`);
      }
      return (result.responseData ?? {}) as R;
    };
    const active = await request("GetSceneCollectionList");
    if (active.currentSceneCollectionName !== collection) {
      throw new Error("Wrong OBS scene collection, refusing access");
    }
    for (const method of ["GetStreamStatus", "GetRecordStatus"]) {
      if ((await request(method)).outputActive !== false) {
        throw new Error("OBS must be offline and not recording");
      }
    }
    const program = await request("GetCurrentProgramScene");
    const scene = program.sceneName ?? program.currentProgramSceneName;
    if (typeof scene !== "string" || !scene) {
      throw new Error("No program scene");
    }
    return await drive(request, scene);
  } finally {
    ws.close();
  }
}
