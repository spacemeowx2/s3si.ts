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

/** Keeps a scroll container pinned to the bottom whenever `trigger` changes. */
export function useStickToBottom(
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
