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
  type LogEntry,
  type LoginUpdate,
  type ProfileInput,
  type ProfileView,
  type RuntimeView,
  type ShellUpdate,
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
  | "copy";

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
  }, [tab, selectedId]);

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
          {!selected ? (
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
  const [shell, setShell] = useState<ShellUpdate | null>(null);
  const [shellBusy, setShellBusy] = useState(false);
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

  const checkShell = async () => {
    setShellBusy(true);
    try {
      const r = await S3SI.checkShellUpdate();
      setShell(r);
      if (!r.available) notify("success", t("update.shellLatestToast"));
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setShellBusy(false);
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
            <button type="button" className="btn small" onClick={() => void checkShell()} disabled={shellBusy}>
              {shellBusy ? <Spinner size={14} /> : <Icon name="refresh" size={15} />}
              {t("update.checkShell")}
            </button>
          </div>
          {shell ? (
            shell.available ? (
              <div className="update-available">
                <div>
                  <strong>{t("update.shellAvailable", { version: shell.latest })}</strong>
                  <p>{t("update.currentVersion", { version: shell.current })}</p>
                </div>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => void S3SI.openURL(shell.url)}
                >
                  <Icon name="external" size={15} />
                  {t("update.openRelease")}
                </button>
              </div>
            ) : (
              <p className="update-ok">
                <Icon name="check" size={16} />
                {t("update.shellLatestToast")}
              </p>
            )
          ) : (
            <p className="card-hint">{t("update.shellCheckHint")}</p>
          )}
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
