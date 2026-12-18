// Desktop-only, one fresh classifier input per explicit request. No rolling
// buffer, captured files, browser origins, or images in diagnostics.
import { type CameraFrame, CTX_H, CTX_W } from "./camera.ts";
import { isLoopbackHost, tokenMatches } from "./companion.ts";
import type { PipelineState } from "./pipeline.ts";

export class InputPreview {
  #pending?: (reply: Response) => void;
  #pixels?: Uint8Array<ArrayBuffer>;

  constructor(private readonly key: string) {}

  accepts(req: Request, peer: string, method: "GET" | "POST"): boolean {
    return !!this.key && !!peer && isLoopbackHost(peer) &&
      req.method === method && !req.headers.has("origin") &&
      tokenMatches(req.headers.get("x-s3si-input"), this.key);
  }

  request(req: Request, peer: string, timeoutMs = 1800): Promise<Response> {
    if (!this.accepts(req, peer, "GET")) {
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    if (this.#pending) {
      return Promise.resolve(new Response(null, { status: 409 }));
    }
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.#pending?.(new Response(null, { status: 503 })),
        timeoutMs,
      );
      this.#pending = (response) => {
        clearTimeout(timer);
        this.#pending = undefined;
        this.#pixels = undefined;
        resolve(response);
      };
    });
  }

  capture(frame: Pick<CameraFrame, "context">) {
    if (this.#pending) this.#pixels = new Uint8Array(frame.context);
  }

  // Publish only after OCR, so the box corresponds to the sampled frame.
  publish(state: Pick<PipelineState, "timer_box">) {
    const image = this.#pixels;
    if (!image || !this.#pending) return;
    const box = state.timer_box;
    if (box) {
      const left = Math.floor(box.x1 * CTX_W / 1920);
      const right = Math.min(CTX_W - 1, Math.ceil(box.x2 * CTX_W / 1920));
      const top = Math.floor(box.y1 * CTX_H / 1080);
      const bottom = Math.min(CTX_H - 1, Math.ceil(box.y2 * CTX_H / 1080));
      for (let y = top; y <= bottom; y++) {
        for (let x = left; x <= right; x++) {
          if (x === left || x === right || y === top || y === bottom) {
            image.set([0, 223, 255], (y * CTX_W + x) * 3);
          }
        }
      }
    }
    this.#pending(
      new Response(image, {
        headers: {
          "cache-control": "no-store",
          "content-type": "application/octet-stream",
        },
      }),
    );
  }
}

export function entryDiagnostics(
  s: Pick<
    PipelineState,
    | "context"
    | "confidence"
    | "hmm"
    | "entry_state"
    | "entry_suppressed"
    | "timer"
    | "timer_source"
    | "timer_valid"
    | "timer_confidence"
    | "signals"
  >,
) {
  return [
    "scene=" + (s.context ?? "unknown"),
    "confidence=" + (s.confidence ?? 0).toFixed(2),
    "hud=" + (s.signals?.hud ?? "unknown"),
    "timer=" + (s.timer ?? "-"),
    "timer_valid=" + !!s.timer_valid,
    "timer_confidence=" + (s.timer_confidence ?? 0).toFixed(2),
    "timer_crop=" + (s.timer_source ?? "-"),
    "entry=" + (s.entry_state ?? "-"),
    "suppressed=" + !!s.entry_suppressed,
    "hmm=" + (s.hmm ?? "-"),
  ].join(" ");
}
