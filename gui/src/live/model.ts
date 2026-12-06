import { t } from "../i18n";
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
