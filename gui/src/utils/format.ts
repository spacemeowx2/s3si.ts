import { getLanguage, t, tb, uiLocale } from "../i18n";

export function cls(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export function parseTime(iso: string): number | null {
  if (!iso) return null;
  const time = Date.parse(iso);
  return Number.isNaN(time) ? null : time;
}

export function fmtRelative(iso: string, now: number): string {
  const ts = parseTime(iso);
  if (ts === null) return "—";
  const diff = Math.round((now - ts) / 1000);
  if (diff < 15) return t("time.justNow");
  if (diff < 60) return t("time.secondsAgo", { count: diff });
  if (diff < 3600) return t("time.minutesAgo", { count: Math.floor(diff / 60) });
  if (diff < 86400) return t("time.hoursAgo", { count: Math.floor(diff / 3600) });
  if (diff < 86400 * 2) return t("time.yesterdayAt", { time: clock(ts) });
  if (diff < 86400 * 7) return t("time.daysAgo", { count: Math.floor(diff / 86400) });
  return new Date(ts).toLocaleDateString(uiLocale(getLanguage()), {
    month: "numeric",
    day: "numeric",
  });
}

export function fmtClock(iso: string): string {
  const ts = parseTime(iso);
  if (ts === null) return "—";
  return clock(ts);
}

function clock(ts: number): string {
  return new Date(ts).toLocaleTimeString(uiLocale(getLanguage()), {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function fmtDateTime(iso: string): string {
  const ts = parseTime(iso);
  if (ts === null) return "—";
  return new Date(ts).toLocaleString(uiLocale(getLanguage()), {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Long day label used to group battle history (e.g. "1月2日 周二"). */
export function fmtDay(iso: string): string {
  const ts = parseTime(iso);
  if (ts === null) return "—";
  return new Date(ts).toLocaleDateString(uiLocale(getLanguage()), {
    month: "long",
    day: "numeric",
    weekday: "short",
  });
}

export function fmtDuration(seconds: number): string {
  if (seconds <= 0) return t("time.startingSoon");
  const s = Math.floor(seconds % 60);
  const m = Math.floor((seconds / 60) % 60);
  const h = Math.floor(seconds / 3600);
  if (h > 0) return t("time.hoursMinutes", { hours: h, minutes: m });
  if (m > 0) return t("time.minutesSeconds", { minutes: m, seconds: s });
  return t("time.seconds", { seconds: s });
}

export function hashHue(id: string): number {
  let hue = 0;
  for (let i = 0; i < id.length; i++) hue = (hue * 31 + id.charCodeAt(i)) % 360;
  return hue;
}

export function avatarLabel(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const first = Array.from(trimmed)[0] ?? "?";
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}

export function errText(err: unknown): string {
  if (err instanceof Error) return tb(err.message);
  if (typeof err === "string") return tb(err);
  return t("errors.fallback");
}

export function shortVersion(version: string): string {
  if (!version) return "…";
  const match = version.match(/^\d+(?:\.\d+){0,2}/);
  return match ? match[0] : version.slice(0, 14);
}

export function maskKey(key: string): string {
  if (key.length <= 8) return t("overview.maskFilled");
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

/** True on macOS, where the primary modifier renders as ⌘. */
export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad/i.test(`${navigator.platform} ${navigator.userAgent}`);
}

/**
 * Human-readable shortcut for the current platform. Pass the key part only:
 * `modLabel("K")` renders "⌘K" or "Ctrl+K".
 */
export function modLabel(key: string): string {
  return isMacPlatform() ? `⌘${key}` : `Ctrl+${key}`;
}
