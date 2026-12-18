import { assert, assertEquals } from "../../dev_deps.ts";
import { CTX_H, CTX_W } from "./camera.ts";
import { entryDiagnostics, InputPreview } from "./input_preview.ts";

Deno.test("input snapshot is fresh, isolated, one shot, and does not mutate OCR input", async () => {
  const p = new InputPreview("test-input");
  const request = new Request("http://127.0.0.1/input-frame", {
    headers: { "x-s3si-input": "test-input" },
  });
  const local = "127.0.0.1";
  for (
    const r of [
      new Request(request.url),
      new Request(request, {
        headers: { "x-s3si-input": "test-input", origin: "http://localhost" },
      }),
      new Request(request, { method: "POST" }),
    ]
  ) assertEquals((await p.request(r, local)).status, 404);
  assertEquals((await p.request(request, "192.168.0.2")).status, 404);
  assertEquals(
    (await new InputPreview("").request(request, local)).status,
    404,
  );
  const context = new Uint8Array(CTX_W * CTX_H * 3);
  p.capture({ context });
  assertEquals((await p.request(request, local, 5)).status, 503);
  const result = p.request(request, local);
  assertEquals((await p.request(request, local)).status, 409);
  context[19] = 97;
  p.capture({ context });
  p.publish({ timer_box: { x1: 878, x2: 1048, y1: 34, y2: 104 } });
  const reply = await result;
  assertEquals(reply.headers.get("cache-control"), "no-store");
  const pixels = new Uint8Array(await reply.arrayBuffer());
  assertEquals(pixels.length, context.length);
  assertEquals(pixels[19], 97);
  assert(pixels.includes(255));
  assert(!context.includes(255));
  assertEquals((await p.request(request, local, 5)).status, 503);
});
Deno.test("diagnostic fields are allowlisted and explain a suppressed match", () => {
  const state = {
    context: "hud",
    confidence: .99,
    entry_state: "waiting_timer" as const,
    entry_suppressed: true,
    timer: null,
    timer_confidence: .14,
    timer_valid: false,
    hmm: "menu",
    source: "private.mp4",
    token: "neverlog",
    name: "secret",
  };
  const diag = entryDiagnostics(state);
  assert(
    diag.includes("entry=waiting_timer") && diag.includes("suppressed=true") &&
      diag.includes("timer_valid=false") && diag.includes("scene=hud"),
  );
  assert(!/private|secret|neverlog/.test(diag));
});
