import type { ProfileInput, ProfileView } from "../mygo";
import type { TKey } from "../i18n";
import { t, tb } from "../i18n";

export type Tab = "overview" | "battles" | "settings";

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  kind: "success" | "error" | "info";
  message: string;
  /** Optional inline recovery, e.g. "Undo". */
  action?: ToastAction;
}

export interface Status {
  tone: "ok" | "error" | "run" | "warn" | "idle";
  label: string;
  detail: string;
}

export const EXPORTERS: Record<string, { labelKey: TKey; hintKey: TKey }> = {
  "stat.ink": { labelKey: "exporter.statInk.label", hintKey: "exporter.statInk.hint" },
  splashcat: { labelKey: "exporter.splashcat.label", hintKey: "exporter.splashcat.hint" },
  file: { labelKey: "exporter.file.label", hintKey: "exporter.file.hint" },
};

export const ALL_EXPORTERS = ["stat.ink", "splashcat", "file"];

export const LANGS: ReadonlyArray<readonly [string, string]> = [
  ["zh-CN", "简体中文"],
  ["zh-TW", "繁體中文"],
  ["ja-JP", "日本語"],
  ["en-US", "English"],
  ["ko-KR", "한국어"],
];

export function profileStatus(profile: ProfileView): Status {
  if (profile.running) {
    return {
      tone: "run",
      label: t("status.uploading.label"),
      detail: t("status.uploading.detail"),
    };
  }
  if (!profile.enabled) {
    return {
      tone: "idle",
      label: t("status.paused.label"),
      detail: t("status.paused.detail"),
    };
  }
  if (!profile.hasGToken && !profile.hasSessionToken) {
    return {
      tone: "warn",
      label: t("status.notLoggedIn.label"),
      detail: t("status.notLoggedIn.detail"),
    };
  }
  if (!profile.hasGToken) {
    return {
      tone: "warn",
      label: t("status.waitingToken.label"),
      detail: t("status.waitingToken.detail"),
    };
  }
  if (profile.setupError) {
    return { tone: "warn", label: t("status.waitingSetup.label"), detail: tb(profile.setupError) };
  }
  if (profile.lastError) {
    return { tone: "error", label: t("status.lastFailed.label"), detail: tb(profile.lastError) };
  }
  if (profile.lastSuccessAt) {
    return { tone: "ok", label: t("status.ok.label"), detail: t("status.ok.detail") };
  }
  return { tone: "idle", label: t("status.ready.label"), detail: t("status.ready.detail") };
}

/** Builds a full ProfileInput from a view so focused actions can save one field. */
export function toProfileInput(
  profile: ProfileView,
  overrides: Partial<ProfileInput> = {},
): ProfileInput {
  return {
    id: profile.id,
    name: profile.name,
    enabled: profile.enabled,
    intervalMinutes: profile.intervalMinutes,
    exporters: profile.exporters.slice(),
    userLang: profile.userLang || "zh-CN",
    nxapiClientId: profile.nxapiClientId || "",
    statInkApiKey: profile.statInkApiKey || "",
    splashcatApiKey: profile.splashcatApiKey || "",
    tokenFile: profile.tokenFile || "",
    fileExportPath: profile.fileExportPath || "./export",
    cacheDir: profile.cacheDir || "./cache",
    ...overrides,
  };
}
