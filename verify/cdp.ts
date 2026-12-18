import { join } from "node:path";

export interface CdpConsoleError {
  type: string;
  text: string;
}

export interface CdpLaunchOptions {
  width?: number;
  height?: number;
  executablePath?: string;
}

async function exists(path: string): Promise<boolean> {
  try {
    const stat = await Deno.stat(path);
    return stat.isFile;
  } catch {
    return false;
  }
}

export async function findChromiumBinary(): Promise<string | null> {
  const fromEnv = Deno.env.get("CHROME_BIN")?.trim();
  if (fromEnv && (await exists(fromEnv))) return fromEnv;

  const home = Deno.env.get("HOME") ?? "";
  const candidates: string[] = [];

  // Prefer cached Playwright headless shell (fastest, zero UI flicker).
  if (home) {
    const pwCache = join(home, "Library", "Caches", "ms-playwright");
    try {
      const entries: string[] = [];
      for await (const e of Deno.readDir(pwCache)) {
        if (e.isDirectory) entries.push(e.name);
      }
      entries.sort().reverse();
      for (const name of entries) {
        if (name.startsWith("chromium_headless_shell-")) {
          candidates.push(
            join(
              pwCache,
              name,
              "chrome-headless-shell-mac-arm64",
              "chrome-headless-shell",
            ),
            join(
              pwCache,
              name,
              "chrome-headless-shell-mac-x64",
              "chrome-headless-shell",
            ),
            join(pwCache, name, "chrome-linux", "headless_shell"),
          );
        }
        if (name.startsWith("chromium-")) {
          candidates.push(
            join(
              pwCache,
              name,
              "chrome-mac-arm64",
              "Google Chrome for Testing.app",
              "Contents",
              "MacOS",
              "Google Chrome for Testing",
            ),
            join(
              pwCache,
              name,
              "chrome-mac",
              "Chromium.app",
              "Contents",
              "MacOS",
              "Chromium",
            ),
            join(pwCache, name, "chrome-linux", "chrome"),
          );
        }
      }
    } catch {
      // Cache absent; fall through to system browsers.
    }
  }

  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  );

  for (const path of candidates) {
    if (await exists(path)) return path;
  }
  return null;
}

export class CdpPage {
  private proc: Deno.ChildProcess;
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    {
      resolve: (v: Record<string, unknown>) => void;
      reject: (e: Error) => void;
    }
  >();
  private userDataDir: string;
  private closed = false;

  readonly consoleErrors: CdpConsoleError[] = [];
  readonly pageErrors: string[] = [];

