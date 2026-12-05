import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  S3SI,
  events,
  type AppInfo,
  type LiveInfo,
  type LiveSettings,
  type LiveSource,
  type LiveStatus,
  type LogEntry,
  type LoginUpdate,
  type ProfileInput,
  type ProfileView,
  type RuntimeView,
  type UpdateInfo,
} from "./mygo";
import appIcon from "./assets/app-icon.png";
import {
  getLanguage,
  isLanguage,
  isLanguagePreference,
  LANGUAGES,
  type LanguagePreference,
  setLanguage,
  t,
  tb,
  tp,
  uiLocale,
  useI18n,
  type TKey,
} from "./i18n";

// ---------------------------------------------------------------- utilities

function cls(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

function parseTime(iso: string): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

function fmtRelative(iso: string, now: number): string {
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

function fmtClock(iso: string): string {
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

function fmtDateTime(iso: string): string {
  const ts = parseTime(iso);
  if (ts === null) return "—";
  return new Date(ts).toLocaleString(uiLocale(getLanguage()), {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtDuration(seconds: number): string {
  if (seconds <= 0) return t("time.startingSoon");
  const s = Math.floor(seconds % 60);
  const m = Math.floor((seconds / 60) % 60);
  const h = Math.floor(seconds / 3600);
  if (h > 0) return t("time.hoursMinutes", { hours: h, minutes: m });
  if (m > 0) return t("time.minutesSeconds", { minutes: m, seconds: s });
  return t("time.seconds", { seconds: s });
}

function hashHue(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 360;
  return h;
}

function avatarLabel(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const first = Array.from(trimmed)[0] ?? "?";
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}

function errText(err: unknown): string {
  if (err instanceof Error) return tb(err.message);
  if (typeof err === "string") return tb(err);
  return t("errors.fallback");
}

function shortVersion(v: string): string {
  if (!v) return "…";
  const match = v.match(/^\d+(?:\.\d+){0,2}/);
  return match ? match[0] : v.slice(0, 14);
}

function liveStateLabel(state: string): string {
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

function liveTone(state: string): Status["tone"] {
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

function fmtLiveDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const s = Math.floor(seconds % 60);
  const m = Math.floor((seconds / 60) % 60);
  const h = Math.floor(seconds / 3600);
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return h > 0 ? `${h}:${mm}:${String(s).padStart(2, "0")}` : `${mm}:${String(s).padStart(2, "0")}`;
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

const EXPORTERS: Record<string, { labelKey: TKey; hintKey: TKey }> = {
  "stat.ink": { labelKey: "exporter.statInk.label", hintKey: "exporter.statInk.hint" },
  splashcat: { labelKey: "exporter.splashcat.label", hintKey: "exporter.splashcat.hint" },
  file: { labelKey: "exporter.file.label", hintKey: "exporter.file.hint" },
};

const ALL_EXPORTERS = ["stat.ink", "splashcat", "file"];

const LOGIN_MODES: Array<{ value: string; labelKey: TKey; hintKey: TKey }> = [
  { value: "external", labelKey: "loginMode.external.label", hintKey: "loginMode.external.hint" },
  { value: "embedded", labelKey: "loginMode.embedded.label", hintKey: "loginMode.embedded.hint" },
];

const LANGS = [
  ["zh-CN", "简体中文"],
  ["zh-TW", "繁體中文"],
  ["ja-JP", "日本語"],
  ["en-US", "English"],
  ["ko-KR", "한국어"],
];

type Tab = "overview" | "settings" | "logs";

interface Toast {
  id: number;
  kind: "success" | "error" | "info";
  message: string;
}

interface Status {
  tone: "ok" | "error" | "run" | "warn" | "idle";
  label: string;
  detail: string;
}

function profileStatus(p: ProfileView): Status {
  if (p.running) {
    return {
      tone: "run",
      label: t("status.uploading.label"),
      detail: t("status.uploading.detail"),
    };
  }
  if (!p.enabled) {
    return {
      tone: "idle",
      label: t("status.paused.label"),
      detail: t("status.paused.detail"),
    };
  }
  if (!p.hasGToken && !p.hasSessionToken) {
    return {
      tone: "warn",
      label: t("status.notLoggedIn.label"),
      detail: t("status.notLoggedIn.detail"),
    };
  }
  if (!p.hasGToken) {
    return {
      tone: "warn",
      label: t("status.waitingToken.label"),
      detail: t("status.waitingToken.detail"),
    };
  }
  if (p.setupError) {
    return { tone: "warn", label: t("status.waitingSetup.label"), detail: tb(p.setupError) };
  }
  if (p.lastError) {
    return { tone: "error", label: t("status.lastFailed.label"), detail: tb(p.lastError) };
  }
  if (p.lastSuccessAt) {
    return { tone: "ok", label: t("status.ok.label"), detail: t("status.ok.detail") };
  }
  return { tone: "idle", label: t("status.ready.label"), detail: t("status.ready.detail") };
}

// ---------------------------------------------------------------- icons

type IconName =
  | "plus"
  | "upload"
  | "login"
  | "external"
  | "settings"
  | "trash"
  | "folder"
  | "refresh"
  | "check"
  | "alert"
  | "x"
  | "chevron"
  | "terminal"
  | "shield"
  | "download"
  | "pause"
  | "play"
  | "info"
  | "copy"
  | "broadcast";

const ICON_PATHS: Record<IconName, ReactNode> = {
  plus: <path d="M12 5v14M5 12h14" />,
  upload: (
    <>
      <path d="M12 16V4" />
      <path d="m6.5 9.5 5.5-5.5 5.5 5.5" />
      <path d="M4 16v2.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V16" />
    </>
  ),
  login: (
    <>
      <path d="M14 4h4.5A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5H14" />
      <path d="M10 8l4 4-4 4" />
      <path d="M14 12H4" />
    </>
  ),
  external: (
    <>
      <path d="M13 5h6v6" />
      <path d="m19 5-8 8" />
      <path d="M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.6 1.6 0 0 0 .32 1.77l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.6 1.6 0 0 0-1.77-.32 1.6 1.6 0 0 0-.97 1.47V21a2 2 0 1 1-4 0v-.09a1.6 1.6 0 0 0-1.05-1.47 1.6 1.6 0 0 0-1.77.32l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.6 1.6 0 0 0 .32-1.77 1.6 1.6 0 0 0-1.47-.97H3a2 2 0 1 1 0-4h.09a1.6 1.6 0 0 0 1.47-1.05 1.6 1.6 0 0 0-.32-1.77l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.6 1.6 0 0 0 1.77.32H9a1.6 1.6 0 0 0 .97-1.47V3a2 2 0 1 1 4 0v.09a1.6 1.6 0 0 0 .97 1.47 1.6 1.6 0 0 0 1.77-.32l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.6 1.6 0 0 0-.32 1.77V9a1.6 1.6 0 0 0 1.47.97H21a2 2 0 1 1 0 4h-.09a1.6 1.6 0 0 0-1.47.97Z" />
    </>
  ),
  trash: (
    <>
      <path d="M4 7h16" />
      <path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7" />
      <path d="M6.5 7l.8 12A1.5 1.5 0 0 0 8.8 20h6.4a1.5 1.5 0 0 0 1.5-1.4l.8-11.6" />
      <path d="M10 11v5M14 11v5" />
    </>
  ),
  folder: (
    <path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5Z" />
  ),
  refresh: (
    <>
      <path d="M20 11a8 8 0 1 0-2.3 5.7" />
      <path d="M20 5v6h-6" />
    </>
  ),
  check: <path d="m5 12.5 4.5 4.5L19 7" />,
  alert: (
    <>
      <path d="M12 4.5 21 20H3Z" />
      <path d="M12 10v4.5M12 17.4v.1" />
    </>
  ),
  x: <path d="M6 6l12 12M18 6 6 18" />,
  chevron: <path d="m9 5 7 7-7 7" />,
  terminal: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m7 9 3 3-3 3M12.5 15H17" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3.5 19.5 6v6c0 4.4-3.2 7.5-7.5 9-4.3-1.5-7.5-4.6-7.5-9V6Z" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
  download: (
    <>
      <path d="M12 4v12" />
      <path d="m6.5 10.5 5.5 5.5 5.5-5.5" />
      <path d="M4 19h16" />
    </>
  ),
  pause: (
    <>
      <path d="M9 5v14M15 5v14" />
    </>
  ),
  play: <path d="M8 5.5v13l10-6.5Z" />,
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5.5M12 7.8v.1" />
    </>
  ),
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M15 5.5A1.5 1.5 0 0 0 13.5 4h-8A1.5 1.5 0 0 0 4 5.5v8A1.5 1.5 0 0 0 5.5 15" />
    </>
  ),
  broadcast: (
    <>
      <circle cx="12" cy="12" r="2.2" />
      <path d="M7.8 8a5.8 5.8 0 0 0 0 8M16.2 16a5.8 5.8 0 0 0 0-8" />
      <path d="M4.8 5a10.2 10.2 0 0 0 0 14M19.2 19a10.2 10.2 0 0 0 0-14" />
    </>
  ),
};

function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICON_PATHS[name]}
    </svg>
  );
}

// ---------------------------------------------------------------- small UI

function Avatar({ id, name, size = "md" }: { id: string; name: string; size?: "sm" | "md" | "lg" }) {
  const hue = hashHue(id);
  const style = {
    background: `linear-gradient(145deg, hsl(${hue} 85% 68%), hsl(${(hue + 48) % 360} 85% 58%))`,
  };
  return (
    <span className={cls("avatar", `avatar-${size}`)} style={style} aria-hidden="true">
      {avatarLabel(name)}
    </span>
  );
}

function StatusDot({ tone }: { tone: Status["tone"] }) {
  return <span className={cls("status-dot", `tone-${tone}`)} aria-hidden="true" />;
}

function Spinner({ size = 16 }: { size?: number }) {
  return <span className="spinner" style={{ width: size, height: size }} aria-hidden="true" />;
}

function Toggle({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={cls("toggle", checked && "on")}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="toggle-knob" />
    </button>
  );
}

function Modal({
  title,
  subtitle,
  children,
  onClose,
  wide,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={cls("modal", wide && "modal-wide")} role="dialog" aria-modal="true">
        <header className="modal-head">
          <div>
            <h2>{title}</h2>
            {subtitle ? <p>{subtitle}</p> : null}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={t("common.close")}>
            <Icon name="x" />
          </button>
        </header>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- settings form

function ProfileSettings({
  profile,
  onSaved,
  onError,
  notify,
}: {
  profile: ProfileView;
  onSaved: (p: ProfileView) => void;
  onError: (message: string) => void;
  notify: (kind: Toast["kind"], message: string) => void;
}) {
  const [form, setForm] = useState<ProfileInput>(() => ({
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
    fileExportPath: profile.fileExportPath || "",
    cacheDir: profile.cacheDir || "",
  }));
  const [busy, setBusy] = useState(false);
  const [showKeys, setShowKeys] = useState(false);

  const set = <K extends keyof ProfileInput>(key: K, value: ProfileInput[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
  };

  const toggleExporter = (name: string) => {
    setForm((f) => {
      const has = f.exporters.includes(name);
      // Splashcat only accepts en-US gear and ability names.
      const userLang = name === "splashcat" && !has ? "en-US" : f.userLang;
      return {
        ...f,
        userLang,
        exporters: has ? f.exporters.filter((e) => e !== name) : [...f.exporters, name],
      };
    });
  };

  const openKeyPage = (url: string, host: string) => {
    void S3SI.openURL(url).catch((err) =>
      notify("error", t("errors.openHost", { host, error: errText(err) })),
    );
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!form.name.trim()) {
      onError(t("validation.nameRequired"));
      return;
    }
    if (form.exporters.length === 0) {
      onError(t("validation.atLeastOneExporter"));
      return;
    }
    setBusy(true);
    try {
      const saved = await S3SI.saveProfile(form);
      onSaved(saved);
      notify("success", t("settings.saved"));
    } catch (err) {
      onError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="settings" onSubmit={submit}>
      <section className="card form-card">
        <h3>{t("settings.basic")}</h3>
        <div className="form-grid">
          <label className="field">
            <span>{t("settings.name")}</span>
            <input
              type="text"
              value={form.name}
              onChange={(e) => set("name", e.target.value)}
              placeholder={t("settings.namePlaceholder")}
              maxLength={60}
            />
          </label>
          <label className="field">
            <span>{t("settings.uploadInterval")}</span>
            <div className="input-suffix">
              <input
                type="number"
                min={1}
                max={1440}
                value={form.intervalMinutes}
                onChange={(e) => set("intervalMinutes", Number(e.target.value) || 1)}
              />
              <em>{t("settings.minutesUnit")}</em>
            </div>
          </label>
          <div className="field">
            <span>{t("settings.autoUpload")}</span>
            <div className="switch-row">
              <Toggle
                checked={form.enabled}
                onChange={(v) => set("enabled", v)}
                label={t("settings.autoUpload")}
              />
              <small>{form.enabled ? t("settings.autoUploadOn") : t("settings.autoUploadOff")}</small>
            </div>
          </div>
          <label className="field">
            <span>{t("settings.splatnetLanguage")}</span>
            <select
              value={form.userLang}
              onChange={(e) => set("userLang", e.target.value)}
              disabled={form.exporters.includes("splashcat")}
            >
              {LANGS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            {form.exporters.includes("splashcat") ? (
              <small>{t("settings.splashcatLanguageNote")}</small>
            ) : null}
          </label>
        </div>
      </section>

      <section className="card form-card">
        <h3>{t("settings.exportTargets")}</h3>
        <p className="card-hint">{t("settings.exportTargetsHint")}</p>
        <div className="exporter-options">
          {ALL_EXPORTERS.map((name) => {
            const meta = EXPORTERS[name];
            const active = form.exporters.includes(name);
            return (
              <button
                type="button"
                key={name}
                className={cls("exporter-option", active && "active")}
                onClick={() => toggleExporter(name)}
              >
                <span className={cls("exporter-check", active && "active")}>
                  {active ? <Icon name="check" size={14} /> : null}
                </span>
                <span>
                  <strong>{meta ? t(meta.labelKey) : name}</strong>
                  <small>{meta ? t(meta.hintKey) : null}</small>
                </span>
              </button>
            );
          })}
        </div>

        <div className="form-grid">
          <div className="field">
            <div className="field-label">
              <label htmlFor="statInkApiKey">stat.ink API Key</label>
              <button
                type="button"
                className="field-link"
                onClick={() => openKeyPage("https://stat.ink/profile", "stat.ink")}
                title={t("settings.statInkKeyTitle")}
              >
                {t("settings.getKey")}
                <Icon name="external" size={12} />
              </button>
            </div>
            <input
              id="statInkApiKey"
              type={showKeys ? "text" : "password"}
              value={form.statInkApiKey}
              onChange={(e) => set("statInkApiKey", e.target.value)}
              placeholder={t("settings.statInkKeyPlaceholder")}
              autoComplete="off"
            />
          </div>
          <div className="field">
            <div className="field-label">
              <label htmlFor="splashcatApiKey">Splashcat API Key</label>
              <button
                type="button"
                className="field-link"
                onClick={() => openKeyPage("https://splashcat.ink/users/settings/", "Splashcat")}
                title={t("settings.splashcatKeyTitle")}
              >
                {t("settings.getKey")}
                <Icon name="external" size={12} />
              </button>
            </div>
            <input
              id="splashcatApiKey"
              type={showKeys ? "text" : "password"}
              value={form.splashcatApiKey}
              onChange={(e) => set("splashcatApiKey", e.target.value)}
              placeholder={t("settings.splashcatKeyPlaceholder")}
              autoComplete="off"
            />
          </div>
        </div>
        <label className="inline-check">
          <input type="checkbox" checked={showKeys} onChange={(e) => setShowKeys(e.target.checked)} />
          {t("settings.showKeys")}
        </label>
      </section>

      <details className="card form-card details-card">
        <summary>
          <span>{t("settings.advanced")}</span>
          <Icon name="chevron" size={16} />
        </summary>
        <div className="form-grid">
          <label className="field">
            <span>{t("settings.tokenFile")}</span>
            <input
              type="text"
              value={form.tokenFile}
              onChange={(e) => set("tokenFile", e.target.value)}
              placeholder={t("settings.tokenFilePlaceholder")}
            />
            <small>{t("settings.tokenFileHint")}</small>
          </label>
          <label className="field">
            <span>{t("settings.fileExportPath")}</span>
            <input
              type="text"
              value={form.fileExportPath}
              onChange={(e) => set("fileExportPath", e.target.value)}
              placeholder="./export"
            />
          </label>
          <label className="field">
            <span>{t("settings.cacheDir")}</span>
            <input
              type="text"
              value={form.cacheDir}
              onChange={(e) => set("cacheDir", e.target.value)}
              placeholder="./cache"
            />
          </label>
          <label className="field">
            <span>{t("settings.nxapiClientId")}</span>
            <input
              type="text"
              value={form.nxapiClientId}
              onChange={(e) => set("nxapiClientId", e.target.value)}
              placeholder={t("settings.nxapiPlaceholder")}
            />
            <small>{t("settings.nxapiHint")}</small>
          </label>
        </div>
      </details>

      <div className="form-actions">
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? <Spinner /> : <Icon name="check" />}
          {t("settings.save")}
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- app

export default function App() {
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [profiles, setProfiles] = useState<ProfileView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<RuntimeView | null>(null);
  const [view, setView] = useState<"profiles" | "live">("profiles");
  const [liveStatus, setLiveStatus] = useState<LiveStatus | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [now, setNow] = useState(() => Date.now());

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [createBusy, setCreateBusy] = useState(false);

  const [consentFor, setConsentFor] = useState<ProfileView | null>(null);
  const [loginState, setLoginState] = useState<LoginUpdate | null>(null);
  const [manualUrl, setManualUrl] = useState("");
  const [manualBusy, setManualBusy] = useState(false);

  const [deleteFor, setDeleteFor] = useState<ProfileView | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const [updateOpen, setUpdateOpen] = useState(false);
  const updateRef = useRef<HTMLDivElement | null>(null);

  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const logStick = useRef(true);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const selectedIdRef = useRef<string | null>(null);

  const toastSeq = useRef(0);
  const { language: uiLanguage } = useI18n();

  useEffect(() => {
    if (runtime?.language && isLanguage(runtime.language)) {
      setLanguage(runtime.language);
    }
  }, [runtime?.language]);

  useEffect(() => {
    document.documentElement.lang = uiLocale(uiLanguage);
  }, [uiLanguage]);

  useEffect(() => {
    const macOS = appInfo?.platform === "darwin";
    document.body.classList.toggle("platform-macos", macOS);
    return () => document.body.classList.remove("platform-macos");
  }, [appInfo?.platform]);

  const notify = useCallback((kind: Toast["kind"], message: string) => {
    const id = ++toastSeq.current;
    setToasts((list) => [...list.slice(-3), { id, kind, message }]);
    window.setTimeout(() => {
      setToasts((list) => list.filter((t) => t.id !== id));
    }, kind === "error" ? 7000 : 4200);
  }, []);

  const refreshProfiles = useCallback(async () => {
    try {
      const list = await S3SI.profiles();
      setProfiles(list);
      setSelectedId((current) => {
        if (current && list.some((p) => p.id === current)) return current;
        return list[0]?.id ?? null;
      });
    } catch (err) {
      notify("error", errText(err));
    }
  }, [notify]);

  const refreshRuntime = useCallback(async () => {
    try {
      setRuntime(await S3SI.runtime());
    } catch {
      // The runtime reports its errors in the update dialog.
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        setAppInfo(await S3SI.appInfo());
      } catch {
        // Not fatal: only the version label is missing.
      }
      await refreshProfiles();
      await refreshRuntime();
      try {
        setLiveStatus(await S3SI.liveStatus());
      } catch {
        // The live page reports its own errors.
      }
    })();

    const off = [
      events.profilesChanged.on((list) => {
        setProfiles(list);
        setSelectedId((current) => {
          if (current && list.some((p) => p.id === current)) return current;
          return list[0]?.id ?? null;
        });
      }),
      events.runtimeChanged.on((r) => setRuntime(r)),
      events.liveChanged.on((s) => setLiveStatus(s)),
      events.notice.on((n) => {
        const kind = n.kind === "success" || n.kind === "error" ? n.kind : "info";
        notify(kind, tb(n.message));
      }),
      events.loginState.on((u) => {
        setLoginState(u);
        if (u.state === "success") {
          notify("success", t("login.successToast"));
          setManualUrl("");
        } else if (u.state === "error") {
          notify("error", tb(u.message));
        }
      }),
      events.logAppended.on((entry) => {
        if (selectedIdRef.current === entry.profileId) {
          setLogs((list) => [...list.slice(-599), entry]);
        }
      }),
    ];

    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      off.forEach((fn) => fn());
      window.clearInterval(timer);
    };
  }, [notify, refreshProfiles, refreshRuntime]);

  const selected = useMemo(
    () => profiles.find((p) => p.id === selectedId) ?? null,
    [profiles, selectedId],
  );

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [tab, selectedId, view]);

  useEffect(() => {
    if (!selected) {
      setLogs([]);
      return;
    }
    let alive = true;
    setLogs([]);
    S3SI.logs(selected.id, 600)
      .then((list) => {
        if (alive) setLogs(list);
      })
      .catch(() => {
        if (alive) setLogs([]);
      });
    return () => {
      alive = false;
    };
  }, [selected?.id]);

  useEffect(() => {
    if (tab !== "logs") return;
    const box = logBoxRef.current;
    if (box && logStick.current) {
      box.scrollTop = box.scrollHeight;
    }
  }, [logs, tab]);

  useEffect(() => {
    if (!loginState) return;
    if (loginState.state === "success" || loginState.state === "canceled") {
      const timer = window.setTimeout(
        () => setLoginState(null),
        loginState.state === "success" ? 1400 : 600,
      );
      return () => window.clearTimeout(timer);
    }
  }, [loginState]);

  const selectedStatus = selected ? profileStatus(selected) : null;

  const createProfile = async (e: FormEvent) => {
    e.preventDefault();
    if (createBusy) return;
    setCreateBusy(true);
    try {
      const p = await S3SI.createProfile(newName.trim() || t("profile.defaultName"));
      // The backend also broadcasts the new list through profilesChanged;
      // don't append optimistically or the profile can appear twice.
      await refreshProfiles();
      setSelectedId(p.id);
      setView("profiles");
      setCreating(false);
      setNewName("");
      setTab("settings");
      notify("success", t("nav.created"));
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setCreateBusy(false);
    }
  };

  const importProfile = async () => {
    try {
      const p = await S3SI.importProfile();
      await refreshProfiles();
      setSelectedId(p.id);
      setView("profiles");
      setTab("overview");
    } catch (err) {
      const msg = errText(err);
      if (!/取消|cancel/i.test(msg)) notify("error", msg);
    }
  };

  const runAction = async (fn: () => Promise<unknown>, success?: string) => {
    try {
      await fn();
      if (success) notify("success", success);
    } catch (err) {
      notify("error", errText(err));
    }
  };

  const beginLogin = (p: ProfileView) => {
    setManualUrl("");
    setLoginState({
      profileId: p.id,
      state: "waiting",
      message: t("backend.loginPreparing"),
      url: "",
      mode: runtime?.loginMode || (appInfo?.platform === "darwin" ? "external" : "embedded"),
    });
    S3SI.login(p.id).catch((err) => {
      setLoginState(null);
      notify("error", errText(err));
    });
  };

  const startLogin = (p: ProfileView) => {
    if (!p.nxapiConsent) {
      setConsentFor(p);
      return;
    }
    beginLogin(p);
  };

  const acceptConsent = async () => {
    if (!consentFor) return;
    const p = consentFor;
    try {
      await S3SI.acceptNxapiConsent(p.id);
      setConsentFor(null);
      beginLogin(p);
    } catch (err) {
      notify("error", errText(err));
    }
  };

  const submitManual = async () => {
    if (!loginState) return;
    const raw = manualUrl.trim();
    if (!raw) return;
    setManualBusy(true);
    try {
      await S3SI.submitLoginURL(loginState.profileId, raw);
      setManualUrl("");
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setManualBusy(false);
    }
  };

  const toggleEnabled = (p: ProfileView) =>
    runAction(
      () => S3SI.setEnabled(p.id, !p.enabled),
      p.enabled ? t("nav.pausedToast") : t("nav.resumedToast"),
    );

  const confirmDelete = async () => {
    if (!deleteFor || deleteBusy) return;
    setDeleteBusy(true);
    try {
      await S3SI.deleteProfile(deleteFor.id);
      setDeleteFor(null);
      await refreshProfiles();
      notify("info", t("nav.deletedToast"));
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setDeleteBusy(false);
    }
  };

  const loginProfile = loginState
    ? profiles.find((p) => p.id === loginState.profileId) ?? null
    : null;

  const liveNavSubtitle = liveStatus
    ? liveStatus.health?.active
      ? t("live.navSubtitleActive", {
          kills: liveStatus.health.kills,
          deaths: liveStatus.health.deaths,
        })
      : liveStatus.state === "preparing" || liveStatus.state === "starting"
        ? liveStateLabel(liveStatus.state)
        : liveStatus.running
          ? t("live.navSubtitleRunning", { time: fmtLiveDuration(liveStatus.uptimeSeconds) })
          : liveStateLabel(liveStatus.state)
    : t("live.navSubtitleIdle");

  const manualCallbackForm = (
    <div className="manual-row">
      <input
        type="text"
        value={manualUrl}
        onChange={(e) => setManualUrl(e.target.value)}
        placeholder="npf71b963c1b7b6d119://auth#session_token_code=…"
        autoFocus={loginState?.mode === "external"}
      />
      <button
        type="button"
        className="btn small"
        onClick={() => void submitManual()}
        disabled={manualBusy || !manualUrl.trim()}
      >
        {manualBusy ? <Spinner size={14} /> : t("common.submit")}
      </button>
    </div>
  );

  return (
    <div className="app">
      <header className="titlebar">
        <div className="brand">
          <img className="logo" src={appIcon} alt="" aria-hidden="true" />
          <span className="brand-name">s3si</span>
          <span className="brand-sub">{t("app.brandSub")}</span>
        </div>
        <div className="titlebar-actions">
          <button
            type="button"
            className="runtime-pill"
            onClick={() => setUpdateOpen(true)}
            title={t("app.runtimeTitle")}
          >
            <span className={cls("status-dot", runtime?.updateAvailable ? "tone-warn" : "tone-ok")} />
            s3si {shortVersion(runtime?.s3siVersion ?? "")}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setUpdateOpen(true)}
            title={t("app.settingsTitle")}
            aria-label={t("app.settingsTitle")}
          >
            <Icon name="settings" />
          </button>
        </div>
      </header>

      <div className="shell">
        <aside className="sidebar">
          <div className="sidebar-head">
            <div>
              <h1>{t("nav.profiles")}</h1>
              <span className="sidebar-count">{tp("profiles.accountCount", profiles.length)}</span>
            </div>
            <div className="sidebar-head-actions">
              <button type="button" className="icon-btn" onClick={() => void importProfile()} title={t("nav.importTitle")}>
                <Icon name="download" />
              </button>
            </div>
          </div>

          <button
            type="button"
            className={cls("live-entry", view === "live" && "active")}
            onClick={() => {
              setView("live");
              void S3SI.liveStatus().then(setLiveStatus).catch(() => undefined);
            }}
          >
            <span className="live-entry-icon">
              <Icon name="broadcast" />
            </span>
            <span className="live-entry-text">
              <strong>{t("live.navTitle")}</strong>
              <small>{liveNavSubtitle}</small>
            </span>
            <StatusDot tone={liveTone(liveStatus?.state ?? "stopped")} />
          </button>

          <div className="profile-list">
            {profiles.map((p) => {
              const status = profileStatus(p);
              return (
                <button
                  type="button"
                  key={p.id}
                  className={cls("profile-item", p.id === selectedId && "active")}
                  onClick={() => {
                    setSelectedId(p.id);
                    setView("profiles");
                    setTab("overview");
                  }}
                >
                  <Avatar id={p.id} name={p.name} />
                  <span className="profile-item-text">
                    <span className="profile-item-top">
                      <strong>{p.name}</strong>
                      <StatusDot tone={status.tone} />
                    </span>
                    <span className="profile-item-sub">
                      {status.tone === "run"
                        ? t("nav.uploading")
                        : p.setupError
                          ? t("nav.waitingSetup")
                          : p.lastSuccessAt
                            ? t("nav.lastUploadRelative", { time: fmtRelative(p.lastSuccessAt, now) })
                            : status.label}
                    </span>
                  </span>
                  {p.running ? <Spinner size={14} /> : null}
                </button>
              );
            })}

            {profiles.length === 0 ? (
              <div className="sidebar-empty">
                <p>{t("nav.noProfilesTitle")}</p>
                <p>{t("nav.noProfilesHint")}</p>
              </div>
            ) : null}
          </div>

          <button type="button" className="new-profile" onClick={() => setCreating(true)}>
            <span className="new-profile-icon">
              <Icon name="plus" size={16} />
            </span>
            {t("nav.newProfile")}
          </button>

          <div className="sidebar-foot">
            <button type="button" className="foot-link" onClick={() => void runAction(() => S3SI.openDataDir())}>
              <Icon name="folder" size={14} />
              {t("nav.dataDir")}
            </button>
            <span className="foot-version">{appInfo ? `v${appInfo.version}` : ""}</span>
          </div>
        </aside>

        <main className="main">
          {view === "live" ? (
            <LivePage status={liveStatus} notify={notify} />
          ) : !selected ? (
            <div className="empty-state">
              <div className="empty-illustration" aria-hidden="true">
                <span />
                <span />
                <span />
              </div>
              <h2>{t("nav.emptyTitle")}</h2>
              <p>{t("nav.emptyHint")}</p>
              <div className="empty-actions">
                <button type="button" className="btn primary" onClick={() => setCreating(true)}>
                  <Icon name="plus" />
                  {t("nav.newProfile")}
                </button>
                <button type="button" className="btn ghost" onClick={() => void importProfile()}>
                  <Icon name="download" />
                  {t("nav.importConfig")}
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="profile-head">
                <div className="profile-identity">
                  <Avatar id={selected.id} name={selected.name} size="lg" />
                  <div>
                    <div className="profile-title-row">
                      <h2>{selected.name}</h2>
                      <span className={cls("status-badge", `tone-${selectedStatus?.tone}`)}>
                        <StatusDot tone={selectedStatus?.tone ?? "idle"} />
                        {selectedStatus?.label}
                      </span>
                    </div>
                    <p className="profile-sub">
                      {t("profile.everyInterval", { count: selected.intervalMinutes })}
                      <span className="dot-sep">·</span>
                      {selected.exporters.map((e) => (EXPORTERS[e] ? t(EXPORTERS[e].labelKey) : e)).join(" / ") || t("profile.noExporters")}
                    </p>
                  </div>
                </div>
                <div className="profile-actions">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => startLogin(selected)}
                    disabled={selected.running}
                  >
                    <Icon name="login" />
                    {selected.hasGToken ? t("profile.relogin") : t("profile.loginNintendo")}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void runAction(() => S3SI.openSplatnet(selected.id))}
                    disabled={!selected.hasGToken}
                    title={selected.hasGToken ? t("profile.openSplatnetTitle") : t("profile.loginFirstTitle")}
                  >
                    <Icon name="external" />
                    {t("profile.splatnet")}
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void runAction(() => S3SI.runNow(selected.id))}
                    disabled={selected.running}
                  >
                    {selected.running ? <Spinner /> : <Icon name="upload" />}
                    {selected.running ? t("profile.uploading") : t("profile.uploadNow")}
                  </button>
                  <button
                    type="button"
                    className="icon-btn danger-hover"
                    onClick={() => setDeleteFor(selected)}
                    title={t("profile.deleteTitle")}
                    aria-label={t("profile.deleteAria")}
                  >
                    <Icon name="trash" />
                  </button>
                </div>
              </div>

              <nav className="tabs">
                <button type="button" className={cls("tab", tab === "overview" && "active")} onClick={() => setTab("overview")}>
                  {t("tabs.overview")}
                </button>
                <button type="button" className={cls("tab", tab === "settings" && "active")} onClick={() => setTab("settings")}>
                  {t("tabs.settings")}
                </button>
                <button type="button" className={cls("tab", tab === "logs" && "active")} onClick={() => setTab("logs")}>
                  {t("tabs.logs")}
                  {logs.length > 0 ? <span className="tab-count">{logs.length}</span> : null}
                </button>
              </nav>

              <div className="content" ref={contentRef}>
                {tab === "overview" ? (
                  <Overview
                    profile={selected}
                    now={now}
                    logs={logs}
                    onLogin={() => startLogin(selected)}
                    onSplatnet={() => void runAction(() => S3SI.openSplatnet(selected.id))}
                    onRun={() => void runAction(() => S3SI.runNow(selected.id))}
                    onToggle={() => void toggleEnabled(selected)}
                    onOpenFolder={() => void runAction(() => S3SI.openProfileDir(selected.id))}
                    onLogs={() => setTab("logs")}
                  />
                ) : null}

                {tab === "settings" ? (
                  <ProfileSettings
                    key={selected.id}
                    profile={selected}
                    notify={notify}
                    onError={(m) => notify("error", m)}
                    onSaved={(p) => {
                      setProfiles((list) => list.map((x) => (x.id === p.id ? p : x)));
                    }}
                  />
                ) : null}

                {tab === "logs" ? (
                  <section className="card logs-card">
                    <div className="logs-toolbar">
                      <div>
                        <h3>{t("logs.title")}</h3>
                        <p className="card-hint">{t("logs.hint")}</p>
                      </div>
                      <div className="logs-actions">
                        <button
                          type="button"
                          className="btn small ghost"
                          onClick={() => void runAction(() => S3SI.openLogFile(selected.id))}
                        >
                          <Icon name="external" size={15} />
                          {t("logs.openFile")}
                        </button>
                        <button
                          type="button"
                          className="btn small ghost"
                          onClick={() =>
                            void runAction(async () => {
                              await S3SI.clearLogs(selected.id);
                              setLogs([]);
                            }, t("logs.cleared"))
                          }
                        >
                          <Icon name="trash" size={15} />
                          {t("logs.clear")}
                        </button>
                      </div>
                    </div>
                    <div
                      className="log-box"
                      ref={logBoxRef}
                      onScroll={(e) => {
                        const el = e.currentTarget;
                        logStick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
                      }}
                    >
                      {logs.length === 0 ? (
                        <div className="log-empty">{t("logs.empty")}</div>
                      ) : (
                        logs.map((entry, i) => (
                          <div key={`${entry.at}-${i}`} className={cls("log-line", `stream-${entry.stream}`)}>
                            <span className="log-time">{fmtClock(entry.at)}</span>
                            <span className="log-text">{tb(entry.text)}</span>
                          </div>
                        ))
                      )}
                    </div>
                  </section>
                ) : null}
              </div>
            </>
          )}
        </main>
      </div>

      {creating ? (
        <Modal
          title={t("modal.newProfileTitle")}
          subtitle={t("modal.newProfileSubtitle")}
          onClose={() => {
            if (!createBusy) {
              setCreating(false);
              setNewName("");
            }
          }}
        >
          <form className="create-form" onSubmit={createProfile}>
            <label className="field">
              <span>{t("modal.name")}</span>
              <input
                autoFocus
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={t("settings.namePlaceholder")}
                maxLength={60}
              />
            </label>
            <p className="modal-hint">{t("modal.createHint")}</p>
            <div className="modal-actions">
              <button type="button" className="btn ghost" onClick={() => setCreating(false)} disabled={createBusy}>
                {t("common.cancel")}
              </button>
              <button type="submit" className="btn primary" disabled={createBusy}>
                {createBusy ? <Spinner /> : <Icon name="plus" />}
                {t("common.create")}
              </button>
            </div>
          </form>
        </Modal>
      ) : null}

      {consentFor ? (
        <Modal
          title={t("consent.title")}
          subtitle={t("consent.subtitle")}
          onClose={() => setConsentFor(null)}
        >
          <div className="consent">
            <div className="consent-icon">
              <Icon name="shield" size={26} />
            </div>
            <p>
              {t("consent.introPrefix")}{" "}
              <a
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  void runAction(() =>
                    S3SI.openURL("https://github.com/samuelthomas2774/nxapi-znca-api"),
                  );
                }}
              >
                nxapi-znca-api
              </a>
              {t("consent.introSuffix")}
            </p>
            <ul>
              <li>{t("consent.sent")}</li>
              <li>{t("consent.notSent")}</li>
            </ul>
            <p className="consent-note">
              {t("consent.currentMode")}
              {runtime?.loginMode === "embedded" ? t("loginMode.embedded.label") : t("loginMode.external.label")}
              {t("consent.switchHint")}
            </p>
            <p className="consent-note">{t("consent.remember")}</p>
          </div>
          <div className="modal-actions">
            <button type="button" className="btn ghost" onClick={() => setConsentFor(null)}>
              {t("common.cancel")}
            </button>
            <button type="button" className="btn primary" onClick={() => void acceptConsent()}>
              <Icon name="check" />
              {t("consent.agree")}
            </button>
          </div>
        </Modal>
      ) : null}

      {loginState ? (
        <Modal
          title={t("login.title")}
          subtitle={loginProfile ? t("login.subtitle", { name: loginProfile.name }) : undefined}
          onClose={() => {
            if (loginState.state === "waiting") {
              S3SI.cancelLogin(loginState.profileId);
            }
            setLoginState(null);
          }}
        >
          <div className="login-flow">
            <div className={cls("login-state", `state-${loginState.state}`)}>
              {loginState.state === "waiting" ? <Spinner size={20} /> : null}
              {loginState.state === "success" ? <Icon name="check" size={22} /> : null}
              {loginState.state === "error" ? <Icon name="alert" size={22} /> : null}
              {loginState.state === "canceled" ? <Icon name="x" size={22} /> : null}
              <div>
                <strong>{tb(loginState.message)}</strong>
                <p>
                  {loginState.state === "waiting"
                    ? loginState.mode === "external"
                      ? t("login.waitingExternal")
                      : t("login.waitingEmbedded")
                    : loginState.state === "success"
                      ? t("login.successDetail")
                      : ""}
                </p>
              </div>
            </div>

            {loginState.state === "waiting" ? (
              <>
                {loginState.url ? (
                  <button
                    type="button"
                    className="btn small ghost"
                    onClick={() => void runAction(() => S3SI.openURL(loginState.url))}
                  >
                    <Icon name="external" size={15} />
                    {loginState.mode === "external" ? t("login.reopenBrowser") : t("login.reopenPage")}
                  </button>
                ) : null}
                {loginState.mode === "external" ? (
                  <div className="manual-login">
                    <p className="manual-hint">{t("login.manualHint")}</p>
                    {manualCallbackForm}
                  </div>
                ) : (
                  <details className="manual-login">
                    <summary>{t("login.manualSummary")}</summary>
                    {manualCallbackForm}
                  </details>
                )}
              </>
            ) : null}

            <div className="modal-actions">
              {loginState.state === "waiting" ? (
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => {
                    S3SI.cancelLogin(loginState.profileId);
                    setLoginState(null);
                  }}
                >
                  {t("login.cancel")}
                </button>
              ) : (
                <button type="button" className="btn" onClick={() => setLoginState(null)}>
                  {t("login.close")}
                </button>
              )}
              {loginState.state === "error" && loginProfile ? (
                <button type="button" className="btn primary" onClick={() => beginLogin(loginProfile)}>
                  <Icon name="refresh" />
                  {t("login.retry")}
                </button>
              ) : null}
            </div>
          </div>
        </Modal>
      ) : null}

      {deleteFor ? (
        <Modal
          title={t("delete.title", { name: deleteFor.name })}
          subtitle={t("delete.subtitle")}
          onClose={() => {
            if (!deleteBusy) setDeleteFor(null);
          }}
        >
          <div className="danger-card">
            <Icon name="alert" size={22} />
            <div>
              <strong>{t("delete.cannotUndo")}</strong>
              <p>{t("delete.backupHint")}</p>
            </div>
          </div>
          <div className="modal-actions">
            <button type="button" className="btn ghost" onClick={() => setDeleteFor(null)} disabled={deleteBusy}>
              {t("common.cancel")}
            </button>
            <button type="button" className="btn danger" onClick={() => void confirmDelete()} disabled={deleteBusy}>
              {deleteBusy ? <Spinner /> : <Icon name="trash" />}
              {t("common.delete")}
            </button>
          </div>
        </Modal>
      ) : null}

      {updateOpen ? (
        <UpdateDialog
          runtime={runtime}
          appInfo={appInfo}
          onClose={() => setUpdateOpen(false)}
          notify={notify}
          refreshRuntime={refreshRuntime}
          innerRef={updateRef}
        />
      ) : null}

      <div className="toasts" aria-live="polite">
        {toasts.map((toast) => (
          <div key={toast.id} className={cls("toast", `toast-${toast.kind}`)}>
            <span className="toast-icon">
              {toast.kind === "success" ? <Icon name="check" size={16} /> : null}
              {toast.kind === "error" ? <Icon name="alert" size={16} /> : null}
              {toast.kind === "info" ? <Icon name="info" size={16} /> : null}
            </span>
            <span>{toast.message}</span>
            <button
              type="button"
              className="toast-close"
              onClick={() => setToasts((list) => list.filter((x) => x.id !== toast.id))}
              aria-label={t("common.dismissToast")}
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- live overlay

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

function LivePage({
  status,
  notify,
}: {
  status: LiveStatus | null;
  notify: (kind: Toast["kind"], message: string) => void;
}) {
  const [settings, setSettings] = useState<LiveSettings | null>(null);
  const [info, setInfo] = useState<LiveInfo | null>(null);
  const [sources, setSources] = useState<LiveSource[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [sourcesBusy, setSourcesBusy] = useState(false);
  const [portDraft, setPortDraft] = useState("8765");
  const [offsetXDraft, setOffsetXDraft] = useState("0");
  const [offsetYDraft, setOffsetYDraft] = useState("0");
  const [stick, setStick] = useState(true);
  const logRef = useRef<HTMLDivElement | null>(null);
  const settingsReady = useRef(false);
  const ffmpegDownloading = useRef(false);
  const lastState = useRef(status?.state);

  const refreshInfo = useCallback(async () => {
    try {
      setInfo(await S3SI.liveInfo());
    } catch {
      // The preflight card keeps the last known values.
    }
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const [s, i, l] = await Promise.all([
          S3SI.liveSettings(),
          S3SI.liveInfo(),
          S3SI.liveLogs(600),
        ]);
        if (!alive) return;
        setSettings(s);
        setInfo(i);
        setLogs(l);
      } catch (err) {
        if (alive) notify("error", errText(err));
      }
    })();
    return () => {
      alive = false;
    };
  }, [notify]);

  useEffect(() => events.liveLog.on((entry) => {
    setLogs((list) => [...list.slice(-599), entry]);
  }), []);

  useEffect(() => {
    if (!settings) return;
    if (!settingsReady.current) {
      settingsReady.current = true;
      return;
    }
    const timer = window.setTimeout(() => {
      void S3SI.saveLiveSettings(settings)
        .then(() => refreshInfo())
        .catch((err) => notify("error", errText(err)));
    }, 400);
    return () => window.clearTimeout(timer);
  }, [settings, notify, refreshInfo]);

  useEffect(() => {
    if (!settings) return;
    setPortDraft(String(settings.port));
    setOffsetXDraft(String(settings.offsetX));
    setOffsetYDraft(String(settings.offsetY));
  }, [settings?.port, settings?.offsetX, settings?.offsetY]);

  useEffect(() => {
    if (lastState.current !== status?.state) {
      lastState.current = status?.state;
      void refreshInfo();
    }
  }, [status?.state, refreshInfo]);

  useEffect(() => {
    if (!ffmpegDownloading.current) return;
    if (status?.state !== "stopped" && status?.state !== "error") return;
    ffmpegDownloading.current = false;
    // The backend stores the managed ffmpeg path in live.json. Pull it back
    // before the next debounced save can overwrite it with the old value.
    void S3SI.liveSettings()
      .then((saved) => {
        setSettings((current) => (current ? { ...current, ffmpegPath: saved.ffmpegPath } : saved));
      })
      .catch(() => undefined);
    void refreshInfo();
  }, [status?.state, refreshInfo]);

  useEffect(() => {
    const box = logRef.current;
    if (box && stick) box.scrollTop = box.scrollHeight;
  }, [logs, stick]);

  const loadSources = useCallback(async (force: boolean) => {
    setSourcesBusy(true);
    try {
      setSources(await S3SI.liveSources(force));
    } catch (err) {
      if (force) notify("error", errText(err));
    } finally {
      setSourcesBusy(false);
    }
  }, [notify]);

  useEffect(() => {
    if (info?.supported && info.ffmpegPath) void loadSources(false);
  }, [info?.supported, info?.ffmpegPath, loadSources]);

  const update = <K extends keyof LiveSettings>(key: K, value: LiveSettings[K]) => {
    setSettings((current) => (current ? { ...current, [key]: value } : current));
  };

  const commitPort = () => {
    if (!settings) return;
    const value = Number(portDraft);
    if (Number.isFinite(value) && value >= 1024 && value <= 65535) {
      update("port", Math.round(value));
      setPortDraft(String(Math.round(value)));
    } else {
      setPortDraft(String(settings.port));
    }
  };

  const commitOffset = (
    key: "offsetX" | "offsetY",
    draft: string,
    setDraft: (value: string) => void,
  ) => {
    if (!settings) return;
    const text = draft.trim();
    if (text === "" || text === "-") {
      update(key, 0);
      setDraft("0");
      return;
    }
    const value = Number(text);
    if (!Number.isFinite(value)) {
      setDraft(String(settings[key]));
      return;
    }
    const clamped = Math.max(-400, Math.min(400, Math.round(value)));
    update(key, clamped);
    setDraft(String(clamped));
  };

  const act = async (fn: () => Promise<unknown>, success?: string) => {
    try {
      await fn();
      if (success) notify("success", success);
    } catch (err) {
      notify("error", errText(err));
    }
  };

  const start = async () => {
    if (!settings) return;
    if (settings.sourceKind === "live" && !settings.source.trim()) {
      notify("error", t("live.config.sourceRequired"));
      return;
    }
    if (settings.sourceKind === "file" && !settings.file.trim()) {
      notify("error", t("live.config.fileRequired"));
      return;
    }
    setBusy("start");
    try {
      const saved = await S3SI.saveLiveSettings(settings);
      setSettings(saved);
      await S3SI.startLive();
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setBusy(null);
    }
  };

  const stop = async () => {
    setBusy("stop");
    try {
      await S3SI.stopLive();
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setBusy(null);
    }
  };

  const prepare = async (force: boolean) => {
    if (!settings) return;
    setBusy("prepare");
    try {
      await S3SI.saveLiveSettings(settings);
      await S3SI.prepareLive(force);
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setBusy(null);
    }
  };

  const pickFile = async () => {
    try {
      const path = await S3SI.pickLiveFile();
      if (path) update("file", path);
    } catch (err) {
      const message = errText(err);
      if (!/取消|cancel/i.test(message)) notify("error", message);
    }
  };

  const downloadFFmpeg = async (force: boolean) => {
    if (!settings) return;
    setBusy("ffmpeg");
    ffmpegDownloading.current = true;
    try {
      await S3SI.saveLiveSettings(settings);
      await S3SI.prepareFFmpeg(force);
    } catch (err) {
      ffmpegDownloading.current = false;
      notify("error", errText(err));
    } finally {
      setBusy(null);
    }
  };

  const pickFFmpeg = async () => {
    if (!settings) return;
    try {
      const path = await S3SI.pickFFmpegFile();
      if (!path) return;
      const next = { ...settings, ffmpegPath: path };
      setSettings(next);
      await S3SI.saveLiveSettings(next);
      await refreshInfo();
    } catch (err) {
      const message = errText(err);
      if (!/取消|cancel/i.test(message)) notify("error", message);
    }
  };

  const state = status?.state ?? "stopped";
  const h = status?.health ?? null;
  const tone = h?.error ? "warn" : liveTone(state);
  const running = status?.running ?? false;
  const port = status?.port ?? settings?.port ?? 8765;
  const url = status?.url || `http://127.0.0.1:${port}/`;
  const modelsReady = status?.modelsReady ?? info?.modelsReady ?? false;
  const modelsDone = status?.modelsBytes ?? info?.modelsBytes ?? 0;
  const modelsTotal = status?.modelsTotal ?? info?.modelsTotal ?? 0;
  const progress = status?.progress ?? null;
  const progressPct = progress && progress.total > 0
    ? Math.min(100, Math.round((progress.done / progress.total) * 100))
    : null;
  const progressLabel = progress?.label === "运行时组件"
    ? t("live.progress.runtime")
    : progress?.label === "ffmpeg"
      ? t("live.progress.ffmpeg")
      : progress?.label === "ffmpeg-extract"
        ? t("live.progress.ffmpeg-extract")
        : progress?.label || t("live.progress.preparing");
  const kind = settings?.sourceKind ?? "live";
  const effectiveKind = running && status ? status.sourceKind : kind;
  const sourceValue = running && status?.source
    ? effectiveKind === "file" ? baseName(status.source) : status.source
    : kind === "live"
      ? settings?.source ?? ""
      : settings?.file ? baseName(settings.file) : "";
  const sourceOk = kind === "live"
    ? !!sourceValue.trim() && (info?.supported ?? false)
    : !!sourceValue;
  const visibleLogs = logs.filter((entry) => !entry.text.startsWith("[models] progress "));

  const checks = [
    {
      key: "deno",
      ok: !!info?.denoPath && !info.denoError,
      label: t("live.checks.deno"),
      value: info?.denoVersion || (info?.denoError ? tb(info.denoError) : "—"),
    },
    {
      key: "ffmpeg",
      ok: !!info?.ffmpegPath,
      label: t("live.checks.ffmpeg"),
      value: info?.ffmpegVersion || (info?.ffmpegError ? tb(info.ffmpegError) : "—"),
    },
    {
      key: "models",
      ok: modelsReady,
      label: t("live.checks.models"),
      value: modelsReady
        ? t("live.checks.modelsReady")
        : t("live.checks.modelsValue", { done: fmtBytes(modelsDone), total: fmtBytes(modelsTotal) }),
    },
    {
      key: "source",
      ok: sourceOk,
      label: t("live.checks.source"),
      value: sourceValue || t("live.checks.missing"),
    },
    {
      key: "port",
      ok: running || !!info?.portAvailable,
      label: t("live.checks.port"),
      value: running
        ? t("live.checks.ok")
        : info?.portAvailable ? t("live.checks.free") : t("live.checks.busy"),
    },
    {
      key: "script",
      ok: !!info?.scriptVersion && !info?.scriptError,
      label: t("live.checks.script"),
      value: info?.scriptVersion || (info?.scriptError ? tb(info.scriptError) : "—"),
    },
  ];

  return (
    <div className="live-page">
      <section className={cls("live-hero", `tone-${tone}`)}>
        <div className="live-hero-text">
          <span className="eyebrow">
            <StatusDot tone={tone} />
            {liveStateLabel(state)}
          </span>
          <h2>
            {h?.error
              ? tb(h.error)
              : state === "running" && h?.active
                ? t("live.stat.battleHint", { context: h.context || "—", hmm: h.hmm || "—" })
                : status?.error
                ? tb(status.error)
                : status?.message
                  ? tb(status.message)
                  : t("live.title")}
          </h2>
          <p className="live-hero-sub">
            {effectiveKind === "live" ? t("live.mode.live") : t("live.mode.file")}
            <span className="dot-sep">·</span>
            {t("live.sourceLine", { source: sourceValue || "—", port })}
            {running && status ? (
              <>
                <span className="dot-sep">·</span>
                {t("live.uptime", { time: fmtLiveDuration(status.uptimeSeconds) })}
              </>
            ) : null}
          </p>
        </div>
        <div className="live-hero-actions">
          {running ? (
            <button type="button" className="btn danger" onClick={() => void stop()} disabled={busy !== null}>
              {busy === "stop" ? <Spinner /> : <Icon name="pause" />}
              {busy === "stop" ? t("live.stopping") : t("live.stop")}
            </button>
          ) : (
            <button
              type="button"
              className="btn primary"
              onClick={() => void start()}
              disabled={busy !== null || state === "preparing" || (kind === "live" && !!info && !info.supported)}
              title={kind === "live" && info && !info.supported ? t("live.config.unsupported") : undefined}
            >
              {busy === "start" || state === "preparing" ? <Spinner /> : <Icon name="play" />}
              {busy === "start" || state === "preparing" ? t("live.starting") : t("live.start")}
            </button>
          )}
          <button type="button" className="btn ghost" onClick={() => void act(refreshInfo)} disabled={busy !== null}>
            <Icon name="refresh" />
            {t("live.refresh")}
          </button>
        </div>
      </section>

      {progress ? (
        <section className="card live-progress-card">
          <div className="live-progress-head">
            <span>
              {progressLabel}
              {progress.total > 0 ? ` · ${t("live.progress.bytes", {
                done: fmtBytes(progress.done),
                total: fmtBytes(progress.total),
              })}` : ""}
            </span>
            <strong>{progressPct !== null ? `${progressPct}%` : ""}</strong>
          </div>
          <div className={cls("live-progress-bar", progressPct === null && "indeterminate")}>
            <span style={progressPct !== null ? { width: `${progressPct}%` } : undefined} />
          </div>
        </section>
      ) : null}

      <section className="card live-url-card">
        <div className="live-url-main">
          <span className="live-url-label">{t("live.urlLabel")}</span>
          <code className="live-url">{url}</code>
          <small>{t("live.urlHint")}</small>
        </div>
        <div className="live-url-actions">
          <button
            type="button"
            className="btn small"
            onClick={() => void (async () => {
              try {
                await S3SI.copyText(url);
                notify("success", t("live.copied"));
              } catch (err) {
                try {
                  await navigator.clipboard.writeText(url);
                  notify("success", t("live.copied"));
                } catch {
                  notify("error", t("live.copyFailed", { error: errText(err) }));
                }
              }
            })()}
          >
            <Icon name="copy" size={15} />
            {t("live.copyUrl")}
          </button>
          <button
            type="button"
            className="btn small"
            onClick={() => void act(() => S3SI.openLiveURL())}
            disabled={!running}
          >
            <Icon name="external" size={15} />
            {t("live.openPreview")}
          </button>
        </div>
      </section>

      <section className="live-checks">
        {checks.map((check) => (
          <div key={check.key} className={cls("live-check", check.ok ? "ok" : "warn")}>
            <StatusDot tone={check.ok ? "ok" : "warn"} />
            <div>
              <span>{check.label}</span>
              <strong title={check.value}>{check.value}</strong>
            </div>
          </div>
        ))}
      </section>

      {info && !info.ffmpegPath ? (
        <section className="card live-dependency">
          <div className="live-dependency-icon">
            <Icon name="download" size={20} />
          </div>
          <div className="live-dependency-text">
            <strong>{t("live.ffmpeg.missingTitle")}</strong>
            <p>
              {info.ffmpegDownloadable
                ? t("live.ffmpeg.missingHint", { size: fmtBytes(info.ffmpegDownloadSize) })
                : tb(info.ffmpegDownloadError || info.ffmpegError || "")}
            </p>
            <small>{t("live.ffmpeg.license")}</small>
          </div>
          <div className="live-dependency-actions">
            {info.ffmpegDownloadable ? (
              <button
                type="button"
                className="btn small primary"
                onClick={() => void downloadFFmpeg(false)}
                disabled={busy !== null || running}
              >
                {busy === "ffmpeg" ? <Spinner size={14} /> : <Icon name="download" size={15} />}
                {t("live.ffmpeg.download")}
              </button>
            ) : null}
            <button
              type="button"
              className="btn small ghost"
              onClick={() => void pickFFmpeg()}
              disabled={busy !== null || running}
            >
              <Icon name="folder" size={15} />
              {t("live.ffmpeg.pick")}
            </button>
          </div>
        </section>
      ) : null}

      <div className="stat-grid live-stat-grid">
        <StatCard
          label={t("live.stat.kd")}
          value={h ? `${h.kills}/${h.deaths}` : t("live.stat.none")}
          hint={h?.active ? t("live.stat.battleHint", { context: h.context || "—", hmm: h.hmm || "—" }) : t("live.stat.waitingBattle")}
          tone={h?.active ? "ok" : "idle"}
        />
        <StatCard
          label={t("live.stat.teamKd")}
          value={h ? `${h.teamKills}/${h.teamDeaths}` : t("live.stat.none")}
          hint={settings?.team ? t("live.config.teamHint") : t("live.stat.teamKdOff")}
          tone="info"
        />
        <StatCard
          label={t("live.stat.alive")}
          value={h ? `${h.aliveSelf} / ${h.aliveEnemy}` : t("live.stat.none")}
          hint={h?.scene || t("live.stat.waitingBattle")}
          tone="idle"
        />
        <StatCard
          label={t("live.stat.battleTime")}
          value={h?.active ? fmtLiveDuration(h.hasTimer ? h.timer : h.battleT) : t("live.stat.waitingBattle")}
          hint={h?.active
            ? `${fmtLiveDuration(h.battleT)}${h.scene ? ` · ${h.scene}` : ""}`
            : ""}
          tone="info"
        />
        <StatCard
          label={t("live.stat.lag")}
          value={h ? `${Math.round(h.lagMs)} ms` : t("live.stat.none")}
          hint={h ? t("live.stat.lagHint", { ms: Math.round(h.lagMs) }) : ""}
          tone={h && h.lagMs > 500 ? "idle" : "ok"}
        />
        <StatCard
          label={t("live.stat.process")}
          value={h ? `${Math.round(h.processMs)} ms` : t("live.stat.none")}
          hint={t("live.stat.processHint")}
          tone={h && h.processMs > 100 ? "idle" : "info"}
        />
        <StatCard
          label={t("live.stat.dropped")}
          value={h ? String(h.droppedFrames) : t("live.stat.none")}
          hint={t("live.stat.droppedHint")}
          tone="idle"
        />
        <StatCard
          label={t("live.stat.clients")}
          value={String(status?.clients ?? 0)}
          hint={t("live.stat.clientsHint", { count: status?.clients ?? 0 })}
          tone={(status?.clients ?? 0) > 0 ? "ok" : "idle"}
        />
      </div>

      <div className="live-grid">
        <section className="card form-card live-config">
          <div className="card-head">
            <div>
              <h3>{t("live.config.title")}</h3>
              <p className="card-hint">{t("live.config.saveHint")}</p>
            </div>
          </div>

          {settings ? (
            <>
              <div className="form-grid">
                <div className="field">
                  <span>{t("live.config.sourceKind")}</span>
                  <div className="live-segment">
                    <button
                      type="button"
                      className={cls("segment", kind === "live" && "active")}
                      onClick={() => update("sourceKind", "live")}
                    >
                      {t("live.mode.live")}
                    </button>
                    <button
                      type="button"
                      className={cls("segment", kind === "file" && "active")}
                      onClick={() => update("sourceKind", "file")}
                    >
                      {t("live.mode.file")}
                    </button>
                  </div>
                </div>
                <label className="field">
                  <span>{t("live.config.port")}</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={portDraft}
                    onChange={(e) => {
                      const value = e.target.value;
                      setPortDraft(value);
                      const port = Number(value);
                      if (Number.isFinite(port) && port >= 1024 && port <= 65535) {
                        update("port", Math.round(port));
                      }
                    }}
                    onBlur={commitPort}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur();
                    }}
                  />
                </label>
              </div>

              {kind === "live" ? (
                <div className="form-grid">
                  <label className="field">
                    <span>{t("live.config.source")}</span>
                    <div className="live-input-row">
                      <input
                        list="live-capture-sources"
                        value={settings.source}
                        onChange={(e) => update("source", e.target.value)}
                        placeholder={t("live.config.sourcePlaceholder")}
                      />
                      <datalist id="live-capture-sources">
                        {sources.map((source) => (
                          <option key={source.name} value={source.name} />
                        ))}
                      </datalist>
                      <button
                        type="button"
                        className="btn small"
                        onClick={() => void loadSources(true)}
                        disabled={sourcesBusy || !info?.supported}
                      >
                        {sourcesBusy ? <Spinner size={14} /> : <Icon name="refresh" size={15} />}
                        {t("live.config.refreshSources")}
                      </button>
                    </div>
                    {info && !info.supported ? <small>{t("live.config.unsupported")}</small> : null}
                  </label>
                </div>
              ) : (
                <>
                  <div className="form-grid">
                    <label className="field">
                      <span>{t("live.config.file")}</span>
                      <div className="live-input-row">
                        <input
                          type="text"
                          value={settings.file}
                          onChange={(e) => update("file", e.target.value)}
                          placeholder="C:\\recordings\\battle.mkv"
                          spellCheck={false}
                        />
                        <button type="button" className="btn small" onClick={() => void pickFile()}>
                          <Icon name="folder" size={15} />
                          {t("live.config.pickFile")}
                        </button>
                      </div>
                    </label>
                  </div>
                  <div className="live-toggle-grid">
                    <div className="field">
                      <span>{t("live.config.loop")}</span>
                      <div className="switch-row">
                        <Toggle checked={settings.loop} onChange={(v) => update("loop", v)} label={t("live.config.loop")} />
                      </div>
                    </div>
                    <div className="field">
                      <span>{t("live.config.realtime")}</span>
                      <div className="switch-row">
                        <Toggle checked={settings.realtime} onChange={(v) => update("realtime", v)} label={t("live.config.realtime")} />
                      </div>
                    </div>
                  </div>
                </>
              )}

              <div className="form-grid">
                <label className="field">
                  <span>{t("live.config.fps")}</span>
                  <select value={settings.fps} onChange={(e) => update("fps", Number(e.target.value) || 10)}>
                    {[5, 10, 15, 20].map((fps) => (
                      <option key={fps} value={fps}>{fps} fps</option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="live-toggle-grid">
                <div className="field">
                  <span>{t("live.config.autoLayout")}</span>
                  <div className="switch-row">
                    <Toggle
                      checked={settings.autoLayout}
                      onChange={(v) => update("autoLayout", v)}
                      label={t("live.config.autoLayout")}
                    />
                    <small>{t("live.config.autoLayoutHint")}</small>
                  </div>
                </div>
                <div className="field">
                  <span>{t("live.config.team")}</span>
                  <div className="switch-row">
                    <Toggle checked={settings.team} onChange={(v) => update("team", v)} label={t("live.config.team")} />
                    <small>{t("live.config.teamHint")}</small>
                  </div>
                </div>
                <div className="field">
                  <span>{t("live.config.llm")}</span>
                  <div className="switch-row">
                    <Toggle checked={settings.llm} onChange={(v) => update("llm", v)} label={t("live.config.llm")} />
                    <small>{t("live.config.llmHint")}</small>
                  </div>
                </div>
              </div>

              {settings.llm ? (
                <div className="form-grid">
                  <label className="field">
                    <span>{t("live.config.llmUrl")}</span>
                    <input
                      type="text"
                      value={settings.llmUrl}
                      onChange={(e) => update("llmUrl", e.target.value)}
                      spellCheck={false}
                    />
                  </label>
                  <label className="field">
                    <span>{t("live.config.llmModel")}</span>
                    <input
                      type="text"
                      value={settings.llmModel}
                      onChange={(e) => update("llmModel", e.target.value)}
                      spellCheck={false}
                    />
                  </label>
                </div>
              ) : null}

              {!settings.autoLayout ? (
                <div className="form-grid">
                  <label className="field">
                    <span>{t("live.config.offset")} dx</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={offsetXDraft}
                      onChange={(e) => {
                        const value = e.target.value;
                        setOffsetXDraft(value);
                        const n = Number(value);
                        if (value.trim() !== "" && value.trim() !== "-" && Number.isFinite(n)) {
                          update("offsetX", Math.max(-400, Math.min(400, Math.round(n))));
                        }
                      }}
                      onBlur={() => commitOffset("offsetX", offsetXDraft, setOffsetXDraft)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                      }}
                    />
                  </label>
                  <label className="field">
                    <span>{t("live.config.offset")} dy</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={offsetYDraft}
                      onChange={(e) => {
                        const value = e.target.value;
                        setOffsetYDraft(value);
                        const n = Number(value);
                        if (value.trim() !== "" && value.trim() !== "-" && Number.isFinite(n)) {
                          update("offsetY", Math.max(-400, Math.min(400, Math.round(n))));
                        }
                      }}
                      onBlur={() => commitOffset("offsetY", offsetYDraft, setOffsetYDraft)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                      }}
                    />
                  </label>
                </div>
              ) : null}

              <details className="details-card live-advanced">
                <summary>
                  <span>{t("live.config.advanced")}</span>
                  <Icon name="chevron" size={16} />
                </summary>
                <div className="form-grid">
                  <label className="field">
                    <span>{t("live.config.modelsBaseUrl")}</span>
                    <input
                      type="text"
                      value={settings.modelsBaseUrl}
                      onChange={(e) => update("modelsBaseUrl", e.target.value)}
                      placeholder="https://github.com/…"
                      spellCheck={false}
                    />
                    <small>{t("live.config.modelsBaseUrlHint")}</small>
                  </label>
                  <label className="field">
                    <span>{t("live.config.ffmpegBaseUrl")}</span>
                    <input
                      type="text"
                      value={settings.ffmpegBaseUrl}
                      onChange={(e) => update("ffmpegBaseUrl", e.target.value)}
                      placeholder="https://github.com/…"
                      spellCheck={false}
                    />
                    <small>{t("live.config.ffmpegBaseUrlHint")}</small>
                  </label>
                  <label className="field">
                    <span>{t("live.config.ffmpegPath")}</span>
                    <input
                      type="text"
                      value={settings.ffmpegPath}
                      onChange={(e) => update("ffmpegPath", e.target.value)}
                      placeholder="ffmpeg"
                      spellCheck={false}
                    />
                    <small>{t("live.config.ffmpegPathHint")}</small>
                  </label>
                  <div className="field">
                    <span>{t("live.config.startOnLaunch")}</span>
                    <div className="switch-row">
                      <Toggle
                        checked={settings.startOnLaunch}
                        onChange={(v) => update("startOnLaunch", v)}
                        label={t("live.config.startOnLaunch")}
                      />
                    </div>
                  </div>
                  <div className="field">
                    <span>{t("live.config.autoRestart")}</span>
                    <div className="switch-row">
                      <Toggle
                        checked={settings.autoRestart}
                        onChange={(v) => update("autoRestart", v)}
                        label={t("live.config.autoRestart")}
                      />
                    </div>
                  </div>
                </div>
                <div className="live-runtime">
                  <div>
                    <span>{t("live.config.runtimeRoot")}</span>
                    <code>{info?.runtimeRoot || "—"}</code>
                  </div>
                  <div>
                    <span>{t("live.config.scriptVersion")}</span>
                    <code>{info?.scriptVersion || "—"}</code>
                  </div>
                  <div>
                    <span>{t("live.config.logPath")}</span>
                    <code>{status?.logPath || info?.logPath || "—"}</code>
                  </div>
                </div>
                <div className="live-actions">
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => void prepare(false)}
                    disabled={busy !== null || running}
                  >
                    {busy === "prepare" ? <Spinner size={14} /> : <Icon name="download" size={15} />}
                    {t("live.config.prepare")}
                  </button>
                  <button
                    type="button"
                    className="btn small ghost"
                    onClick={() => void prepare(true)}
                    disabled={busy !== null || running}
                  >
                    <Icon name="refresh" size={15} />
                    {t("live.config.prepareForce")}
                  </button>
                  {info?.ffmpegDownloadable ? (
                    <button
                      type="button"
                      className="btn small ghost"
                      onClick={() => void downloadFFmpeg(true)}
                      disabled={busy !== null || running}
                    >
                      <Icon name="download" size={15} />
                      {t("live.ffmpeg.redownload")}
                    </button>
                  ) : null}
                </div>
              </details>

              <details className="live-obs-help">
                <summary>{t("live.obs.title")}</summary>
                <ol>
                  <li>{t("live.obs.step1")}</li>
                  <li>{t("live.obs.step2")}</li>
                  <li>{t("live.obs.step3")}</li>
                </ol>
                <p>{t("live.obs.note")}</p>
              </details>
            </>
          ) : (
            <div className="live-loading"><Spinner /></div>
          )}
        </section>

        <section className="card logs-card live-logs">
          <div className="logs-toolbar">
            <div>
              <h3>{t("live.logs.title")}</h3>
              <p className="card-hint">{t("live.logs.hint")}</p>
            </div>
            <div className="logs-actions">
              <button type="button" className="btn small ghost" onClick={() => setStick((v) => !v)}>
                {stick ? t("live.logs.pause") : t("live.logs.resume")}
              </button>
              <button type="button" className="btn small ghost" onClick={() => void act(() => S3SI.openLiveLog())}>
                <Icon name="external" size={15} />
                {t("live.logs.open")}
              </button>
              <button
                type="button"
                className="btn small ghost"
                onClick={() => void act(async () => {
                  await S3SI.clearLiveLogs();
                  setLogs([]);
                }, t("live.logs.cleared"))}
              >
                <Icon name="trash" size={15} />
                {t("live.logs.clear")}
              </button>
            </div>
          </div>
          <div
            className="log-box live-log-box"
            ref={logRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 60);
            }}
          >
            {visibleLogs.length === 0 ? (
              <div className="log-empty">{t("live.logs.empty")}</div>
            ) : (
              visibleLogs.map((entry, i) => (
                <div key={`${entry.at}-${i}`} className={cls("log-line", `stream-${entry.stream}`)}>
                  <span className="log-time">{fmtClock(entry.at)}</span>
                  <span className="log-text">{tb(entry.text)}</span>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- overview

function Overview({
  profile,
  now,
  logs,
  onLogin,
  onSplatnet,
  onRun,
  onToggle,
  onOpenFolder,
  onLogs,
}: {
  profile: ProfileView;
  now: number;
  logs: LogEntry[];
  onLogin: () => void;
  onSplatnet: () => void;
  onRun: () => void;
  onToggle: () => void;
  onOpenFolder: () => void;
  onLogs: () => void;
}) {
  const status = profileStatus(profile);
  const next = parseTime(profile.nextRunAt);
  const nextText = !profile.enabled
    ? t("overview.nextStatusPaused")
    : profile.setupError
      ? t("overview.nextStatusSetup")
      : next === null
        ? t("overview.nextStatusWait")
        : fmtDuration((next - now) / 1000);

  const recent = logs.slice(-7);

  return (
    <div className="overview">
      <section className={cls("status-hero", `tone-${status.tone}`)}>
        <div className="status-hero-text">
          <span className="eyebrow">
            <StatusDot tone={status.tone} />
            {status.label}
          </span>
          <h3>{status.detail}</h3>
          <div className="hero-actions">
            <button
              type="button"
              className="btn small primary"
              onClick={onRun}
              disabled={profile.running || !!profile.setupError}
              title={profile.setupError ? tb(profile.setupError) : undefined}
            >
              {profile.running ? <Spinner size={14} /> : <Icon name="upload" size={15} />}
              {t("overview.uploadNow")}
            </button>
            <button
              type="button"
              className="btn small ghost"
              onClick={onToggle}
              disabled={profile.running}
            >
              <Icon name={profile.enabled ? "pause" : "play"} size={15} />
              {profile.enabled ? t("overview.pauseAuto") : t("overview.resumeAuto")}
            </button>
          </div>
        </div>
        <div className="status-orbit" aria-hidden="true">
          <span className="orbit-ring" />
          <span className="orbit-blob" />
          {profile.running ? <span className="orbit-pulse" /> : null}
        </div>
      </section>

      <div className="stat-grid">
        <StatCard
          label={t("overview.stat.lastSuccess")}
          value={profile.lastSuccessAt ? fmtRelative(profile.lastSuccessAt, now) : "—"}
          hint={profile.lastSuccessAt ? fmtDateTime(profile.lastSuccessAt) : t("overview.stat.lastSuccessNone")}
          tone={profile.lastSuccessAt ? "ok" : "idle"}
        />
        <StatCard
          label={t("overview.stat.nextRun")}
          value={nextText}
          hint={
            profile.setupError
              ? tb(profile.setupError)
              : profile.enabled && next !== null
                ? fmtDateTime(profile.nextRunAt)
                : profile.enabled
                  ? t("overview.stat.nextScheduler")
                  : t("overview.stat.nextResume")
          }
          tone={profile.setupError ? "idle" : profile.enabled ? "info" : "idle"}
        />
        <StatCard
          label={t("overview.stat.lastUploaded")}
          value={profile.lastUploaded > 0 ? tp("overview.uploadedCount", profile.lastUploaded) : "—"}
          hint={profile.lastUploaded > 0 ? t("overview.stat.lastUploadedHint") : t("overview.stat.lastUploadedNone")}
          tone="info"
        />
        <StatCard
          label={t("overview.stat.interval")}
          value={`${profile.intervalMinutes} ${t("settings.minutesUnit")}`}
          hint={profile.enabled ? t("overview.stat.intervalAuto") : t("overview.stat.intervalManual")}
          tone={profile.enabled ? "ok" : "idle"}
        />
      </div>

      {profile.lastError ? (
        <section className="card error-card">
          <div className="error-card-head">
            <Icon name="alert" size={18} />
            <strong>{t("overview.lastErrorTitle")}</strong>
          </div>
          <p>{tb(profile.lastError)}</p>
          <button type="button" className="btn small ghost" onClick={onLogs}>
            <Icon name="terminal" size={15} />
            {t("overview.viewLogs")}
          </button>
        </section>
      ) : null}

      <div className="overview-grid">
        <section className="card info-card">
          <div className="card-head">
            <h3>{t("overview.accountExport")}</h3>
            <button type="button" className="text-btn" onClick={onLogin} disabled={profile.running}>
              {profile.hasGToken ? t("profile.relogin") : t("overview.goLogin")}
            </button>
          </div>

          <div className="info-row">
            <span className="info-label">{t("overview.nintendoLogin")}</span>
            <span className="chip-list">
              <span className={cls("chip", profile.hasSessionToken && "chip-ok")}>
                {profile.hasSessionToken ? t("overview.sessionSaved") : t("overview.notLoggedIn")}
              </span>
              <span className={cls("chip", profile.hasGToken && "chip-ok")}>
                {profile.hasGToken ? t("overview.splatnetOnline") : t("overview.missingSplatnetToken")}
              </span>
              {profile.nxapiConsent ? <span className="chip chip-muted">{t("overview.nxapiConsent")}</span> : null}
            </span>
          </div>

          <div className="info-row">
            <span className="info-label">{t("overview.exportTargets")}</span>
            <span className="chip-list">
              {profile.exporters.length === 0 ? (
                <span className="chip">{t("overview.notFilled")}</span>
              ) : (
                profile.exporters.map((e) => (
                  <span key={e} className="chip chip-accent">
                    {EXPORTERS[e] ? t(EXPORTERS[e].labelKey) : e}
                  </span>
                ))
              )}
            </span>
          </div>

          <div className="info-row">
            <span className="info-label">{t("overview.statInkKey")}</span>
            <span className="info-value">
              {profile.statInkApiKey ? maskKey(profile.statInkApiKey) : profile.tokenFile ? t("overview.externalTokenFile") : t("overview.notFilled")}
            </span>
          </div>

          <div className="info-row">
            <span className="info-label">{t("overview.dataDir")}</span>
            <span className="info-value path-value">
              {profile.profilePath}
              <button type="button" className="mini-btn" onClick={onOpenFolder}>
                <Icon name="folder" size={13} />
                {t("overview.open")}
              </button>
            </span>
          </div>

          <div className="info-actions">
            <button type="button" className="btn small" onClick={onSplatnet} disabled={!profile.hasGToken}>
              <Icon name="external" size={15} />
              {t("overview.openSplatnet")}
            </button>
          </div>
        </section>

        <section className="card recent-card">
          <div className="card-head">
            <h3>{t("overview.recentRuns")}</h3>
            <button type="button" className="text-btn" onClick={onLogs}>
              {t("overview.allLogs")}
            </button>
          </div>
          {recent.length === 0 ? (
            <div className="recent-empty">
              <Icon name="terminal" size={22} />
              <p>{t("overview.noRuns")}</p>
            </div>
          ) : (
            <div className="mini-log">
              {recent.map((entry, i) => (
                <div key={`${entry.at}-${i}`} className={cls("mini-log-line", `stream-${entry.stream}`)}>
                  <span>{fmtClock(entry.at)}</span>
                  <p>{tb(entry.text)}</p>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function maskKey(key: string): string {
  if (key.length <= 8) return t("overview.maskFilled");
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

function StatCard({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint: string;
  tone: "ok" | "info" | "idle";
}) {
  return (
    <section className={cls("card stat-card", `stat-${tone}`)}>
      <span className="stat-label">{label}</span>
      <strong className="stat-value">{value}</strong>
      <span className="stat-hint">{hint}</span>
    </section>
  );
}

// ---------------------------------------------------------------- updates

function UpdateDialog({
  runtime,
  appInfo,
  onClose,
  notify,
  refreshRuntime,
  innerRef,
}: {
  runtime: RuntimeView | null;
  appInfo: AppInfo | null;
  onClose: () => void;
  notify: (kind: Toast["kind"], message: string) => void;
  refreshRuntime: () => Promise<void>;
  innerRef: React.RefObject<HTMLDivElement | null>;
}) {
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [repo, setRepo] = useState(runtime?.repo ?? "");
  const [auto, setAuto] = useState(runtime?.autoCheckUpdate ?? true);
  const [loginMode, setLoginMode] = useState(
    runtime?.loginMode ?? (appInfo?.platform === "darwin" ? "external" : "embedded"),
  );
  const [loginModeBusy, setLoginModeBusy] = useState(false);
  const [language, setLanguageState] = useState<LanguagePreference>(
    runtime?.languagePreference && isLanguagePreference(runtime.languagePreference)
      ? runtime.languagePreference
      : "system",
  );
  const [languageBusy, setLanguageBusy] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setRepo(runtime?.repo ?? "");
    setAuto(runtime?.autoCheckUpdate ?? true);
    setLoginMode(runtime?.loginMode ?? (appInfo?.platform === "darwin" ? "external" : "embedded"));
    if (runtime?.languagePreference && isLanguagePreference(runtime.languagePreference)) {
      setLanguageState(runtime.languagePreference);
    }
  }, [
    runtime?.repo,
    runtime?.autoCheckUpdate,
    runtime?.loginMode,
    runtime?.languagePreference,
  ]);

  const changeLanguage = async (value: string) => {
    if (!isLanguagePreference(value)) return;
    const previous = language;
    const previousResolved = getLanguage();
    setLanguageState(value);
    if (value !== "system") setLanguage(value);
    setLanguageBusy(true);
    try {
      await S3SI.setLanguage(value);
      await refreshRuntime();
      notify("success", t("update.languageUpdated"));
    } catch (err) {
      setLanguageState(previous);
      setLanguage(previousResolved);
      notify("error", errText(err));
    } finally {
      setLanguageBusy(false);
    }
  };

  const changeLoginMode = async (mode: string) => {
    const previous = loginMode;
    setLoginMode(mode);
    setLoginModeBusy(true);
    try {
      await S3SI.setLoginMode(mode);
      await refreshRuntime();
      notify("success", t("update.settingsSaved"));
    } catch (err) {
      setLoginMode(previous);
      notify("error", errText(err));
    } finally {
      setLoginModeBusy(false);
    }
  };

  const check = async () => {
    setChecking(true);
    try {
      const r = await S3SI.checkS3siUpdate();
      setInfo(r);
      if (r.available) notify("info", t("update.s3siAvailableToast", { version: r.latest }));
      else notify("success", t("update.s3siLatestToast"));
      await refreshRuntime();
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setChecking(false);
    }
  };

  const install = async () => {
    setInstalling(true);
    try {
      const r = await S3SI.installS3siUpdate();
      setInfo(r);
      notify("success", t("update.s3siUpdatedToast"));
      await refreshRuntime();
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setInstalling(false);
    }
  };

  const saveSettings = async () => {
    setSaving(true);
    try {
      await S3SI.setUpdateRepo(repo.trim());
      await S3SI.setAutoCheckUpdate(auto);
      await refreshRuntime();
      notify("success", t("update.settingsSaved"));
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title={t("update.title")} subtitle={t("update.subtitle")} onClose={onClose} wide>
      <div className="update-dialog" ref={innerRef}>
        <section className="card runtime-card">
          <div className="runtime-head">
            <div>
              <span className="eyebrow">{t("update.runtimeTitle")}</span>
              <h3>s3si {runtime?.s3siVersion || t("update.notInstalled")}</h3>
              <p>{runtime?.s3siSource ? tb(runtime.s3siSource) : t("update.waitingInit")}</p>
            </div>
            <span className={cls("runtime-badge", runtime?.updateAvailable && "has-update")}>
              {runtime?.updateAvailable ? t("update.hasUpdate") : t("update.ready")}
            </span>
          </div>
          <dl className="runtime-list">
            <div>
              <dt>Deno</dt>
              <dd>{runtime?.denoVersion || t("common.unknown")}</dd>
            </div>
            <div>
              <dt>GUI</dt>
              <dd>v{appInfo?.version || runtime?.shellVersion || "0.0.0"}</dd>
            </div>
            <div>
              <dt>{t("update.denoPath")}</dt>
              <dd className="mono">{runtime?.denoPath || "—"}</dd>
            </div>
            <div>
              <dt>{t("update.s3siPath")}</dt>
              <dd className="mono">{runtime?.s3siPath || "—"}</dd>
            </div>
            <div>
              <dt>{t("update.dataDir")}</dt>
              <dd className="mono">{runtime?.dataDir || "—"}</dd>
            </div>
          </dl>
          <div className="runtime-actions">
            <button type="button" className="btn small" onClick={() => void S3SI.openDataDir()}>
              <Icon name="folder" size={15} />
              {t("update.openDataDir")}
            </button>
          </div>
        </section>

        <section className="card update-section">
          <h3>{t("update.loginSection")}</h3>
          <div className="form-grid">
            <label className="field">
              <span>{t("update.loginMode")}</span>
              <select
                value={loginMode}
                onChange={(e) => void changeLoginMode(e.target.value)}
                disabled={loginModeBusy}
              >
                {LOGIN_MODES.map((item) => (
                  <option key={item.value} value={item.value}>
                    {t(item.labelKey)}
                  </option>
                ))}
              </select>
              <small>{t(LOGIN_MODES.find((item) => item.value === loginMode)?.hintKey ?? "loginMode.external.hint")}</small>
            </label>
          </div>
          <p className="card-hint">{t("update.loginSharedHint")}</p>
        </section>

        <section className="card update-section">
          <h3>{t("update.languageSection")}</h3>
          <div className="form-grid">
            <label className="field">
              <span>{t("update.languageLabel")}</span>
              <select
                value={language}
                onChange={(e) => void changeLanguage(e.target.value)}
                disabled={languageBusy}
              >
                {LANGUAGES.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label ?? (item.labelKey ? t(item.labelKey) : item.value)}
                  </option>
                ))}
              </select>
              <small>{t("update.languageHint")}</small>
            </label>
          </div>
        </section>

        <section className="card update-section">
          <div className="card-head">
            <div>
              <h3>{t("update.s3siSection")}</h3>
              <p className="card-hint">{t("update.s3siHint")}</p>
            </div>
            <button type="button" className="btn small" onClick={() => void check()} disabled={checking || installing}>
              {checking ? <Spinner size={14} /> : <Icon name="refresh" size={15} />}
              {t("update.check")}
            </button>
          </div>
          {info ? (
            info.available ? (
              <div className="update-available">
                <div>
                  <strong>{t("update.newVersion", { version: info.latest })}</strong>
                  <p>{t("update.currentVersion", { version: info.current || runtime?.s3siVersion || t("common.unknown") })}</p>
                </div>
                <button type="button" className="btn small primary" onClick={() => void install()} disabled={installing}>
                  {installing ? <Spinner size={14} /> : <Icon name="download" size={15} />}
                  {installing ? t("update.updating") : t("update.updateNow")}
                </button>
              </div>
            ) : (
              <p className="update-ok">
                <Icon name="check" size={16} />
                {t("update.upToDate")}
              </p>
            )
          ) : (
            <p className="card-hint">{t("update.s3siCheckHint")}</p>
          )}
          {info?.notes ? <pre className="release-notes">{info.notes}</pre> : null}
        </section>

        <section className="card update-section">
          <div className="card-head">
            <div>
              <h3>{t("update.shellSection")}</h3>
              <p className="card-hint">{t("update.shellHint")}</p>
            </div>
            <button
              type="button"
              className="btn small"
              onClick={() => {
                S3SI.checkGUIUpdate();
                onClose();
              }}
            >
              <Icon name="refresh" size={15} />
              {t("update.checkShell")}
            </button>
          </div>
        </section>

        <section className="card update-section">
          <h3>{t("update.sourceSection")}</h3>
          <div className="form-grid">
            <label className="field">
              <span>{t("update.githubRepo")}</span>
              <input
                type="text"
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
                placeholder="owner/repo"
                spellCheck={false}
              />
            </label>
            <div className="field">
              <span>{t("update.autoCheck")}</span>
              <div className="switch-row">
                <Toggle checked={auto} onChange={setAuto} label={t("update.autoCheckLabel")} />
                <small>{t("update.autoCheckHint")}</small>
              </div>
            </div>
          </div>
          <div className="form-actions">
            <button type="button" className="btn small primary" onClick={() => void saveSettings()} disabled={saving}>
              {saving ? <Spinner size={14} /> : <Icon name="check" size={15} />}
              {t("common.save")}
            </button>
          </div>
        </section>
      </div>
    </Modal>
  );
}
