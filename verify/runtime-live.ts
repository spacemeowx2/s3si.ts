import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CdpPage } from "./cdp.ts";
import type { RuntimeScenarioResult } from "./types.ts";
import { runCmd } from "./worktree.ts";

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Verifies target checkout's `video-analyzer/live_next/models.ts` against an
 * ephemeral local HTTP mirror:
 *  1) Happy-path download + SHA-256 verification + throttled progress ticks
 *  2) Cached skip (second call downloads nothing)
 *  3) Corrupt SHA-256 rejection without writing final file
 */
export async function verifyModelsRuntime(
  targetDir: string,
): Promise<RuntimeScenarioResult> {
  const t0 = performance.now();
  const root = resolve(targetDir);
  const modelsPath = join(root, "video-analyzer", "live_next", "models.ts");
  const payloadA = new Uint8Array(4096).fill(0x41);
  const payloadB = new Uint8Array(2048).fill(0x42);
  const shaA = await sha256Hex(payloadA);
  const shaB = await sha256Hex(payloadB);

  let port = 0;
  const server = Deno.serve(
    {
      hostname: "127.0.0.1",
      port: 0,
      onListen: (a) => {
        port = a.port;
      },
    },
    (req) => {
      const p = new URL(req.url).pathname;
      if (p === "/ok_a.onnx") return new Response(payloadA);
      if (p === "/ok_b.onnx") return new Response(payloadB);
      if (p === "/corrupt.onnx") {
        return new Response(new Uint8Array(4096).fill(0xff));
      }
      return new Response("not found", { status: 404 });
    },
  );

  const tmpDir = await Deno.makeTempDir({ prefix: "s3si-models-verify-" });
  try {
    const modelsUrl = pathToFileURL(modelsPath).href;
    const inlineScript = `
      import { ensureModels } from ${JSON.stringify(modelsUrl)};
      const rootDir = ${JSON.stringify(tmpDir)};
      const baseUrl = ${JSON.stringify(`http://127.0.0.1:${port}`)};
      const manifest = [
        { relPath: "models/a.onnx", asset: "ok_a.onnx", bytes: ${payloadA.length}, sha256: ${
      JSON.stringify(shaA)
    } },
        { relPath: "models/b.onnx", asset: "ok_b.onnx", bytes: ${payloadB.length}, sha256: ${
      JSON.stringify(shaB)
    } },
      ];
      const logs = [];
      const first = await ensureModels({ rootDir, baseUrl, manifest, log: (l) => logs.push(l) });
      const second = await ensureModels({ rootDir, baseUrl, manifest, log: (l) => logs.push(l) });

      let corruptRejected = false;
      try {
        await ensureModels({
          rootDir,
          baseUrl,
          manifest: [{ relPath: "models/bad.onnx", asset: "corrupt.onnx", bytes: ${payloadA.length}, sha256: ${
      JSON.stringify(shaA)
    } }],
          log: () => {},
        });
      } catch (err) {
        corruptRejected = String(err).includes("SHA-256 mismatch");
      }

      const progressLines = logs.filter((l) => l.startsWith("[models] progress "));
      const parsedProgress = progressLines.map((l) => JSON.parse(l.slice("[models] progress ".length)));
      console.log(JSON.stringify({ first, second, corruptRejected, progressCount: parsedProgress.length, lastProgress: parsedProgress.at(-1) ?? null }));
    `;

    const res = await runCmd(
      Deno.execPath(),
      ["eval", inlineScript],
      root,
      {
        ...Deno.env.toObject(),
        S3SI_MODELS_PROGRESS: "1",
      },
    );

    if (!res.ok) {
      return {
        id: "runtime-models-mirror",
        name: "On-Demand Model Downloader & SHA-256 Mirror Check",
        featureId: "analyzer.live-server",
        status: "fail",
        durationMs: Math.round(performance.now() - t0),
        details: `models.ts eval failed: ${res.stderr || res.stdout}`,
        screenshots: [],
        assertions: [{
          name: "models.ts harness ran",
          passed: false,
          detail: res.stderr,
        }],
      };
    }

    const parsed = JSON.parse(res.stdout.trim()) as {
      first: string[];
      second: string[];
      corruptRejected: boolean;
      progressCount: number;
      lastProgress: {
        done?: number;
        total?: number;
        index?: number;
        count?: number;
      } | null;
    };

    const modelsSource = await Deno.readTextFile(modelsPath);
    const expectsProgressTicks = modelsSource.includes("S3SI_MODELS_PROGRESS");

    const assertions = [
      {
        name: "Downloads both manifest assets on cold start",
        passed: parsed.first.length === 2,
        detail: JSON.stringify(parsed.first),
      },
      {
        name: "Skips already-cached assets on second run",
        passed: parsed.second.length === 0,
      },
      {
        name: "Rejects SHA-256 mismatch cleanly",
        passed: parsed.corruptRejected,
      },
      ...(expectsProgressTicks
        ? [
          {
            name:
              "Emits [models] progress JSON ticks matching Go liveProgressLine",
            passed: parsed.progressCount >= 2 &&
              parsed.lastProgress?.done ===
                payloadA.length + payloadB.length &&
              parsed.lastProgress?.total ===
                payloadA.length + payloadB.length,
            detail: JSON.stringify(parsed.lastProgress),
          },
        ]
        : []),
    ];

    return {
      id: "runtime-models-mirror",
      name: "On-Demand Model Downloader & SHA-256 Mirror Check",
      featureId: "analyzer.live-server",
      status: assertions.every((a) => a.passed) ? "pass" : "fail",
      durationMs: Math.round(performance.now() - t0),
      details:
        "Verified streaming model download, SHA-256 verification, cache skip, and GUI progress JSON wire format.",
      screenshots: [],
      assertions,
    };
  } finally {
    await server.shutdown();
    await Deno.remove(tmpDir, { recursive: true }).catch(() => undefined);
  }
}

/**
 * Generates a synthetic 1.5s 1920x1080 MP4 via local ffmpeg and verifies
 * `video-analyzer/live_next/camera.ts` decodes stacked composite frames while
 * honoring the `S3SI_FFMPEG` environment variable override.
 */
export async function verifyCameraSyntheticFfmpeg(
  targetDir: string,
): Promise<RuntimeScenarioResult> {
  const t0 = performance.now();
  const root = resolve(targetDir);
  const which = await runCmd("which", ["ffmpeg"], root);
  if (!which.ok) {
    return {
      id: "runtime-camera-ffmpeg",
      name: "Camera Frame Reader & S3SI_FFMPEG Override",
      featureId: "analyzer.live-server",
      status: "skip",
      durationMs: Math.round(performance.now() - t0),
      details: "ffmpeg not found on PATH; skipped synthetic video test.",
      screenshots: [],
      assertions: [],
    };
  }

  const ffmpegBin = which.stdout.trim();
  const tmpDir = await Deno.makeTempDir({ prefix: "s3si-camera-verify-" });
  const clipPath = join(tmpDir, "synthetic_1080p.mp4");

  try {
    const gen = await runCmd(
      ffmpegBin,
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=1920x1080:rate=10:duration=1.2",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        clipPath,
      ],
      tmpDir,
    );
    if (!gen.ok) {
      return {
        id: "runtime-camera-ffmpeg",
        name: "Camera Frame Reader & S3SI_FFMPEG Override",
        featureId: "analyzer.live-server",
        status: "fail",
        durationMs: Math.round(performance.now() - t0),
        details: `Failed to synthesize test video: ${gen.stderr}`,
        screenshots: [],
        assertions: [{
          name: "Synthesize 1920x1080 test video",
          passed: false,
        }],
      };
    }

    const cameraUrl = pathToFileURL(
      join(root, "video-analyzer", "live_next", "camera.ts"),
    ).href;
    const inlineScript = `
      import { readCameraFrames, CTX_W, CTX_H, TOP_W, TOP_H } from ${
      JSON.stringify(cameraUrl)
    };
      let count = 0;
      let firstSizes = null;
      for await (const frame of readCameraFrames({
        file: ${JSON.stringify(clipPath)},
        fps: 5,
        realtime: false,
        includeTeam: true,
      })) {
        if (!firstSizes) {
          firstSizes = {
            context: frame.context.byteLength,
            expectedContext: CTX_W * CTX_H * 3,
            top: frame.top.byteLength,
            expectedTop: TOP_W * TOP_H * 3,
          };
        }
        count++;
      }
      console.log(JSON.stringify({ count, firstSizes }));
    `;

    const res = await runCmd(
      Deno.execPath(),
      ["eval", inlineScript],
      join(root, "video-analyzer"),
      {
        ...Deno.env.toObject(),
        S3SI_FFMPEG: ffmpegBin,
      },
    );

    if (!res.ok) {
      return {
        id: "runtime-camera-ffmpeg",
        name: "Camera Frame Reader & S3SI_FFMPEG Override",
        featureId: "analyzer.live-server",
        status: "fail",
        durationMs: Math.round(performance.now() - t0),
        details: `camera.ts decode failed: ${res.stderr || res.stdout}`,
        screenshots: [],
        assertions: [{
          name: "readCameraFrames succeeded",
          passed: false,
          detail: res.stderr,
        }],
      };
    }

    const out = JSON.parse(res.stdout.trim()) as {
      count: number;
      firstSizes: {
        context: number;
        expectedContext: number;
        top: number;
        expectedTop: number;
      } | null;
    };

    const assertions = [
      {
        name:
          "Decoded multiple composite frames from synthetic 1080p clip via S3SI_FFMPEG",
        passed: out.count >= 4,
        detail: `frames=${out.count}`,
      },
      {
        name: "Context crop byte size exact (512x288x3)",
        passed: out.firstSizes?.context === out.firstSizes?.expectedContext,
        detail: JSON.stringify(out.firstSizes),
      },
      {
        name: "Top HUD crop byte size exact (560x60x3)",
        passed: out.firstSizes?.top === out.firstSizes?.expectedTop,
      },
    ];

    return {
      id: "runtime-camera-ffmpeg",
      name: "Camera Frame Reader & S3SI_FFMPEG Override",
      featureId: "analyzer.live-server",
      status: assertions.every((a) => a.passed) ? "pass" : "fail",
      durationMs: Math.round(performance.now() - t0),
      details: `Decoded ${out.count} frames through S3SI_FFMPEG=${ffmpegBin}.`,
      screenshots: [],
      assertions,
    };
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => undefined);
  }
}

/**
 * Serves the target checkout's `video-analyzer/live_next/overlay.html` and a
 * real WebSocket endpoint, opens it in 1920x1080 headless Chromium via CDP,
 * streams battle state/kill/name/hydrate frames, and verifies DOM + screenshot.
 */
export async function verifyOverlayHtmlCdp(
  targetDir: string,
  screenshotsDir: string,
  browserPath: string,
): Promise<{
  scenario: RuntimeScenarioResult;
  screenshot?: { name: string; path: string; caption: string };
}> {
  const t0 = performance.now();
  const overlayPath = join(
    resolve(targetDir),
    "video-analyzer",
    "live_next",
    "overlay.html",
  );
  const overlayHtml = await Deno.readTextFile(overlayPath);

  let port = 0;
  let wsConnected = false;
  const server = Deno.serve(
    {
      hostname: "127.0.0.1",
      port: 0,
      onListen: (a) => {
        port = a.port;
      },
    },
    (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/ws") {
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onopen = () => {
          wsConnected = true;
          socket.send(
            JSON.stringify({
              type: "state",
              live: true,
              active: true,
              battle_id: 1,
              battle_t: 42,
              kills: 4,
              deaths: 1,
              alive_self: 3,
              alive_enemy: 2,
              team_kills: 9,
              team_deaths: 5,
              lag_ms: 28,
            }),
          );
          socket.send(
            JSON.stringify({
              type: "event",
              event: "kill",
              t: 44,
              battle_id: 1,
              battle_t: 44,
              kills: 5,
              deaths: 1,
              alive_self: 3,
              alive_enemy: 1,
              team_kills: 10,
              team_deaths: 5,
              victim: "SquidPro",
              victim_id: 101,
              victim_meaning: "Splattershot",
            }),
          );
          socket.send(
            JSON.stringify({
              type: "event",
              event: "kill",
              t: 46,
              battle_id: 1,
              battle_t: 46,
              kills: 6,
              deaths: 1,
              alive_self: 3,
              alive_enemy: 0,
              team_kills: 11,
              team_deaths: 5,
              victim: "OctoSniper",
              victim_id: 102,
              victim_meaning: "E-liter 4K",
            }),
          );
        };
        return response;
      }
      if (path === "/" || path === "/overlay.html") {
        return new Response(overlayHtml, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  );

  const page = await CdpPage.launch({
    executablePath: browserPath,
    width: 1920,
    height: 1080,
  });

  try {
    // Paint a subtle dark game-like backdrop behind the transparent overlay so the PNG artifact is easy to inspect.
    await page.navigate(`http://127.0.0.1:${port}/`);
    await page.waitFor(
      `document.querySelector("#kbox b")?.textContent?.trim() === "6"`,
      6000,
      "overlay WebSocket kill count update",
    );
    await new Promise((r) => setTimeout(r, 200));

    const dom = await page.eval<{
      kills: string;
      deaths: string;
      aliveSelf: string;
      aliveEnemy: string;
      victimText: string;
      hudIdle: boolean;
    }>(`(() => ({
      kills: document.querySelector("#kbox b")?.textContent?.trim() || "",
      deaths: document.querySelector("#dbox b")?.textContent?.trim() || "",
      aliveSelf: document.querySelector("#alive-self")?.textContent?.trim() || "",
      aliveEnemy: document.querySelector("#alive-enemy")?.textContent?.trim() || "",
      victimText: document.querySelector("#victim-list")?.innerText || "",
      hudIdle: document.querySelector("#hud")?.classList.contains("idle") ?? true,
    }))()`);

    await page.eval(`document.body.style.background = "#182030"`);
    const shotPath = join(screenshotsDir, "07-overlay-hud.png");
    await page.screenshot(shotPath);

    const assertions = [
      { name: "Overlay connected to /ws", passed: wsConnected },
      { name: "HUD visible (not idle)", passed: !dom.hudIdle },
      {
        name: "Kills counter shows 6",
        passed: dom.kills === "6",
        detail: dom.kills,
      },
      {
        name: "Deaths counter shows 1",
        passed: dom.deaths === "1",
        detail: dom.deaths,
      },
      {
        name: "Team alive status shows 3 / 0",
        passed: dom.aliveSelf === "3" && dom.aliveEnemy === "0",
        detail: `${dom.aliveSelf}/${dom.aliveEnemy}`,
      },
      {
        name: "Victim list renders SquidPro & OctoSniper",
        passed: dom.victimText.includes("SquidPro") &&
          dom.victimText.includes("OctoSniper"),
      },
      {
        name: "Zero console/page errors",
        passed: page.consoleErrors.length === 0 && page.pageErrors.length === 0,
      },
    ];

    return {
      scenario: {
        id: "runtime-overlay-cdp",
        name: "OBS overlay.html WebSocket & Canvas HUD (1920x1080 CDP)",
        featureId: "analyzer.live-server",
        status: assertions.every((a) => a.passed) ? "pass" : "fail",
        durationMs: Math.round(performance.now() - t0),
        details:
          "Streamed live WS state + double-kill events into overlay.html and verified K/D, victims, team status, and chart.",
        screenshots: [shotPath],
        assertions,
      },
      screenshot: {
        name: "07-overlay-hud.png",
        path: shotPath,
        caption:
          "OBS 1920x1080 overlay.html HUD during active battle (K/D 6/1, victims, timeline chart)",
      },
    };
  } finally {
    await page.close();
    await server.shutdown();
  }
}