  private constructor(
    proc: Deno.ChildProcess,
    ws: WebSocket,
    userDataDir: string,
  ) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;

    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (!slot) return;
        this.pending.delete(msg.id);
        if (msg.error) {
          slot.reject(new Error(msg.error.message ?? "CDP error"));
        } else {
          slot.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const details = (msg.params?.exceptionDetails ?? {}) as {
          text?: string;
          exception?: { description?: string };
        };
        this.pageErrors.push(
          details.exception?.description ?? details.text ??
            "Uncaught exception",
        );
      } else if (msg.method === "Runtime.consoleAPICalled") {
        const type = String(msg.params?.type ?? "");
        if (type === "error" || type === "assert") {
          const args = (msg.params?.args ?? []) as Array<{
            value?: unknown;
            description?: string;
          }>;
          const text = args
            .map((a) =>
              a.description ??
                (typeof a.value === "string"
                  ? a.value
                  : JSON.stringify(a.value))
            )
            .join(" ");
          this.consoleErrors.push({ type, text });
        }
      }
    };
  }

  static async launch(opts: CdpLaunchOptions = {}): Promise<CdpPage> {
    const bin = opts.executablePath ?? (await findChromiumBinary());
    if (!bin) {
      throw new Error(
        "No Chromium / Chrome binary found (set CHROME_BIN or install Playwright chromium).",
      );
    }
    const width = opts.width ?? 1280;
    const height = opts.height ?? 860;
    const userDataDir = await Deno.makeTempDir({ prefix: "s3si-cdp-" });

    const isHeadlessShell = bin.endsWith("chrome-headless-shell") ||
      bin.endsWith("headless_shell");
    const args = [
      ...(isHeadlessShell ? [] : ["--headless=new"]),
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--mute-audio",
      "--remote-debugging-port=0",
      `--window-size=${width},${height}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ];

    const cmd = new Deno.Command(bin, {
      args,
      stdin: "null",
      stdout: "null",
      stderr: "piped",
    });
    const proc = cmd.spawn();
    let ws: WebSocket | null = null;
    let page: CdpPage | null = null;
    try {
      // Parse "DevTools listening on ws://127.0.0.1:<port>/..." from stderr.
      const port = await readDevToolsPort(proc.stderr);
      const pageWsUrl = await resolvePageWsUrl(port);

      ws = new WebSocket(pageWsUrl);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        const timer = setTimeout(
          () => rejectOpen(new Error("CDP WebSocket connect timeout")),
          10_000,
        );
        ws!.onopen = () => {
          clearTimeout(timer);
          resolveOpen();
        };
        ws!.onerror = () => {
          clearTimeout(timer);
          rejectOpen(new Error("CDP WebSocket connection failed"));
        };
      });

      page = new CdpPage(proc, ws, userDataDir);
      await page.send("Page.enable");
      await page.send("Runtime.enable");
      await page.setViewport(width, height);
      return page;
    } catch (err) {
      if (page) {
        await page.close().catch(() => undefined);
      } else {
        try {
          ws?.close();
        } catch {
          // ignore
        }
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        await proc.status.catch(() => undefined);
        await Deno.remove(userDataDir, { recursive: true }).catch(() =>
          undefined
        );
      }
      throw err;
    }
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error("CDP page is closed"));
    }
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`CDP timeout calling ${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolveReq(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          rejectReq(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async addInitScript(source: string): Promise<void> {
    await this.send("Page.addScriptToEvaluateOnNewDocument", { source });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: false,
    });
  }

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await this.waitFor(
      "document.readyState === 'complete'",
      10_000,
      `page load for ${url}`,
    );
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const details = res.exceptionDetails as {
        text?: string;
        exception?: { description?: string };
      };
      throw new Error(
        details.exception?.description ?? details.text ?? "Evaluation error",
      );
    }
    const result = (res.result ?? {}) as { value?: T };
    return result.value as T;
  }

  async waitFor(
    predicateExpr: string,
    timeoutMs = 8000,
    label = predicateExpr,
  ): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      try {
        const ok = await this.eval<boolean>(`Boolean(${predicateExpr})`);
        if (ok) return;
      } catch {
        // Page may still be navigating.
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
  }

  async click(selector: string): Promise<void> {
    const ok = await this.eval<boolean>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.scrollIntoView({ block: "center" });
      el.click();
      return true;
    })()`);
    if (!ok) throw new Error(`Element not found for click: ${selector}`);
    await new Promise((r) => setTimeout(r, 80));
  }

  async screenshot(destPath: string): Promise<void> {
    const res = await this.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
    });
    const b64 = String(res.data ?? "");
    const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    await Deno.writeFile(destPath, raw);
  }

  clearErrors(): void {
    this.consoleErrors.length = 0;
    this.pageErrors.length = 0;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    try {
      this.proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    await this.proc.status.catch(() => undefined);
    await Deno.remove(this.userDataDir, { recursive: true }).catch(() =>
      undefined
    );
  }
}

async function readDevToolsPort(
  stderr: ReadableStream<Uint8Array>,
  timeoutMs = 12_000,
): Promise<number> {
  const reader = stderr.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = performance.now() + timeoutMs;
  try {
    while (performance.now() < deadline) {
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
      let timer: ReturnType<typeof setTimeout> | undefined;
      // A silently hung Chromium never closes stderr, so a bare
      // `await reader.read()` would ignore the deadline forever.
      const timeout = new Promise<{ timedOut: true }>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout({ timedOut: true }), remaining);
      });
      const read = reader.read().then((result) => ({
        timedOut: false as const,
        result,
      }));
      const outcome = await Promise.race([read, timeout]);
      if (timer !== undefined) clearTimeout(timer);
      if (outcome.timedOut) break;
      const { done, value } = outcome.result;
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {
        // Drain stderr in background so browser never blocks on pipe.
        void (async () => {
          try {
            while (!(await reader.read()).done) {
              // discard
            }
          } catch {
            // ignore
          }
        })();
        return Number(m[1]);
      }
    }
  } catch {
    // ignore
  }
  try {
    await reader.cancel();
  } catch {
    // ignore
  }
  throw new Error(`Chromium did not emit DevTools port. Stderr:\n${buf}`);
}

async function resolvePageWsUrl(port: number): Promise<string> {
  const deadline = performance.now() + 8_000;
  while (performance.now() < deadline) {
    try {
      const remaining = Math.max(
        1,
        Math.min(2_000, deadline - performance.now()),
      );
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(remaining),
      });
      if (resp.ok) {
        const list = (await resp.json()) as Array<{
          type?: string;
          webSocketDebuggerUrl?: string;
        }>;
        const page = list.find(
          (t) => t.type === "page" && t.webSocketDebuggerUrl,
        );
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`No CDP page target found on port ${port}`);
}
