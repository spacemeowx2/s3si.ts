import { t, tb, type TKey } from "../i18n";
import type { LiveHealth } from "../mygo";
import type { Status } from "../profiles/model";

/** Human-readable label for a LiveManager lifecycle state. */
export function liveStateLabel(state: string): string {
  switch (state) {
    case "preparing":
      return t("live.state.preparing");
    case "starting":
      return t("live.state.starting");
    case "running":
      return t("live.state.running");
    case "reconnecting":
      return t("live.state.reconnecting");
    case "error":
      return t("live.state.error");
    default:
      return t("live.state.stopped");
  }
}

/** Status-dot tone for a LiveManager lifecycle state. */
export function liveTone(state: string): Status["tone"] {
  switch (state) {
    case "running":
      return "ok";
    case "preparing":
    case "starting":
      return "run";
    case "reconnecting":
      return "warn";
    case "error":
      return "error";
    default:
      return "idle";
  }
}

/** Compact h:mm:ss duration for the live overlay uptime. */
export function fmtLiveDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const s = Math.floor(seconds % 60);
  const m = Math.floor((seconds / 60) % 60);
  const h = Math.floor(seconds / 3600);
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return h > 0 ? `${h}:${mm}:${String(s).padStart(2, "0")}` : `${mm}:${String(s).padStart(2, "0")}`;
}

/** Bytes as MB/KB for dependency and download labels. */
export function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

/** Last path segment of a Windows or POSIX source path. */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

/**
 * Game UI languages the OCR head can parse. `auto` (the default) detects the
 * kill-feed grammar from the first readable rows instead of forcing Chinese.
 */
export const GAME_UI_LANG_OPTIONS: Array<{ value: string; labelKey: TKey }> = [
  { value: "auto", labelKey: "live.config.uiLangAuto" },
  { value: "zh-Hans", labelKey: "live.config.uiLangZhHans" },
  { value: "zh-Hant", labelKey: "live.config.uiLangZhHant" },
  { value: "ja", labelKey: "live.config.uiLangJa" },
  { value: "en", labelKey: "live.config.uiLangEn" },
];

export interface LiveHealthPill {
  tone: Status["tone"];
  label: string;
  /** Full lag / rate / frame-time summary for the pill's tooltip. */
  detail: string;
}

/** Lag label: real seconds when the picture trails, real rate otherwise. */
function laggingLabel(health: LiveHealth): string {
  const seconds = (Math.max(0, health.lagMs) / 1000).toFixed(1);
  if (
    health.reason === "lag" ||
    health.lagMs >= 1000 ||
    !(health.fpsActual > 0)
  ) {
    return t("live.health.lagging", { seconds });
  }
  return t("live.health.slow", {
    fps: health.fpsActual.toFixed(1),
    target: String(health.targetFps),
  });
}

/**
 * The "running smoothly" pill. It must never claim smooth while the analysis
 * trails the game, ffmpeg drops frames upstream, or not one frame has been
 * analysed yet, so the server verdict (`/healthz.health`) wins; the old
 * queue/drop heuristic only covers servers that do not report one.
 */
export function liveHealthPill(
  health: LiveHealth | null,
  running: boolean,
  state: string,
): LiveHealthPill {
  if (!running) {
    return { tone: "idle", label: t("live.health.idle"), detail: "" };
  }
  if (health?.error) {
    return { tone: "warn", label: tb(health.error), detail: "" };
  }
  if (!health) {
    return {
      tone: state === "reconnecting" ? "warn" : "run",
      label: liveStateLabel(state),
      detail: "",
    };
  }
  const captureDetail = health.captureDroppedFrames > 0
    ? t("live.health.detailCapture", {
      total: String(health.captureDroppedFrames),
      recent: String(health.captureDropsRecent),
    })
    : "";
  const detail = health.status
    ? [
      t("live.health.detail", {
        lag: (Math.max(0, health.lagMs) / 1000).toFixed(1),
        fps: health.fpsActual.toFixed(1),
        target: String(health.targetFps),
        process: String(Math.round(health.processMs)),
      }),
      captureDetail,
    ].filter(Boolean).join(" · ")
    : captureDetail;
  switch (health.status) {
    case "waiting":
      // Server is up, no frame analysed yet: blue "waiting", never green.
      return {
        tone: "run",
        label: t("live.health.waiting"),
        detail: captureDetail,
      };
    case "lagging":
      if (health.reason === "stall") {
        return {
          tone: "warn",
          label: t("live.health.stalled", {
            seconds: (Math.max(0, health.lastFrameAgeMs) / 1000).toFixed(1),
          }),
          detail,
        };
      }
      return { tone: "warn", label: laggingLabel(health), detail };
    case "dropping":
      return {
        tone: "warn",
        label: health.reason === "capture"
          ? t("live.health.captureDropped", {
            count: health.captureDropsRecent,
          })
          : t("live.health.dropped", { count: health.droppedFrames }),
        detail,
      };
    case "smooth":
      return { tone: "ok", label: t("live.health.smooth"), detail };
  }
  // Older live servers: no verdict, so keep the previous behavior.
  if (health.queueMs > 300) {
    return {
      tone: "warn",
      label: t("live.health.buffering", {
        seconds: (health.queueMs / 1000).toFixed(1),
      }),
      detail,
    };
  }
  if (health.droppedFrames > 0) {
    return {
      tone: "warn",
      label: t("live.health.dropped", { count: health.droppedFrames }),
      detail,
    };
  }
  return { tone: "ok", label: t("live.health.smooth"), detail };
}
