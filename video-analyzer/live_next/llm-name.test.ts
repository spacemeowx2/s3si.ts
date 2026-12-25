import { assert, assertEquals } from "../../dev_deps.ts";
import {
  cleanMeaning,
  cleanName,
  parseReading,
  recognizeName,
  translationEndpoint,
  translationFailure,
} from "./llm-name.ts";
import { testTranslation } from "./llm-probe.ts";

const model = "test-vision";

Deno.test("translation requires opt-in for every non-loopback gateway", () => {
  for (const host of ["127.0.0.1", "127.0.0.2", "[::1]", "localhost"]) {
    const url = `http://${host}:3425/v1/chat/completions`;
    assertEquals(translationEndpoint({ url, model }).href, url);
  }
  for (const host of ["example.org", "127.0.0.1.example.org", "192.168.0.1"]) {
    const url = `https://${host}/v1/chat/completions`;
    let issue = "";
    try {
      translationEndpoint({ url, model });
    } catch (error) {
      issue = translationFailure(error);
    }
    assertEquals(issue, "consent");
    assertEquals(
      translationEndpoint({ url, model, allowRemote: true }).href,
      url,
    );
  }
});

Deno.test("translation probe sends only synthetic data and checks the reply", async () => {
  const seen: string[] = [];
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen() {},
  }, async (req) => {
    const path = new URL(req.url).pathname;
    seen.push(path);
    const body = await req.json();
    if (path === "/redirect") {
      return Response.redirect(new URL("/leak", req.url), 307);
    }
    if (path === "/timeout") await new Promise((done) => setTimeout(done, 120));
    if (/^\/\d+$/.test(path)) {
      return new Response("secret", { status: Number(path.slice(1)) });
    }
    if (path === "/malformed") return new Response("invalid");
    if (path === "/probe") {
      const [text, image] = body.messages[0].content;
      assertEquals(body.model, model);
      assertEquals(body.messages.length, 1);
      assert(!text.text.includes("CAT"));
      assert(!text.text.includes("OCR 初步读作"));
      assert(!text.text.includes("已确认的对手名字"));
      assert(image.image_url.url.startsWith("data:image/png;base64,"));
      assertEquals(req.headers.get("authorization"), null);
    }
    if (path === "/auth-header") {
      assertEquals(req.headers.get("authorization"), "Bearer test-key");
      assert(!req.url.includes("test-key"));
      assert(!JSON.stringify(body).includes("test-key"));
    }
    const content = path === "/partial" ? "I cannot help" : JSON.stringify({
      name: path === "/wrong" ? "dog" : "CAT",
      meaning: "猫",
    });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const base = `http://127.0.0.1:${server.addr.port}`;
  try {
    for (
      const [path, expected] of Object.entries({
        probe: "ok",
        wrong: "response",
        partial: "response",
        malformed: "response",
        401: "auth",
        403: "auth",
        404: "rejected",
        429: "busy",
        503: "unavailable",
        redirect: "rejected",
        timeout: "timeout",
      })
    ) {
      assertEquals(
        await testTranslation({
          url: `${base}/${path}?token=secret`,
          model,
          timeoutMs: path === "timeout" ? 25 : 2000,
        }),
        expected,
        path,
      );
    }
    assertEquals(
      await testTranslation({
        url: `${base}/auth-header`,
        model,
        apiKey: "test-key",
      }),
      "ok",
    );
    assert(!seen.includes("/leak"));
    assertEquals(
      await recognizeName(
        "data:image/png;base64,AA==",
        {
          url: base + "/normal",
          model,
        },
        "example",
        ["sample"],
      ),
      { name: "CAT", meaning: "猫" },
    );
  } finally {
    await server.shutdown();
  }
  assertEquals(await testTranslation({ url: base, model }), "unavailable");
  assertEquals(await testTranslation({ url: "file:///tmp", model }), "config");
});

Deno.test("cleanName: strips quotes, prefix and bang", () => {
  assertEquals(cleanName("击倒了 あずみ！"), "あずみ");
  assertEquals(cleanName("```\nユズ\n```"), "ユズ");
  assertEquals(cleanName("「ま(óωò*)na」"), "ま(óωò*)na");
  assertEquals(cleanName(""), null);
});

Deno.test("cleanName: rejects player UI labels", () => {
  assertEquals(cleanName("全屏显示"), null);
  assertEquals(cleanName("相册"), null);
  assertEquals(cleanName("返回"), null);
  assertEquals(cleanName("从新到旧 | 全部 (155)"), null);
});

Deno.test("parseReading: JSON name and meaning", () => {
  assertEquals(
    parseReading('{"name":"ユズ","meaning":"柚子"}'),
    { name: "ユズ", meaning: "柚子" },
  );
  assertEquals(
    parseReading('```json\n{"name":"あずみ","meaning":"日本女性名"}\n```'),
    { name: "あずみ", meaning: "日本女性名" },
  );
});

Deno.test("parseReading: parenthesised fallback", () => {
  assertEquals(
    parseReading("ユズ（柚子）"),
    { name: "ユズ", meaning: "柚子" },
  );
  assertEquals(parseReading("ユズ"), { name: "ユズ", meaning: null });
});

Deno.test("cleanMeaning: keeps the translation readable", () => {
  assertEquals(cleanMeaning("「柚子」"), "柚子");
  assertEquals(
    cleanMeaning("柚子（Yuzu，常用昵称）"),
    "柚子，Yuzu，常用昵称",
  );
  assertEquals(cleanMeaning(""), null);
});

