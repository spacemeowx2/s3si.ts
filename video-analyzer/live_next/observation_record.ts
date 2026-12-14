/**
 * `FrameObservation` recording: the write side of the kernel seam.
 *
 * This file lives *outside* `kernel/` on purpose.  The kernel must stay pure
 * (no `Deno.open`, no `CompressionStream`), so the only I/O in the seam is this
 * small writer and the replay reader.  `verify/live-next-lint.ts` enforces the
 * direction: `kernel/` may never import this module.
 *
 * The format is JSONL, optionally gzip.  One line per frame keeps a 13-disc
 * corpus appendable and `zcat | head` friendly; gzip takes a 30-minute
 * recording to a few MB.  Recording is best-effort: a broken recorder logs once
 * and the live pipeline keeps running, because losing diagnostics must never
 * lose a match.
 */

import {
  encodeFrameObservation,
  encodeObservationHeader,
  type FrameObservation,
  type ObservationHeader,
} from "./kernel/observation.ts";

export interface ObservationRecorder {
  readonly path: string;
  /** Append one frame.  Never throws: a recorder failure disables itself. */
  write(observation: FrameObservation): Promise<void>;
  /** Flush and close.  Safe to call twice. */
  close(): Promise<void>;
  /** Frames written so far (excluding failures). */
  readonly frames: number;
}

type RecorderOptions = {
  log?: (line: string) => void;
  /** First JSONL line pinning the model + sensor identity of this stream. */
  header?: ObservationHeader;
};

/**
 * Open `path` for recording.
 *
 * `.gz` (or `.jsonl.gz`) uses `CompressionStream("gzip")`; anything else is
 * plain JSONL.  The file is truncated: a recording is a fresh artifact, not an
 * append log, so a rerun cannot silently concatenate two streams at different
 * `frame.t` origins.
 */
export async function createObservationRecorder(
  path: string,
  options: RecorderOptions = {},
): Promise<ObservationRecorder> {
  const log = options.log ?? (() => undefined);
  const encoder = new TextEncoder();
  const file = await Deno.open(path, {
    create: true,
    write: true,
    truncate: true,
  });
  const gzip = /\.gz$/i.test(path);
  let writeChunk: ((bytes: Uint8Array) => Promise<void>) | null = null;
  let closeSink: (() => Promise<void>) | null = null;
  if (gzip) {
    const stream = new CompressionStream("gzip");
    const writer = stream.writable.getWriter();
    writeChunk = async (bytes) => {
      await writer.write(bytes as unknown as BufferSource);
    };
    const pump = stream.readable.pipeTo(file.writable);
    closeSink = async () => {
      await writer.close();
      await pump;
    };
  } else {
    const writer = file.writable.getWriter();
    writeChunk = async (bytes) => {
      await writer.write(bytes);
    };
    closeSink = () => writer.close();
  }
  let frames = 0;
  let closed = false;
  let broken = false;

  const fail = (error: unknown) => {
    if (broken) return;
    broken = true;
    log(
      `observation recording disabled: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  };

  if (options.header) {
    try {
      await writeChunk?.(
        encoder.encode(encodeObservationHeader(options.header) + "\n"),
      );
    } catch (error) {
      fail(error);
    }
  }

  return {
    path,
    get frames() {
      return frames;
    },
    async write(observation: FrameObservation): Promise<void> {
      if (closed || broken || !writeChunk) return;
      try {
        await writeChunk(
          encoder.encode(encodeFrameObservation(observation) + "\n"),
        );
        frames++;
      } catch (error) {
        fail(error);
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        await closeSink?.();
      } catch (error) {
        fail(error);
      }
    },
  };
}

/** Read a gzip JSONL file into memory.  Used by tests and the replay CLI. */
export async function readGzipText(path: string): Promise<string> {
  const bytes = await Deno.readFile(path);
  const stream = new Blob([bytes]).stream().pipeThrough(
    new DecompressionStream("gzip"),
  );
  return await new Response(stream).text();
}

/** True when `bytes` starts with the RFC 1952 gzip magic. */
export function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}
