import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { GoEvent } from "mygo-runtime";
import { type NavMemory, writeNav } from "../utils/store";

// Vetted React effect primitives for the MyGo renderer.
//
// Product code never calls useEffect directly. Every hook here owns a single
// narrow side effect and returns a deterministic cleanup (timers, listeners,
// subscriptions, and async requests are always torn down).

/** Runs `handler` whenever `key` is pressed while the window is focused. */
export function useWindowKey(key: string, handler: (event: KeyboardEvent) => void): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === key) handlerRef.current(event);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [key]);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

/**
 * Binds a global keyboard shortcut such as `mod+k`, `mod+shift+n`, `?` or
 * `escape`. `mod` maps to ⌘ on macOS and Ctrl elsewhere. Plain-key shortcuts
 * stay dormant while the user types so they never steal keystrokes from a
 * field; modifier combinations keep working everywhere (handlers that should
 * not fire in text fields check the event target themselves).
 */
export function useHotkey(
  spec: string,
  handler: (event: KeyboardEvent) => void,
  options: { allowInEditable?: boolean } = {},
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const allowRef = useRef(options.allowInEditable === true);
  allowRef.current = options.allowInEditable === true;

  useEffect(() => {
    const parts = spec.toLowerCase().split("+");
    const key = parts.pop() ?? "";
    const wantsMod = parts.includes("mod");
    const wantsShift = parts.includes("shift");
    const wantsAlt = parts.includes("alt");

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      if (event.key.toLowerCase() !== key) return;
      const hasMod = event.metaKey || event.ctrlKey;
      if (wantsMod !== hasMod) return;
      if (wantsAlt !== event.altKey) return;
      // "?" already implies Shift on most layouts, so only enforce Shift for
      // shortcuts that spell it out explicitly.
      if (key !== "?" && wantsShift !== event.shiftKey) return;
      if (!allowRef.current && !hasMod && isEditableTarget(event.target)) return;
      event.preventDefault();
      handlerRef.current(event);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [spec]);
}

/**
 * Keeps Tab focus inside `ref` while `active`, and returns focus to the
 * element that opened the surface on cleanup. Dialogs and the command palette
 * would otherwise leak focus into the page behind them.
 */
export function useFocusTrap(ref: RefObject<HTMLElement | null>, active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const node = ref.current;
    if (!node) return;

    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const selector = [
      "a[href]",
      "button:not([disabled])",
      "input:not([disabled])",
      "select:not([disabled])",
      "textarea:not([disabled])",
      "[tabindex]:not([tabindex='-1'])",
    ].join(",");
    const focusables = () =>
      Array.from(node.querySelectorAll<HTMLElement>(selector)).filter(
        (element) => element.getClientRects().length > 0,
      );

    if (!node.contains(document.activeElement)) {
      const first = focusables()[0];
      if (first) first.focus();
      else {
        node.tabIndex = -1;
        node.focus();
      }
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    node.addEventListener("keydown", onKeyDown);
    return () => {
      node.removeEventListener("keydown", onKeyDown);
      previous?.focus();
    };
  }, [ref, active]);
}

/** Remembers the last workspace/tab/profile without adding effects to callers. */
export function usePersistedNav(nav: NavMemory): void {
  const { view, tab, profileId } = nav;
  useEffect(() => {
    writeNav({ view, tab, profileId });
  }, [view, tab, profileId]);
}

/** Toggles a class on `document.body` while `enabled` is true. */
export function useBodyClass(className: string, enabled: boolean): void {
  useEffect(() => {
    const { body } = document;
    body.classList.toggle(className, enabled);
    return () => {
      body.classList.remove(className);
    };
  }, [className, enabled]);
}

/** Subscribes to `window` messages with the latest handler and always unsubscribes. */
export function useWindowMessage(handler: (event: MessageEvent) => void): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    const listener = (event: MessageEvent) => handlerRef.current(event);
    window.addEventListener("message", listener);
    return () => {
      window.removeEventListener("message", listener);
    };
  }, []);
}

/** Subscribes to a MyGo event with the latest handler and always unsubscribes. */
export function useMyGoEvent<T>(event: GoEvent<T>, handler: (value: T) => void): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    const unsubscribe = event.on((value) => handlerRef.current(value));
    return () => {
      unsubscribe();
    };
  }, [event]);
}