Deno.test("only a loopback Qwen3.5 requests no reasoning and explicit parameter rejection retries once", async () => {
  const sent: Array<string | undefined> = [];
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen() {},
  }, async (req) => {
    const body = await req.json();
    const path = new URL(req.url).pathname;
    sent.push(body.reasoning_effort);
    const prompt = body.messages[0].content[0].text;
    assert(!prompt.includes("不要输出代码块、引号"));
    assert(
      prompt.includes("平假名") && prompt.includes("kill|assist|death|unknown"),
    );
    if (body.reasoning_effort === "none" && path === "/off") {
      return new Response("reasoning_effort must be on or off", {
        status: 400,
      });
    }
    if (path === "/unsupported" && "reasoning_effort" in body) {
      return Response.json({
        error: { message: "Unknown field reasoning_effort" },
      }, { status: 422 });
    }
    if (path === "/invalid") {
      return Response.json({ error: "bad input", request: body }, {
        status: 400,
      });
    }
    if (path === "/context") {
      return Response.json(
        { error: "context_length_exceeded", request: body },
        { status: 400 },
      );
    }
    if (path === "/rejected") {
      return new Response("reasoning_effort must be on or off", {
        status: 400,
      });
    }
    if (path === "/busy") {
      return new Response("reasoning_effort", { status: 502 });
    }
    return Response.json({ choices: [{ message: { content: "CAT（猫）" } }] });
  });
  try {
    const base = "http://127.0.0.1:" + server.addr.port;
    for (
      const [modelName, expected] of [
        ["Qwen3.5-4B", "none"],
        ["lmstudio/qwen/qwen3.5-4b@q4_k_m", "none"],
        ["qwen3.5:4b", "none"],
        ["myqwen3.5-4b", undefined],
        ["Qwen3.50-4B", undefined],
        ["auto/glm-5.3-flash", undefined],
      ] as const
    ) {
      assertEquals(
        await testTranslation({ url: base, model: modelName }),
        "ok",
      );
      assertEquals(sent.splice(0), [expected]);
    }
    for (
      const [path, expected, attempts] of [
        ["off", "ok", ["none", "off"]],
        ["unsupported", "ok", ["none", undefined]],
        ["invalid", "rejected", ["none"]],
        ["context", "context", ["none"]],
        ["rejected", "rejected", ["none", "off"]],
        ["busy", "unavailable", ["none"]],
      ] as const
    ) {
      assertEquals(
        await testTranslation({ url: base + "/" + path, model: "Qwen3.5-4B" }),
        expected,
      );
      assertEquals(sent.splice(0), [...attempts]);
    }
  } finally {
    await server.shutdown();
  }
});

Deno.test("translation distinguishes exhausted reasoning, context, and unknown model without echoing upstream data", async () => {
  const messages = [
    [
      502,
      "LM Studio: an empty reply — cut at its length, the whole output spent on reasoning",
      "reasoning",
    ],
    [400, "The input exceeds the available context length", "context"],
    [400, "context_length_exceeded", "context"],
    [404, "Unknown model Hy-MT3", "model"],
    [404, "Unknown endpoint", "rejected"],
    [502, "bad gateway", "unavailable"],
    [504, "gateway timeout", "timeout"],
    [429, "model not found", "busy"],
    [403, "unknown model", "auth"],
  ] as const;
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen() {},
  }, async (req) => {
    await req.body?.cancel();
    const path = new URL(req.url).pathname.slice(1);
    if (path === "thinking") {
      return Response.json({
        choices: [{
          finish_reason: "length",
          message: { content: "", reasoning_content: "private" },
        }],
      });
    }
    if (path === "truncated") {
      return Response.json({
        choices: [{
          finish_reason: "length",
          message: { content: "CAT（猫）" },
        }],
      });
    }
    if (path === "usage") {
      return Response.json({
        choices: [{ message: { content: null } }],
        usage: { completion_tokens_details: { reasoning_tokens: 1200 } },
      });
    }
    const [status, message] = messages[Number(path)];
    return Response.json({ error: { message: message + " private input" } }, {
      status,
    });
  });
  try {
    const probe = (path: string) =>
      testTranslation({
        url: "http://127.0.0.1:" + server.addr.port + "/" + path,
        model,
      });
    for (const [index, [, , code]] of messages.entries()) {
      assertEquals(await probe(String(index)), code);
    }
    assertEquals(await probe("thinking"), "reasoning");
    assertEquals(await probe("truncated"), "response");
    assertEquals(await probe("usage"), "reasoning");
  } finally {
    await server.shutdown();
  }
});

Deno.test("an approved external Qwen gateway receives the standard request without local options", async () => {
  const previous = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = (_input, init) => {
    sent.push(String(init?.body));
    return Promise.resolve(
      Response.json({ choices: [{ message: { content: "CAT（猫）" } }] }),
    );
  };
  try {
    const code = await testTranslation({
      url: "https://gateway.example/v1/chat/completions",
      model: "provider/Qwen3.5-4B",
      allowRemote: true,
      localLock: "/no-such-directory/offline.lock",
    });
    assertEquals(code, "ok");
    assertEquals(sent.length, 1);
    assertEquals(Object.keys(JSON.parse(sent[0])).sort(), [
      "max_tokens",
      "messages",
      "model",
    ]);
  } finally {
    globalThis.fetch = previous;
  }
});
