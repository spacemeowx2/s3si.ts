import { assertEquals } from "../../dev_deps.ts";
import { join } from "node:path";
import { ensureModels, MODEL_MANIFEST, type ModelAsset } from "./models.ts";

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

Deno.test("MODEL_MANIFEST entries have unique assets and valid sha256", () => {
  assertEquals(MODEL_MANIFEST.length, 7);
  const seen = new Set<string>();
  for (const item of MODEL_MANIFEST) {
    assertEquals(seen.has(item.asset), false);
    seen.add(item.asset);
    assertEquals(item.bytes > 0, true);
    assertEquals(/^[0-9a-f]{64}$/.test(item.sha256), true);
  }
});

Deno.test("ensureModels downloads missing assets, verifies sha256, and skips cached ones", async () => {
  const payload = new TextEncoder().encode("onnx-test-payload");
  const digest = await sha256Hex(payload);
  const manifest: ModelAsset[] = [
    {
      relPath: "models_b4/fake.onnx",
      asset: "fake.onnx",
      bytes: payload.byteLength,
      sha256: digest,
    },
  ];
  let requests = 0;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => undefined },
    (req) => {
      requests++;
      const name = new URL(req.url).pathname.slice(1);
      if (name === "fake.onnx") return new Response(payload);
      return new Response("not found", { status: 404 });
    },
  );
  const tmpDir = await Deno.makeTempDir();
  try {
    const baseUrl = `http://127.0.0.1:${server.addr.port}`;
    const first = await ensureModels({
      rootDir: tmpDir,
      baseUrl,
      manifest,
      log: () => undefined,
    });
    assertEquals(first, ["models_b4/fake.onnx"]);
    assertEquals(requests, 1);
    const saved = await Deno.readFile(join(tmpDir, "models_b4/fake.onnx"));
    assertEquals(saved, payload);

    // Second call is a stat-only cache hit with zero HTTP requests.
    const second = await ensureModels({
      rootDir: tmpDir,
      baseUrl,
      manifest,
      log: () => undefined,
    });
    assertEquals(second, []);
    assertEquals(requests, 1);
  } finally {
    await server.shutdown();
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("ensureModels rejects corrupted assets on SHA-256 mismatch", async () => {
  const payload = new TextEncoder().encode("corrupted-bytes!");
  const manifest: ModelAsset[] = [
    {
      relPath: "models_b4/bad.onnx",
      asset: "bad.onnx",
      bytes: payload.byteLength,
      sha256: "0".repeat(64),
    },
  ];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => undefined },
    () => new Response(payload),
  );
  const tmpDir = await Deno.makeTempDir();
  try {
    const baseUrl = `http://127.0.0.1:${server.addr.port}`;
    let message = "";
    try {
      await ensureModels({
        rootDir: tmpDir,
        baseUrl,
        manifest,
        log: () => undefined,
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    assertEquals(message.includes("SHA-256 mismatch"), true);
  } finally {
    await server.shutdown();
    await Deno.remove(tmpDir, { recursive: true });
  }
});