/** Calls `callback` every `delayMs` while mounted. */
export function useInterval(callback: () => void, delayMs: number): void {
  const callbackRef = useRef(callback);
  callbackRef.current = callback;

  useEffect(() => {
    const timer = window.setInterval(() => callbackRef.current(), delayMs);
    return () => {
      window.clearInterval(timer);
    };
  }, [delayMs]);
}

/** Runs a one-shot task after mount and aborts its signal on unmount. */
export function useMountTask(task: (signal: AbortSignal) => void | Promise<void>): void {
  const taskRef = useRef(task);
  taskRef.current = task;

  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve(taskRef.current(controller.signal)).catch(() => undefined);
    return () => {
      controller.abort();
    };
  }, []);
}

/**
 * Loads a value for `key`, resetting to `fallback` immediately and ignoring
 * stale responses when the key changes or the component unmounts.
 */
export function useAsyncValue<T>(
  key: string | null | undefined,
  fetcher: (key: string) => Promise<T>,
  fallback: T,
): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(fallback);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;

  useEffect(() => {
    if (key == null) {
      setValue(fallbackRef.current);
      return;
    }
    let active = true;
    setValue(fallbackRef.current);
    void fetcherRef.current(key).then(
      (next) => {
        if (active) setValue(next);
      },
      () => {
        if (active) setValue(fallbackRef.current);
      },
    );
    return () => {
      active = false;
    };
  }, [key]);

  return [value, setValue];
}

export interface AsyncResource<T> {
  value: T | null;
  loading: boolean;
  error: unknown;
  refresh: () => void;
}

/**
 * Loads an async resource for `key`, exposing loading/error state and a stable
 * refresh callback. Unlike useAsyncValue this distinguishes "not loaded yet"
 * from "loaded and empty", which user-facing history surfaces need.
 */
export function useAsyncResource<T>(
  key: string | null,
  fetcher: (key: string) => Promise<T>,
): AsyncResource<T> {
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<{ value: T | null; loading: boolean; error: unknown }>({
    value: null,
    loading: key !== null,
    error: null,
  });

  useEffect(() => {
    if (key === null) {
      setState({ value: null, loading: false, error: null });
      return;
    }
    let active = true;
    setState({ value: null, loading: true, error: null });
    void fetcherRef.current(key).then(
      (value) => {
        if (active) setState({ value, loading: false, error: null });
      },
      (error) => {
        if (active) setState({ value: null, loading: false, error });
      },
    );
    return () => {
      active = false;
    };
  }, [key, version]);

  const refresh = useCallback(() => setVersion((current) => current + 1), []);
  return { value: state.value, loading: state.loading, error: state.error, refresh };
}

/** Keeps a scroll container pinned to the bottom whenever `trigger` changes. */export function useStickToBottom(
  ref: RefObject<HTMLElement | null>,
  enabled: boolean,
  trigger: unknown,
): void {
  useEffect(() => {
    if (!enabled) return;
    const element = ref.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [ref, enabled, trigger]);
}

/** Fires `onFire` once after `delayMs` while `active`, cancelling on cleanup. */
export function useTimedCallback(
  active: boolean,
  delayMs: number,
  onFire: () => void,
): void {
  const onFireRef = useRef(onFire);
  onFireRef.current = onFire;

  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => onFireRef.current(), delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [active, delayMs]);
}

export interface DebouncedTask<T> {
  /** Replaces any pending call and schedules `task(value)` after the delay. */
  schedule: (value: T) => void;
  /** Cancels a pending call; safe to call at any time. */
  cancel: () => void;
}

/**
 * Debounces work triggered by event handlers (never render), cleaning up the
 * pending timer on unmount. Use this instead of a settings-sync useEffect.
 */
export function useDebouncedTask<T>(
  delayMs: number,
  task: (value: T) => void | Promise<void>,
): DebouncedTask<T> {
  const taskRef = useRef(task);
  taskRef.current = task;
  const timerRef = useRef<number | null>(null);

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => cancel, [cancel]);

  const schedule = useCallback(
    (value: T) => {
      cancel();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void Promise.resolve(taskRef.current(value)).catch(() => undefined);
      }, delayMs);
    },
    [cancel, delayMs],
  );

  return { schedule, cancel };
}
