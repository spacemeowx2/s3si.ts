import { assert, assertEquals } from "../dev_deps.ts";

// Run the actual editor preload with a controllable debounce queue. A native
// reset can land between a wheel gesture and the delayed save from that gesture.
async function editor() {
  const source = await Deno.readTextFile(
    new URL("../gui/ui_live.go", import.meta.url),
  );
  const script = /var layoutEditPreload = `([\s\S]*?)`/.exec(source)?.[1];
  assert(script, "missing layout editor preload");
  const timers = new Set<() => void>();
  const saved: number[] = [];
  const page = new EventTarget();
  Object.assign(page, {
    mygo: {
      call(method: string, layout: { scale: number }) {
        assertEquals(method, "LiveLayoutBridge.Save");
        saved.push(layout.scale);
        return Promise.resolve();
      },
    },
  });
  new Function("window", "setTimeout", "clearTimeout", script)(
    page,
    (fn: () => void) => {
      timers.add(fn);
      return fn;
    },
    (fn: () => void) => timers.delete(fn),
  );
  return {
    saved,
    post(type: string, scale: number, immediate = false, source = page) {
      const data = { type, layout: { scale }, immediate };
      page.dispatchEvent(Object.assign(new Event("message"), { source, data }));
    },
    drain() {
      for (const fn of [...timers]) fn();
      page.dispatchEvent(new Event("pagehide"));
    },
  };
}

Deno.test("native reset supersedes a pending wheel save, even on editor close", async () => {
  const e = await editor();
  e.post("s3si-overlay-layout", 1.06);
  e.post("s3si-layout-set", 1);
  e.drain();
  assertEquals(e.saved, []);
  e.post("s3si-overlay-layout", 1.12);
  e.drain();
  assertEquals(e.saved, [1.12]);
});

Deno.test("only this editor may supersede or flush pending changes", async () => {
  const e = await editor();
  const other = new EventTarget();
  e.post("s3si-overlay-layout", 1.06);
  e.post("s3si-layout-set", 1, false, other);
  e.post("s3si-overlay-layout", 2, true, other);
  assertEquals(e.saved, []);
  e.drain();
  assertEquals(e.saved, [1.06]);
  e.post("s3si-overlay-layout", 1.12);
  e.post("s3si-overlay-layout", 1.19, true);
  assertEquals(e.saved, [1.06, 1.19]);
  e.drain();
  assertEquals(e.saved, [1.06, 1.19]);
});
