import { assertEquals } from "../../dev_deps.ts";
import { join } from "node:path";
import { LayoutFileCache } from "./layout_cache.ts";
import { defaultOverlayLayout } from "./overlay-layout.ts";

Deno.test("LayoutFileCache serves cached layout without re-reading when mtime+size are unchanged", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const file = join(tmpDir, "overlay-layout.json");
    const layout = defaultOverlayLayout();
    layout.modules.score.x = 42;
    layout.chartStyle = "classic";
    await Deno.writeTextFile(file, JSON.stringify(layout));

    let readCalls = 0;
    let statCalls = 0;
    const cache = new LayoutFileCache(file, {
      stat: (path) => {
        statCalls++;
        return Deno.stat(path);
      },
      readTextFile: (path) => {
        readCalls++;
        return Deno.readTextFile(path);
      },
    });

    const first = await cache.read();
    assertEquals(first?.modules.score.x, 42);
    assertEquals(first?.chartStyle, "classic");
    assertEquals(statCalls, 1);
    assertEquals(readCalls, 1);

    // Subsequent polls with unchanged mtime+size must not open/read the file.
    const second = await cache.read();
    const third = await cache.read();
    assertEquals(second?.modules.score.x, 42);
    assertEquals(third?.chartStyle, "classic");
    assertEquals(statCalls, 3);
    assertEquals(readCalls, 1);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("LayoutFileCache reloads when file content changes and refreshes after writes", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const file = join(tmpDir, "overlay-layout.json");
    const initial = defaultOverlayLayout();
    initial.modules.team.y = 10;
    await Deno.writeTextFile(file, JSON.stringify(initial));

    let readCalls = 0;
    const cache = new LayoutFileCache(file, {
      readTextFile: (path) => {
        readCalls++;
        return Deno.readTextFile(path);
      },
    });

    const first = await cache.read();
    assertEquals(first?.modules.team.y, 10);
    assertEquals(readCalls, 1);

    // Update with different size (and advance mtime explicitly for coarse FS clocks).
    const updated = defaultOverlayLayout();
    updated.modules.team.y = 123;
    updated.postMatchLingerSec = 30;
    await Deno.writeTextFile(file, `${JSON.stringify(updated, null, 2)}\n`);
    const nextTime = new Date(Date.now() + 5000);
    await Deno.utime(file, nextTime, nextTime);

    const second = await cache.read();
    assertEquals(second?.modules.team.y, 123);
    assertEquals(second?.postMatchLingerSec, 30);
    assertEquals(readCalls, 2);

    // After server writes and calls refresh(), the next poll is a stat-only hit.
    const written = defaultOverlayLayout();
    written.modules.chart.scale = 1.5;
    await Deno.writeTextFile(file, `${JSON.stringify(written, null, 2)}\n`);
    const writeTime = new Date(Date.now() + 10000);
    await Deno.utime(file, writeTime, writeTime);
    await cache.refresh(written);

    const third = await cache.read();
    assertEquals(third?.modules.chart.scale, 1.5);
    assertEquals(readCalls, 2);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("LayoutFileCache returns null for truncated, corrupt, or non-object JSON instead of defaults", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const file = join(tmpDir, "overlay-layout.json");
    const cache = new LayoutFileCache(file);

    // Missing file -> null.
    assertEquals(await cache.read(), null);

    // Load a valid layout first.
    const valid = defaultOverlayLayout();
    valid.modules.victims.x = -80;
    await Deno.writeTextFile(file, JSON.stringify(valid));
    const loaded = await cache.read();
    assertEquals(loaded?.modules.victims.x, -80);

    // Overwrite with half-written / corrupt / non-object payloads.
    const badPayloads = [
      "",
      '{"version": 1, "modules": {"score": ',
      "not json at all",
      "null",
      "42",
      "[]",
    ];
    let offsetMs = 5000;
    for (const payload of badPayloads) {
      await Deno.writeTextFile(file, payload);
      const t = new Date(Date.now() + offsetMs);
      offsetMs += 5000;
      await Deno.utime(file, t, t);
      assertEquals(await cache.read(), null);
    }
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("LayoutFileCache returns null on transient read error without clobbering cache", async () => {
  let failRead = true;
  let mtimeMs = 1000;
  let size = 50;
  let body = JSON.stringify({ modules: { score: { x: 77 } } });

  const cache = new LayoutFileCache("/fake/overlay-layout.json", {
    stat: () =>
      Promise.resolve({ isFile: true, mtime: new Date(mtimeMs), size }),
    readTextFile: () => {
      if (failRead) {
        return Promise.reject(
          new Deno.errors.PermissionDenied("Access is denied"),
        );
      }
      return Promise.resolve(body);
    },
  });

  // Transient NTFS lock error returns null.
  assertEquals(await cache.read(), null);

  // Once unlocked, reads and caches.
  failRead = false;
  const first = await cache.read();
  assertEquals(first?.modules.score.x, 77);

  // Subsequent change that races with a lock returns null, then recovers on next poll.
  mtimeMs = 2000;
  size = 55;
  body = JSON.stringify({ modules: { score: { x: 88 } } });
  failRead = true;
  assertEquals(await cache.read(), null);

  failRead = false;
  const recovered = await cache.read();
  assertEquals(recovered?.modules.score.x, 88);
});
