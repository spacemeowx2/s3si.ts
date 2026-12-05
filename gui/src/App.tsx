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
  const t = parseTime(iso);
  if (t === null) return "—";
  const diff = Math.round((now - t) / 1000);
  if (diff < 15) return "刚刚";
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 86400 * 2) return `昨天 ${clock(t)}`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)} 天前`;
  return new Date(t).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

function fmtClock(iso: string): string {
  const t = parseTime(iso);
  if (t === null) return "—";
  return clock(t);
}

function clock(t: number): string {
  return new Date(t).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtDateTime(iso: string): string {
  const t = parseTime(iso);
  if (t === null) return "—";
  return new Date(t).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtDuration(seconds: number): string {
  if (seconds <= 0) return "即将开始";
  const s = Math.floor(seconds % 60);
  const m = Math.floor((seconds / 60) % 60);
  const h = Math.floor(seconds / 3600);
  if (h > 0) return `${h} 小时 ${m} 分后`;
  if (m > 0) return `${m} 分 ${s} 秒后`;
  return `${s} 秒后`;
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
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return "操作失败，请查看日志";
}

function shortVersion(v: string): string {
  if (!v) return "…";
  const match = v.match(/^\d+(?:\.\d+){0,2}/);
  return match ? match[0] : v.slice(0, 14);
}

const EXPORTERS: Record<string, { label: string; hint: string }> = {
  "stat.ink": { label: "stat.ink", hint: "上传对战记录到 stat.ink" },
  splashcat: { label: "Splashcat", hint: "上传到 Splashcat 并生成战绩图" },
  file: { label: "本地文件", hint: "把对战 JSON 写入 export 目录" },
};

const ALL_EXPORTERS = ["stat.ink", "splashcat", "file"];

const LOGIN_MODES: Array<[string, string, string]> = [
  ["external", "默认浏览器", "登录后把 npf71… 回调链接粘贴回 s3si"],
  ["embedded", "内嵌窗口", "在应用内打开 Nintendo 登录页"],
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
    return { tone: "run", label: "正在上传", detail: "s3si.ts 正在读取并上传对战记录。" };
  }
  if (!p.enabled) {
    return { tone: "idle", label: "已暂停", detail: "自动上传已暂停，仍可手动上传。" };
  }
  if (!p.hasGToken && !p.hasSessionToken) {
    return { tone: "warn", label: "尚未登录", detail: "登录 Nintendo 账号后才会开始自动上传。" };
  }
  if (!p.hasGToken) {
    return { tone: "warn", label: "等待令牌", detail: "已保存 Session Token，请完成一次登录以取得 SplatNet 令牌。" };
  }
  if (p.setupError) {
    return { tone: "warn", label: "等待配置", detail: p.setupError };
  }
  if (p.lastError) {
    return { tone: "error", label: "上次上传失败", detail: p.lastError };
  }
  if (p.lastSuccessAt) {
    return { tone: "ok", label: "运行正常", detail: "定时上传已启用，等待下一场对战数据。" };
  }
  return { tone: "idle", label: "准备就绪", detail: "点“立即上传”进行第一次上传。" };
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
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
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
    void S3SI.openURL(url).catch((err) => notify("error", `无法打开 ${host}：${errText(err)}`));
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!form.name.trim()) {
      onError("名称不能为空");
      return;
    }
    if (form.exporters.length === 0) {
      onError("至少选择一个导出目标");
      return;
    }
    setBusy(true);
    try {
      const saved = await S3SI.saveProfile(form);
      onSaved(saved);
      notify("success", "设置已保存");
    } catch (err) {
      onError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="settings" onSubmit={submit}>
      <section className="card form-card">
        <h3>基本设置</h3>
        <div className="form-grid">
          <label className="field">
            <span>Profile 名称</span>
            <input
              type="text"
              value={form.name}
              onChange={(e) => set("name", e.target.value)}
              placeholder="例如：小鱿鱼"
              maxLength={60}
            />
          </label>
          <label className="field">
            <span>上传间隔</span>
            <div className="input-suffix">
              <input
                type="number"
                min={1}
                max={1440}
                value={form.intervalMinutes}
                onChange={(e) => set("intervalMinutes", Number(e.target.value) || 1)}
              />
              <em>分钟</em>
            </div>
          </label>
          <div className="field">
            <span>自动上传</span>
            <div className="switch-row">
              <Toggle
                checked={form.enabled}
                onChange={(v) => set("enabled", v)}
                label="自动上传"
              />
              <small>{form.enabled ? "按间隔自动检查并上传新对战" : "只在你手动点击时上传"}</small>
            </div>
          </div>
          <label className="field">
            <span>SplatNet 语言</span>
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
              <small>Splashcat 需要英文名称数据，使用 Splashcat 时会自动设为 English (US)。</small>
            ) : null}
          </label>
        </div>
      </section>

      <section className="card form-card">
        <h3>导出目标</h3>
        <p className="card-hint">一次上传可以同时写入多个目标。</p>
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
                  <strong>{meta?.label ?? name}</strong>
                  <small>{meta?.hint}</small>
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
                title="在浏览器中打开 stat.ink 个人设置"
              >
                获取
                <Icon name="external" size={12} />
              </button>
            </div>
            <input
              id="statInkApiKey"
              type={showKeys ? "text" : "password"}
              value={form.statInkApiKey}
              onChange={(e) => set("statInkApiKey", e.target.value)}
              placeholder="从 stat.ink 个人设置中获取"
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
                title="在浏览器中打开 Splashcat 设置页"
              >
                获取
                <Icon name="external" size={12} />
              </button>
            </div>
            <input
              id="splashcatApiKey"
              type={showKeys ? "text" : "password"}
              value={form.splashcatApiKey}
              onChange={(e) => set("splashcatApiKey", e.target.value)}
              placeholder="可选"
              autoComplete="off"
            />
          </div>
        </div>
        <label className="inline-check">
          <input type="checkbox" checked={showKeys} onChange={(e) => setShowKeys(e.target.checked)} />
          显示密钥
        </label>
      </section>

      <details className="card form-card details-card">
        <summary>
          <span>高级设置</span>
          <Icon name="chevron" size={16} />
        </summary>
        <div className="form-grid">
          <label className="field">
            <span>外部令牌文件</span>
            <input
              type="text"
              value={form.tokenFile}
              onChange={(e) => set("tokenFile", e.target.value)}
              placeholder="例如 ./tokens.json（可选）"
            />
            <small>使用 nxapi / STU 生成的令牌文件时，填这里可以跳过网页登录。</small>
          </label>
          <label className="field">
            <span>文件导出目录</span>
            <input
              type="text"
              value={form.fileExportPath}
              onChange={(e) => set("fileExportPath", e.target.value)}
              placeholder="./export"
            />
          </label>
          <label className="field">
            <span>缓存目录</span>
            <input
              type="text"
              value={form.cacheDir}
              onChange={(e) => set("cacheDir", e.target.value)}
              placeholder="./cache"
            />
          </label>
          <label className="field">
            <span>nxapi Client ID</span>
            <input
              type="text"
              value={form.nxapiClientId}
              onChange={(e) => set("nxapiClientId", e.target.value)}
              placeholder="留空使用 s3si.ts 默认值"
            />
            <small>只有自建 nxapi 客户端时才需要修改。</small>
          </label>
        </div>
      </details>

      <div className="form-actions">
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? <Spinner /> : <Icon name="check" />}
          保存设置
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
        notify(kind, n.message);
      }),
      events.loginState.on((u) => {
        setLoginState(u);
        if (u.state === "success") {
          notify("success", "登录成功，SplatNet 令牌已更新");
          setManualUrl("");
        } else if (u.state === "error") {
          notify("error", u.message);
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
      const t = window.setTimeout(() => setLoginState(null), loginState.state === "success" ? 1400 : 600);
      return () => window.clearTimeout(t);
    }
  }, [loginState]);

  const selectedStatus = selected ? profileStatus(selected) : null;

  const createProfile = async (e: FormEvent) => {
    e.preventDefault();
    if (createBusy) return;
    setCreateBusy(true);
    try {
      const p = await S3SI.createProfile(newName.trim() || "新 Profile");
      // The backend also broadcasts the new list through profilesChanged;
      // don't append optimistically or the profile can appear twice.
      await refreshProfiles();
      setSelectedId(p.id);
      setCreating(false);
      setNewName("");
      setTab("settings");
      notify("success", "已创建 profile，先填写导出设置并登录");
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
      message: "正在准备 Nintendo 登录…",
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
    runAction(() => S3SI.setEnabled(p.id, !p.enabled), p.enabled ? "已暂停自动上传" : "已恢复自动上传");

  const confirmDelete = async () => {
    if (!deleteFor || deleteBusy) return;
    setDeleteBusy(true);
    try {
      await S3SI.deleteProfile(deleteFor.id);
      setDeleteFor(null);
      await refreshProfiles();
      notify("info", "已删除 profile");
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
        {manualBusy ? <Spinner size={14} /> : "提交"}
      </button>
    </div>
  );

  return (
    <div className="app">
      <header className="titlebar">
        <div className="brand">
          <span className="logo" aria-hidden="true">
            <span />
          </span>
          <span className="brand-name">s3si</span>
          <span className="brand-sub">Splatoon 3 自动上传</span>
        </div>
        <div className="titlebar-actions">
          <button
            type="button"
            className="runtime-pill"
            onClick={() => setUpdateOpen(true)}
            title="运行时与更新"
          >
            <span className={cls("status-dot", runtime?.updateAvailable ? "tone-warn" : "tone-ok")} />
            s3si {shortVersion(runtime?.s3siVersion ?? "")}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setUpdateOpen(true)}
            title="设置与更新"
            aria-label="设置与更新"
          >
            <Icon name="settings" />
          </button>
        </div>
      </header>

      <div className="shell">
        <aside className="sidebar">
          <div className="sidebar-head">
            <div>
              <h1>Profiles</h1>
              <span className="sidebar-count">{profiles.length} 个账号</span>
            </div>
            <div className="sidebar-head-actions">
              <button type="button" className="icon-btn" onClick={() => void importProfile()} title="导入 profile.json">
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
                      {status.tone === "run" ? "正在上传…" : p.setupError ? "等待配置" : p.lastSuccessAt ? `${fmtRelative(p.lastSuccessAt, now)}上传` : status.label}
                    </span>
                  </span>
                  {p.running ? <Spinner size={14} /> : null}
                </button>
              );
            })}

            {profiles.length === 0 ? (
              <div className="sidebar-empty">
                <p>还没有 profile。</p>
                <p>创建一个来开始自动上传。</p>
              </div>
            ) : null}
          </div>

          <button type="button" className="new-profile" onClick={() => setCreating(true)}>
            <span className="new-profile-icon">
              <Icon name="plus" size={16} />
            </span>
            新建 Profile
          </button>

          <div className="sidebar-foot">
            <button type="button" className="foot-link" onClick={() => void runAction(() => S3SI.openDataDir())}>
              <Icon name="folder" size={14} />
              数据目录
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
              <h2>开始自动上传战绩</h2>
              <p>每个 profile 对应一个 Nintendo 账号，可以同时登录多个账号，分别设置上传间隔与导出目标。</p>
              <div className="empty-actions">
                <button type="button" className="btn primary" onClick={() => setCreating(true)}>
                  <Icon name="plus" />
                  新建 Profile
                </button>
                <button type="button" className="btn ghost" onClick={() => void importProfile()}>
                  <Icon name="download" />
                  导入配置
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
                      每 {selected.intervalMinutes} 分钟
                      <span className="dot-sep">·</span>
                      {selected.exporters.map((e) => EXPORTERS[e]?.label ?? e).join(" / ") || "未设置导出目标"}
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
                    {selected.hasGToken ? "重新登录" : "登录 Nintendo"}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void runAction(() => S3SI.openSplatnet(selected.id))}
                    disabled={!selected.hasGToken}
                    title={selected.hasGToken ? "打开鱿鱼圈" : "登录后才能打开"}
                  >
                    <Icon name="external" />
                    鱿鱼圈
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void runAction(() => S3SI.runNow(selected.id))}
                    disabled={selected.running}
                  >
                    {selected.running ? <Spinner /> : <Icon name="upload" />}
                    {selected.running ? "上传中…" : "立即上传"}
                  </button>
                  <button
                    type="button"
                    className="icon-btn danger-hover"
                    onClick={() => setDeleteFor(selected)}
                    title="删除 profile"
                    aria-label="删除 profile"
                  >
                    <Icon name="trash" />
                  </button>
                </div>
              </div>

              <nav className="tabs">
                <button type="button" className={cls("tab", tab === "overview" && "active")} onClick={() => setTab("overview")}>
                  概览
                </button>
                <button type="button" className={cls("tab", tab === "settings" && "active")} onClick={() => setTab("settings")}>
                  设置
                </button>
                <button type="button" className={cls("tab", tab === "logs" && "active")} onClick={() => setTab("logs")}>
                  日志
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
                        <h3>运行日志</h3>
                        <p className="card-hint">每次上传的输出都会保存在 profile 目录。</p>
                      </div>
                      <div className="logs-actions">
                        <button
                          type="button"
                          className="btn small ghost"
                          onClick={() => void runAction(() => S3SI.openLogFile(selected.id))}
                        >
                          <Icon name="external" size={15} />
                          打开日志文件
                        </button>
                        <button
                          type="button"
                          className="btn small ghost"
                          onClick={() =>
                            void runAction(async () => {
                              await S3SI.clearLogs(selected.id);
                              setLogs([]);
                            }, "日志已清空")
                          }
                        >
                          <Icon name="trash" size={15} />
                          清空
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
                        <div className="log-empty">还没有日志。上传或登录后会显示在这里。</div>
                      ) : (
                        logs.map((entry, i) => (
                          <div key={`${entry.at}-${i}`} className={cls("log-line", `stream-${entry.stream}`)}>
                            <span className="log-time">{fmtClock(entry.at)}</span>
                            <span className="log-text">{entry.text}</span>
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
          title="新建 Profile"
          subtitle="每个 profile 对应一个 Nintendo 账号。"
          onClose={() => {
            if (!createBusy) {
              setCreating(false);
              setNewName("");
            }
          }}
        >
          <form className="create-form" onSubmit={createProfile}>
            <label className="field">
              <span>名称</span>
              <input
                autoFocus
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="例如：小鱿鱼"
                maxLength={60}
              />
            </label>
            <p className="modal-hint">创建后请先填写导出设置并登录 Nintendo 账号。</p>
            <div className="modal-actions">
              <button type="button" className="btn ghost" onClick={() => setCreating(false)} disabled={createBusy}>
                取消
              </button>
              <button type="submit" className="btn primary" disabled={createBusy}>
                {createBusy ? <Spinner /> : <Icon name="plus" />}
                创建
              </button>
            </div>
          </form>
        </Modal>
      ) : null}

      {consentFor ? (
        <Modal
          title="登录说明"
          subtitle="登录会使用第三方 nxapi 服务。"
          onClose={() => setConsentFor(null)}
        >
          <div className="consent">
            <div className="consent-icon">
              <Icon name="shield" size={26} />
            </div>
            <p>
              登录过程使用第三方服务{" "}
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
              ，用于为 SplatNet 3 请求签名与解密。
            </p>
            <ul>
              <li>会发送到 nxapi：Nintendo Account ID、ID token、Coral token，以及 Coral API 请求与响应数据。</li>
              <li>不会发送到 nxapi：你的 Nintendo 密码和 session token。</li>
            </ul>
            <p className="consent-note">
              当前登录方式：
              {runtime?.loginMode === "embedded" ? "内嵌窗口" : "默认浏览器"}
              ，可在「设置与更新 → Nintendo 登录」中切换。
            </p>
            <p className="consent-note">选择“同意并继续”后，这个 profile 会记住你的同意状态。</p>
          </div>
          <div className="modal-actions">
            <button type="button" className="btn ghost" onClick={() => setConsentFor(null)}>
              取消
            </button>
            <button type="button" className="btn primary" onClick={() => void acceptConsent()}>
              <Icon name="check" />
              同意并继续
            </button>
          </div>
        </Modal>
      ) : null}

      {loginState ? (
        <Modal
          title="登录 Nintendo"
          subtitle={loginProfile ? `正在为 ${loginProfile.name} 登录` : undefined}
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
                <strong>{loginState.message}</strong>
                <p>
                  {loginState.state === "waiting"
                    ? loginState.mode === "external"
                      ? "已用默认浏览器打开登录页。登录后浏览器会跳到 npf71… 地址，复制整条链接粘贴到下方。"
                      : "在弹出的 Nintendo 窗口中登录，完成后会自动返回。"
                    : loginState.state === "success"
                      ? "SplatNet 令牌已更新。"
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
                    {loginState.mode === "external" ? "重新打开浏览器" : "重新打开登录页"}
                  </button>
                ) : null}
                {loginState.mode === "external" ? (
                  <div className="manual-login">
                    <p className="manual-hint">
                      登录完成后，复制浏览器地址栏里 npf71b963c1b7b6d119://auth#session_token_code=…
                      开头的整条链接：
                    </p>
                    {manualCallbackForm}
                  </div>
                ) : (
                  <details className="manual-login">
                    <summary>登录窗口没有自动完成？手动粘贴回调链接</summary>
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
                  取消登录
                </button>
              ) : (
                <button type="button" className="btn" onClick={() => setLoginState(null)}>
                  关闭
                </button>
              )}
              {loginState.state === "error" && loginProfile ? (
                <button type="button" className="btn primary" onClick={() => beginLogin(loginProfile)}>
                  <Icon name="refresh" />
                  重试
                </button>
              ) : null}
            </div>
          </div>
        </Modal>
      ) : null}

      {deleteFor ? (
        <Modal
          title={`删除“${deleteFor.name}”？`}
          subtitle="profile 目录、令牌与日志都会被移到回收站。"
          onClose={() => {
            if (!deleteBusy) setDeleteFor(null);
          }}
        >
          <div className="danger-card">
            <Icon name="alert" size={22} />
            <div>
              <strong>这个操作无法从 s3si 里撤销。</strong>
              <p>如果你还想保留账号数据，请先取消并备份 profile 目录。</p>
            </div>
          </div>
          <div className="modal-actions">
            <button type="button" className="btn ghost" onClick={() => setDeleteFor(null)} disabled={deleteBusy}>
              取消
            </button>
            <button type="button" className="btn danger" onClick={() => void confirmDelete()} disabled={deleteBusy}>
              {deleteBusy ? <Spinner /> : <Icon name="trash" />}
              删除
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
        {toasts.map((t) => (
          <div key={t.id} className={cls("toast", `toast-${t.kind}`)}>
            <span className="toast-icon">
              {t.kind === "success" ? <Icon name="check" size={16} /> : null}
              {t.kind === "error" ? <Icon name="alert" size={16} /> : null}
              {t.kind === "info" ? <Icon name="info" size={16} /> : null}
            </span>
            <span>{t.message}</span>
            <button
              type="button"
              className="toast-close"
              onClick={() => setToasts((list) => list.filter((x) => x.id !== t.id))}
              aria-label="关闭提示"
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
    ? "已暂停"
    : profile.setupError
      ? "等待配置"
      : next === null
        ? "等待安排"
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
              title={profile.setupError || undefined}
            >
              {profile.running ? <Spinner size={14} /> : <Icon name="upload" size={15} />}
              立即上传
            </button>
            <button
              type="button"
              className="btn small ghost"
              onClick={onToggle}
              disabled={profile.running}
            >
              <Icon name={profile.enabled ? "pause" : "play"} size={15} />
              {profile.enabled ? "暂停自动上传" : "恢复自动上传"}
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
          label="上次成功上传"
          value={profile.lastSuccessAt ? fmtRelative(profile.lastSuccessAt, now) : "—"}
          hint={profile.lastSuccessAt ? fmtDateTime(profile.lastSuccessAt) : "还没有成功记录"}
          tone={profile.lastSuccessAt ? "ok" : "idle"}
        />
        <StatCard
          label="下次自动上传"
          value={nextText}
          hint={
            profile.setupError
              ? profile.setupError
              : profile.enabled && next !== null
                ? fmtDateTime(profile.nextRunAt)
                : profile.enabled
                  ? "调度器准备中"
                  : "恢复后重新计时"
          }
          tone={profile.setupError ? "idle" : profile.enabled ? "info" : "idle"}
        />
        <StatCard
          label="上次上传条数"
          value={profile.lastUploaded > 0 ? `${profile.lastUploaded} 条` : "—"}
          hint={profile.lastUploaded > 0 ? "最近一次成功运行" : "还没有上传数据"}
          tone="info"
        />
        <StatCard
          label="上传间隔"
          value={`${profile.intervalMinutes} 分钟`}
          hint={profile.enabled ? "自动模式已启用" : "当前为手动模式"}
          tone={profile.enabled ? "ok" : "idle"}
        />
      </div>

      {profile.lastError ? (
        <section className="card error-card">
          <div className="error-card-head">
            <Icon name="alert" size={18} />
            <strong>上次运行出错</strong>
          </div>
          <p>{profile.lastError}</p>
          <button type="button" className="btn small ghost" onClick={onLogs}>
            <Icon name="terminal" size={15} />
            查看日志
          </button>
        </section>
      ) : null}

      <div className="overview-grid">
        <section className="card info-card">
          <div className="card-head">
            <h3>账号与导出</h3>
            <button type="button" className="text-btn" onClick={onLogin} disabled={profile.running}>
              {profile.hasGToken ? "重新登录" : "去登录"}
            </button>
          </div>

          <div className="info-row">
            <span className="info-label">Nintendo 登录</span>
            <span className="chip-list">
              <span className={cls("chip", profile.hasSessionToken && "chip-ok")}>
                {profile.hasSessionToken ? "Session 已保存" : "未登录"}
              </span>
              <span className={cls("chip", profile.hasGToken && "chip-ok")}>
                {profile.hasGToken ? "SplatNet 在线" : "缺少 SplatNet 令牌"}
              </span>
              {profile.nxapiConsent ? <span className="chip chip-muted">nxapi 已同意</span> : null}
            </span>
          </div>

          <div className="info-row">
            <span className="info-label">导出目标</span>
            <span className="chip-list">
              {profile.exporters.length === 0 ? (
                <span className="chip">未设置</span>
              ) : (
                profile.exporters.map((e) => (
                  <span key={e} className="chip chip-accent">
                    {EXPORTERS[e]?.label ?? e}
                  </span>
                ))
              )}
            </span>
          </div>

          <div className="info-row">
            <span className="info-label">stat.ink Key</span>
            <span className="info-value">
              {profile.statInkApiKey ? maskKey(profile.statInkApiKey) : profile.tokenFile ? "使用外部令牌文件" : "未填写"}
            </span>
          </div>

          <div className="info-row">
            <span className="info-label">数据目录</span>
            <span className="info-value path-value">
              {profile.profilePath}
              <button type="button" className="mini-btn" onClick={onOpenFolder}>
                <Icon name="folder" size={13} />
                打开
              </button>
            </span>
          </div>

          <div className="info-actions">
            <button type="button" className="btn small" onClick={onSplatnet} disabled={!profile.hasGToken}>
              <Icon name="external" size={15} />
              打开鱿鱼圈
            </button>
          </div>
        </section>

        <section className="card recent-card">
          <div className="card-head">
            <h3>最近运行</h3>
            <button type="button" className="text-btn" onClick={onLogs}>
              全部日志
            </button>
          </div>
          {recent.length === 0 ? (
            <div className="recent-empty">
              <Icon name="terminal" size={22} />
              <p>还没有运行记录。</p>
            </div>
          ) : (
            <div className="mini-log">
              {recent.map((entry, i) => (
                <div key={`${entry.at}-${i}`} className={cls("mini-log-line", `stream-${entry.stream}`)}>
                  <span>{fmtClock(entry.at)}</span>
                  <p>{entry.text}</p>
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
  if (key.length <= 8) return "已填写";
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
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setRepo(runtime?.repo ?? "");
    setAuto(runtime?.autoCheckUpdate ?? true);
    setLoginMode(runtime?.loginMode ?? (appInfo?.platform === "darwin" ? "external" : "embedded"));
  }, [runtime?.repo, runtime?.autoCheckUpdate, runtime?.loginMode]);

  const changeLoginMode = async (mode: string) => {
    const previous = loginMode;
    setLoginMode(mode);
    setLoginModeBusy(true);
    try {
      await S3SI.setLoginMode(mode);
      await refreshRuntime();
      notify("success", "登录方式已更新");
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
      if (r.available) notify("info", `s3si ${r.latest} 可用`);
      else notify("success", "s3si 已是最新版本");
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
      notify("success", "s3si 已更新");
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
      if (!r.available) notify("success", "GUI 已是最新版本");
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
      notify("success", "设置已保存");
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="运行时与更新" subtitle="GUI 和 s3si.ts 分开更新，互不影响。" onClose={onClose} wide>
      <div className="update-dialog" ref={innerRef}>
        <section className="card runtime-card">
          <div className="runtime-head">
            <div>
              <span className="eyebrow">当前运行时</span>
              <h3>s3si {runtime?.s3siVersion || "未安装"}</h3>
              <p>{runtime?.s3siSource ? `${runtime.s3siSource} bundle` : "等待初始化"}</p>
            </div>
            <span className={cls("runtime-badge", runtime?.updateAvailable && "has-update")}>
              {runtime?.updateAvailable ? "有更新" : "已就绪"}
            </span>
          </div>
          <dl className="runtime-list">
            <div>
              <dt>Deno</dt>
              <dd>{runtime?.denoVersion || "未找到"}</dd>
            </div>
            <div>
              <dt>GUI</dt>
              <dd>v{appInfo?.version || runtime?.shellVersion || "0.0.0"}</dd>
            </div>
            <div>
              <dt>Deno 路径</dt>
              <dd className="mono">{runtime?.denoPath || "—"}</dd>
            </div>
            <div>
              <dt>s3si 路径</dt>
              <dd className="mono">{runtime?.s3siPath || "—"}</dd>
            </div>
            <div>
              <dt>数据目录</dt>
              <dd className="mono">{runtime?.dataDir || "—"}</dd>
            </div>
          </dl>
          <div className="runtime-actions">
            <button type="button" className="btn small" onClick={() => void S3SI.openDataDir()}>
              <Icon name="folder" size={15} />
              打开数据目录
            </button>
          </div>
        </section>

        <section className="card update-section">
          <h3>Nintendo 登录</h3>
          <div className="form-grid">
            <label className="field">
              <span>登录方式</span>
              <select
                value={loginMode}
                onChange={(e) => void changeLoginMode(e.target.value)}
                disabled={loginModeBusy}
              >
                {LOGIN_MODES.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <small>{LOGIN_MODES.find(([value]) => value === loginMode)?.[2]}</small>
            </label>
          </div>
          <p className="card-hint">这是整台机器的偏好，所有 profile 共用。macOS 推荐使用默认浏览器。</p>
        </section>

        <section className="card update-section">
          <div className="card-head">
            <div>
              <h3>s3si.ts 更新</h3>
              <p className="card-hint">只替换上传引擎，不影响 GUI。</p>
            </div>
            <button type="button" className="btn small" onClick={() => void check()} disabled={checking || installing}>
              {checking ? <Spinner size={14} /> : <Icon name="refresh" size={15} />}
              检查更新
            </button>
          </div>
          {info ? (
            info.available ? (
              <div className="update-available">
                <div>
                  <strong>新版本 {info.latest}</strong>
                  <p>当前 {info.current || runtime?.s3siVersion || "未知"}</p>
                </div>
                <button type="button" className="btn small primary" onClick={() => void install()} disabled={installing}>
                  {installing ? <Spinner size={14} /> : <Icon name="download" size={15} />}
                  {installing ? "更新中…" : "立即更新"}
                </button>
              </div>
            ) : (
              <p className="update-ok">
                <Icon name="check" size={16} />
                已是最新版本
              </p>
            )
          ) : (
            <p className="card-hint">检查 GitHub 上最新的 s3si-bundle 发布。</p>
          )}
          {info?.notes ? <pre className="release-notes">{info.notes}</pre> : null}
        </section>

        <section className="card update-section">
          <div className="card-head">
            <div>
              <h3>GUI 更新</h3>
              <p className="card-hint">GUI 需要重新下载安装包，不会自动替换。</p>
            </div>
            <button type="button" className="btn small" onClick={() => void checkShell()} disabled={shellBusy}>
              {shellBusy ? <Spinner size={14} /> : <Icon name="refresh" size={15} />}
              检查 GUI 更新
            </button>
          </div>
          {shell ? (
            shell.available ? (
              <div className="update-available">
                <div>
                  <strong>GUI {shell.latest} 可用</strong>
                  <p>当前 {shell.current}</p>
                </div>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => void S3SI.openURL(shell.url)}
                >
                  <Icon name="external" size={15} />
                  打开发布页
                </button>
              </div>
            ) : (
              <p className="update-ok">
                <Icon name="check" size={16} />
                GUI 已是最新版本
              </p>
            )
          ) : (
            <p className="card-hint">检查 shell-v* 发布。</p>
          )}
        </section>

        <section className="card update-section">
          <h3>更新源</h3>
          <div className="form-grid">
            <label className="field">
              <span>GitHub 仓库</span>
              <input
                type="text"
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
                placeholder="owner/repo"
                spellCheck={false}
              />
            </label>
            <div className="field">
              <span>自动检查</span>
              <div className="switch-row">
                <Toggle checked={auto} onChange={setAuto} label="自动检查更新" />
                <small>每 6 小时检查一次 s3si.ts bundle</small>
              </div>
            </div>
          </div>
          <div className="form-actions">
            <button type="button" className="btn small primary" onClick={() => void saveSettings()} disabled={saving}>
              {saving ? <Spinner size={14} /> : <Icon name="check" size={15} />}
              保存
            </button>
          </div>
        </section>
      </div>
    </Modal>
  );
}
