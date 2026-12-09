import { useCallback, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  S3SI,
  events,
  type AppInfo,
  type LiveStatus,
  type LogEntry,
  type LoginUpdate,
  type ProfileView,
  type RuntimeView,
} from "./mygo";
import { isLanguage, setLanguage, t, tb, tp, useI18n } from "./i18n";
import {
  useAsyncValue,
  useBodyClass,
  useHotkey,
  useInterval,
  useMountTask,
  useMyGoEvent,
  usePersistedNav,
  useStickToBottom,
  useTimedCallback,
} from "./framework/hooks";
import { type AppCommand, useCommands } from "./framework/commands";
import { cls, errText, fmtClock, fmtRelative, modLabel, shortVersion } from "./utils/format";
import { readNav, type AppView } from "./utils/store";
import { Icon } from "./components/icons";
import { Avatar, Kbd, Spinner, StatusDot } from "./components/ui";
import { CommandPalette } from "./components/CommandPalette";
import { ShortcutsDialog } from "./components/ShortcutsDialog";
import { EXPORTERS, profileStatus, type Tab, type Toast } from "./profiles/model";
import { Overview } from "./profiles/Overview";
import { ProfileSettings } from "./profiles/ProfileSettings";
import { UpdateDialog } from "./profiles/UpdateDialog";
import {
  ConsentDialog,
  CreateProfileDialog,
  DeleteProfileDialog,
  LoginDialog,
} from "./profiles/ProfileDialogs";
import { LivePage } from "./live/LivePage";
import { fmtLiveDuration, liveStateLabel, liveTone } from "./live/model";
import appIcon from "./assets/app-icon.png";

const EMPTY_LOGS: LogEntry[] = [];

export default function App() {
  const initialNav = useMemo(readNav, []);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [profiles, setProfiles] = useState<ProfileView[]>([]);
  const [profilesLoaded, setProfilesLoaded] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(initialNav.profileId);
  const [runtime, setRuntime] = useState<RuntimeView | null>(null);
  const [view, setView] = useState<AppView>(initialNav.view);
  const [liveStatus, setLiveStatus] = useState<LiveStatus | null>(null);
  const [tab, setTab] = useState<Tab>(initialNav.tab);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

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
  const liveScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollMemory = useRef(new Map<string, number>());
  const logClearTimers = useRef(new Map<string, number>());
  const selectedIdRef = useRef<string | null>(null);

  const toastSeq = useRef(0);
  useI18n();

  const selected = useMemo(
    () => profiles.find((p) => p.id === selectedId) ?? null,
    [profiles, selectedId],
  );
  selectedIdRef.current = selectedId;

  const [logs, setLogs] = useAsyncValue<LogEntry[]>(
    selected?.id ?? null,
    (id) => S3SI.logs(id, 600),
    EMPTY_LOGS,
  );

  const notify = useCallback((kind: Toast["kind"], message: string, action?: Toast["action"]) => {
    const id = ++toastSeq.current;
    setToasts((list) => [...list.slice(-3), { id, kind, message, action }]);
    window.setTimeout(() => {
      setToasts((list) => list.filter((toast) => toast.id !== id));
    }, action ? 9000 : kind === "error" ? 7000 : 4200);
  }, []);

  const scrollKey = (targetView: AppView, profileId: string | null, targetTab: Tab) =>
    `${targetView}:${profileId ?? ""}:${targetTab}`;
  const scrollerFor = (targetView: AppView) =>
    targetView === "live" ? liveScrollRef.current : contentRef.current;

  /**
   * Single entry point for every surface change: remember where the user was,
   * switch, then restore the scroll position they left behind. Spatial
   * continuity beats resetting to the top on every hop.
   */
  const navigate = useCallback(
    (next: { view?: AppView; tab?: Tab; profileId?: string | null }) => {
      const nextView = next.view ?? view;
      const nextTab = next.tab ?? tab;
      const nextId = next.profileId === undefined ? selectedId : next.profileId;
      const current = scrollerFor(view);
      if (current) scrollMemory.current.set(scrollKey(view, selectedId, tab), current.scrollTop);
      if (nextView !== view) setView(nextView);
      if (nextTab !== tab) setTab(nextTab);
      if (nextId !== selectedId) {
        selectedIdRef.current = nextId;
        setSelectedId(nextId);
      }
      const target = scrollKey(nextView, nextId, nextTab);
      requestAnimationFrame(() => {
        const element = scrollerFor(nextView);
        if (element) element.scrollTop = scrollMemory.current.get(target) ?? 0;
      });
    },
    [view, tab, selectedId],
  );

  const applyProfiles = useCallback((list: ProfileView[]) => {
    setProfiles(list);
    setProfilesLoaded(true);
    const current = selectedIdRef.current;
    const next = current && list.some((p) => p.id === current) ? current : list[0]?.id ?? null;
    if (next !== current) {
      selectedIdRef.current = next;
      setSelectedId(next);
      requestAnimationFrame(() => {
        if (contentRef.current) contentRef.current.scrollTop = 0;
      });
    }
  }, []);

  const refreshProfiles = useCallback(async () => {
    try {
      applyProfiles(await S3SI.profiles());
    } catch (err) {
      notify("error", errText(err));
    } finally {
      // Even a failed load must stop showing skeletons: the error toast is the
      // truthful empty state.
      setProfilesLoaded(true);
    }
  }, [applyProfiles, notify]);

  const refreshRuntime = useCallback(async () => {
    try {
      const next = await S3SI.runtime();
      setRuntime(next);
      if (isLanguage(next.language)) setLanguage(next.language);
    } catch {
      // The runtime reports its errors in the update dialog.
    }
  }, []);

  const selectProfile = (id: string) => navigate({ view: "profiles", profileId: id });

  const selectLive = () => {
    navigate({ view: "live" });
    void S3SI.liveStatus().then(setLiveStatus).catch(() => undefined);
  };

  const selectTab = (nextTab: Tab) => navigate({ tab: nextTab });

  useMountTask(async () => {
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
  });

  useMyGoEvent(events.profilesChanged, applyProfiles);
  useMyGoEvent(events.runtimeChanged, (next) => {
    setRuntime(next);
    if (isLanguage(next.language)) setLanguage(next.language);
  });
  useMyGoEvent(events.liveChanged, setLiveStatus);
  useMyGoEvent(events.notice, (notice) => {
    const kind = notice.kind === "success" || notice.kind === "error" ? notice.kind : "info";
    notify(kind, tb(notice.message));
  });
  useMyGoEvent(events.loginState, (update) => {
    setLoginState(update);
    if (update.state === "success") {
      notify("success", t("login.successToast"));
      setManualUrl("");
    } else if (update.state === "error") {
      notify("error", tb(update.message));
    }
  });
  useMyGoEvent(events.logAppended, (entry) => {
    if (selectedIdRef.current === entry.profileId) {
      setLogs((list) => [...list.slice(-599), entry]);
    }
  });

  useInterval(() => setNow(Date.now()), 1000);
  useBodyClass("platform-macos", appInfo?.platform === "darwin");
  useStickToBottom(logBoxRef, tab === "logs" && logStick.current, logs);
  useTimedCallback(
    loginState?.state === "success" || loginState?.state === "canceled",
    loginState?.state === "canceled" ? 600 : 1400,
    () => setLoginState(null),
  );

  const selectedStatus = selected ? profileStatus(selected) : null;

  const createProfile = async (e: FormEvent) => {
    e.preventDefault();
    if (createBusy) return;
    setCreateBusy(true);
    try {
      const profile = await S3SI.createProfile(newName.trim() || t("profile.defaultName"));
      // The backend also broadcasts the new list through profilesChanged;
      // don't append optimistically or the profile can appear twice.
      await refreshProfiles();
      navigate({ view: "profiles", profileId: profile.id, tab: "settings" });
      setCreating(false);
      setNewName("");
      notify("success", t("nav.created"));
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setCreateBusy(false);
    }
  };

  const importProfile = async () => {
    try {
      const profile = await S3SI.importProfile();
      await refreshProfiles();
      navigate({ view: "profiles", profileId: profile.id, tab: "overview" });
    } catch (err) {
      const message = errText(err);
      if (!/取消|cancel/i.test(message)) notify("error", message);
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

  const beginLogin = (profile: ProfileView) => {
    setManualUrl("");
    setLoginState({
      profileId: profile.id,
      state: "waiting",
      message: t("backend.loginPreparing"),
      url: "",
      mode: runtime?.loginMode || (appInfo?.platform === "darwin" ? "external" : "embedded"),
    });
    S3SI.login(profile.id).catch((err) => {
      setLoginState(null);
      notify("error", errText(err));
    });
  };

  const startLogin = (profile: ProfileView) => {
    if (!profile.nxapiConsent) {
      setConsentFor(profile);
      return;
    }
    beginLogin(profile);
  };

  const acceptConsent = async () => {
    if (!consentFor) return;
    const profile = consentFor;
    try {
      await S3SI.acceptNxapiConsent(profile.id);
      setConsentFor(null);
      beginLogin(profile);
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

  /**
   * Optimistic pause/resume: flip the row immediately, roll back if the
   * backend rejects it, and offer a one-click undo from the toast.
   */
  const setProfileEnabled = useCallback(
    async (id: string, enabled: boolean, options: { toast?: string; undo?: boolean } = {}) => {
      setProfiles((list) => list.map((p) => (p.id === id ? { ...p, enabled } : p)));
      try {
        await S3SI.setEnabled(id, enabled);
        if (options.toast) {
          notify(
            "success",
            options.toast,
            options.undo === false ? undefined : {
              label: t("common.undo"),
              run: () => {
                void setProfileEnabled(id, !enabled, {
                  toast: enabled ? t("nav.pausedToast") : t("nav.resumedToast"),
                  undo: false,
                });
              },
            },
          );
        }
      } catch (err) {
        setProfiles((list) => list.map((p) => (p.id === id ? { ...p, enabled: !enabled } : p)));
        notify("error", errText(err));
      }
    },
    [notify],
  );

  const toggleEnabled = (profile: ProfileView) =>
    void setProfileEnabled(profile.id, !profile.enabled, {
      toast: profile.enabled ? t("nav.pausedToast") : t("nav.resumedToast"),
    });

  /**
   * Clearing logs is destructive but reversible until the undo window closes:
   * hide the entries now, commit the file deletion later, and let "Undo"
   * cancel the commit instead of asking for confirmation up front.
   */
  const clearProfileLogs = (profile: ProfileView) => {
    const snapshot = logs;
    const timers = logClearTimers.current;
    const pending = timers.get(profile.id);
    if (pending !== undefined) window.clearTimeout(pending);
    setLogs([]);
    timers.set(
      profile.id,
      window.setTimeout(() => {
        timers.delete(profile.id);
        void S3SI.clearLogs(profile.id).catch((err) => {
          if (selectedIdRef.current === profile.id) setLogs(snapshot);
          notify("error", errText(err));
        });
      }, 6000),
    );
    notify("info", t("logs.cleared"), {
      label: t("common.undo"),
      run: () => {
        const timer = timers.get(profile.id);
        if (timer !== undefined) {
          window.clearTimeout(timer);
          timers.delete(profile.id);
        }
        if (selectedIdRef.current === profile.id) {
          setLogs((list) => [...snapshot, ...list].slice(-600));
        }
      },
    });
  };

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

  // A dialog (other than the palette itself) owns the keyboard while it is
  // open; global shortcuts stay quiet so they never fight the dialog.
  const secondaryModalOpen =
    creating || !!consentFor || !!loginState || !!deleteFor || updateOpen || shortcutsOpen;

  usePersistedNav({ view, tab, profileId: selectedId });

  const commands = useMemo<AppCommand[]>(() => {
    const list: AppCommand[] = [];
    const profileGroup = t("command.groupProfile");
    const goGroup = t("command.groupNavigate");
    const appGroup = t("command.groupApp");

    if (selected) {
      const profile = selected;
      list.push({
        id: "profile.upload",
        label: profile.running ? t("profile.cancelUpload") : t("overview.uploadNow"),
        group: profileGroup,
        icon: profile.running ? "x" : "upload",
        shortcut: modLabel("↵"),
        keywords: ["upload", "run", "now", "cancel"],
        hint: profileStatus(profile).label,
        priority: 5,
        run: () => {
          if (profile.running) {
            void runAction(() => S3SI.cancelRun(profile.id), t("profile.canceledToast"));
          } else if (!profile.setupError) {
            void runAction(() => S3SI.runNow(profile.id));
          }
        },
      });
      list.push({
        id: "profile.toggle",
        label: profile.enabled ? t("overview.pauseAuto") : t("overview.resumeAuto"),
        group: profileGroup,
        icon: profile.enabled ? "pause" : "play",
        keywords: ["pause", "resume", "auto", "schedule"],
        priority: 5,
        run: () => toggleEnabled(profile),
      });
      list.push({
        id: "profile.login",
        label: profile.hasGToken ? t("profile.relogin") : t("profile.loginNintendo"),
        group: profileGroup,
        icon: "login",
        keywords: ["login", "nintendo", "token"],
        disabled: profile.running,
        priority: 5,
        run: () => startLogin(profile),
      });
      list.push({
        id: "profile.splatnet",
        label: t("profile.splatnet"),
        group: profileGroup,
        icon: "external",
        keywords: ["splatnet", "browser"],
        disabled: !profile.hasGToken,
        priority: 5,
        run: () => void runAction(() => S3SI.openSplatnet(profile.id)),
      });
      list.push({
        id: "profile.folder",
        label: t("command.openFolder"),
        group: profileGroup,
        icon: "folder",
        keywords: ["folder", "files", "path"],
        priority: 5,
        run: () => void runAction(() => S3SI.openProfileDir(profile.id)),
      });
      list.push({
        id: "profile.logs",
        label: t("command.goLogs"),
        group: profileGroup,
        icon: "terminal",
        keywords: ["logs", "history"],
        priority: 5,
        run: () => selectTab("logs"),
      });
      list.push({
        id: "profile.delete",
        label: t("profile.deleteTitle"),
        group: profileGroup,
        icon: "trash",
        keywords: ["delete", "remove"],
        priority: 5,
        run: () => setDeleteFor(profile),
      });
    }

    list.push({
      id: "nav.live",
      label: t("command.goLive"),
      group: goGroup,
      icon: "broadcast",
      shortcut: modLabel("L"),
      keywords: ["live", "obs", "overlay", "stream"],
      run: selectLive,
    });
    for (const profile of profiles) {
      list.push({
        id: `nav.profile.${profile.id}`,
        label: profile.name,
        group: goGroup,
        hint: profileStatus(profile).label,
        keywords: [profile.id, "profile", "account"],
        run: () => selectProfile(profile.id),
      });
    }
    if (selected) {
      list.push({
        id: "nav.overview",
        label: t("command.goOverview"),
        group: goGroup,
        shortcut: modLabel("1"),
        run: () => selectTab("overview"),
      });
      list.push({
        id: "nav.settings",
        label: t("command.goSettings"),
        group: goGroup,
        shortcut: modLabel("2"),
        run: () => selectTab("settings"),
      });
      list.push({
        id: "nav.logs",
        label: t("command.goLogs"),
        group: goGroup,
        shortcut: modLabel("3"),
        run: () => selectTab("logs"),
      });
    }

    list.push({
      id: "app.newProfile",
      label: t("nav.newProfile"),
      group: appGroup,
      icon: "plus",
      shortcut: modLabel("N"),
      keywords: ["new", "create", "profile", "account"],
      run: () => setCreating(true),
    });
    list.push({
      id: "app.import",
      label: t("nav.importConfig"),
      group: appGroup,
      icon: "download",
      keywords: ["import", "profile.json"],
      run: () => void importProfile(),
    });
    list.push({
      id: "app.dataDir",
      label: t("nav.dataDir"),
      group: appGroup,
      icon: "folder",
      keywords: ["data", "folder"],
      run: () => void runAction(() => S3SI.openDataDir()),
    });
    list.push({
      id: "app.settings",
      label: t("app.settingsTitle"),
      group: appGroup,
      icon: "settings",
      keywords: ["settings", "update", "language", "runtime"],
      run: () => setUpdateOpen(true),
    });
    list.push({
      id: "app.shortcuts",
      label: t("command.shortcuts"),
      group: appGroup,
      icon: "keyboard",
      shortcut: "?",
      keywords: ["keyboard", "keys", "help"],
      run: () => setShortcutsOpen(true),
    });

    return list;
  }, [selected, profiles, view, tab, runtime, appInfo, setProfileEnabled]);

  useCommands(commands);

  useHotkey("mod+k", () => {
    if (secondaryModalOpen) return;
    setPaletteOpen((open) => !open);
  }, { allowInEditable: true });

  useHotkey("mod+n", () => {
    if (secondaryModalOpen || paletteOpen) return;
    setCreating(true);
  }, { allowInEditable: true });

  useHotkey("mod+l", () => {
    if (secondaryModalOpen || paletteOpen) return;
    selectLive();
  }, { allowInEditable: true });

  useHotkey("mod+1", () => {
    if (secondaryModalOpen || paletteOpen || !selected) return;
    selectTab("overview");
  }, { allowInEditable: true });

  useHotkey("mod+2", () => {
    if (secondaryModalOpen || paletteOpen || !selected) return;
    selectTab("settings");
  }, { allowInEditable: true });

  useHotkey("mod+3", () => {
    if (secondaryModalOpen || paletteOpen || !selected) return;
    selectTab("logs");
  }, { allowInEditable: true });

  // ⌘↵ is a text-field submit gesture in logins and dialogs, so it stays off
  // there and only fires on the workspace itself.
  useHotkey("mod+enter", (event) => {
    const target = event.target;
    const typing = target instanceof HTMLElement &&
      (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
    if (typing || secondaryModalOpen || paletteOpen || !selected) return;
    if (selected.running) {
      void runAction(() => S3SI.cancelRun(selected.id), t("profile.canceledToast"));
    } else if (!selected.setupError) {
      void runAction(() => S3SI.runNow(selected.id));
    }
  });

  useHotkey("?", () => {
    if (secondaryModalOpen || paletteOpen) return;
    setShortcutsOpen(true);
  });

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

  const updateKey = [
    runtime?.repo ?? "",
    runtime?.autoCheckUpdate ?? "",
    runtime?.loginMode ?? "",
    runtime?.languagePreference ?? "",
  ].join("|");

  const onProfileListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (profiles.length === 0) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") {
      return;
    }
    event.preventDefault();
    const current = Math.max(0, profiles.findIndex((profile) => profile.id === selectedId));
    const nextIndex = event.key === "ArrowDown"
      ? Math.min(profiles.length - 1, current + 1)
      : event.key === "ArrowUp"
        ? Math.max(0, current - 1)
        : event.key === "Home"
          ? 0
          : profiles.length - 1;
    const target = profiles[nextIndex];
    if (!target) return;
    selectProfile(target.id);
    requestAnimationFrame(() => {
      document.querySelectorAll<HTMLElement>(".profile-list .profile-item")[nextIndex]?.focus();
    });
  };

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
            className="command-trigger"
            onClick={() => setPaletteOpen(true)}
            title={`${t("command.open")} (${modLabel("K")})`}
            aria-label={`${t("command.open")} (${modLabel("K")})`}
          >
            <Icon name="search" size={15} />
            <span className="command-trigger-label">{t("command.open")}</span>
            <Kbd>{modLabel("K")}</Kbd>
          </button>
          <button
            type="button"
            className="runtime-pill"
            onClick={() => setUpdateOpen(true)}
            title={t("app.runtimeTitle")}
          >
            <span className={cls("status-dot", runtime?.updateAvailable ? "tone-warn" : "tone-ok")} />
            {appInfo?.version
              ? `v${shortVersion(appInfo.version.replace(/^v/, ""))}`
              : runtime?.shellVersion
                ? `v${shortVersion(runtime.shellVersion.replace(/^v/, ""))}`
                : "s3si"}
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
              <span className="sidebar-count">
                {profilesLoaded ? tp("profiles.accountCount", profiles.length) : "…"}
              </span>
            </div>
            <div className="sidebar-head-actions">
              <button
                type="button"
                className="icon-btn"
                onClick={() => void importProfile()}
                title={t("nav.importTitle")}
              >
                <Icon name="download" />
              </button>
            </div>
          </div>

          <button
            type="button"
            className={cls("live-entry", view === "live" && "active")}
            onClick={selectLive}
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

          <div className="profile-list" onKeyDown={onProfileListKeyDown}>
            {profiles.map((profile) => {
              const status = profileStatus(profile);
              return (
                <button
                  type="button"
                  key={profile.id}
                  data-profile-id={profile.id}
                  className={cls("profile-item", profile.id === selectedId && "active")}
                  aria-current={profile.id === selectedId ? "page" : undefined}
                  title={profile.name}
                  onClick={() => selectProfile(profile.id)}
                >
                  <Avatar id={profile.id} name={profile.name} />
                  <span className="profile-item-text">
                    <span className="profile-item-top">
                      <strong>{profile.name}</strong>
                      <StatusDot tone={status.tone} />
                    </span>
                    <span className="profile-item-sub">
                      {status.tone === "run"
                        ? t("nav.uploading")
                        : profile.setupError
                          ? t("nav.waitingSetup")
                          : profile.lastSuccessAt
                            ? t("nav.lastUploadRelative", { time: fmtRelative(profile.lastSuccessAt, now) })
                            : status.label}
                    </span>
                  </span>
                  {profile.running ? <Spinner size={14} /> : null}
                </button>
              );
            })}

            {!profilesLoaded && profiles.length === 0 ? (
              <div className="profile-skeletons" aria-hidden="true">
                {[0, 1, 2].map((row) => (
                  <div key={row} className="profile-skeleton">
                    <span className="skeleton skeleton-avatar" />
                    <span className="profile-skeleton-text">
                      <span className="skeleton skeleton-line" />
                      <span className="skeleton skeleton-line short" />
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            {profilesLoaded && profiles.length === 0 ? (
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
            <button
              type="button"
              className="foot-link"
              onClick={() => void runAction(() => S3SI.openDataDir())}
            >
              <Icon name="folder" size={14} />
              {t("nav.dataDir")}
            </button>
            <span className="foot-version">{appInfo ? `v${appInfo.version}` : ""}</span>
          </div>
        </aside>

        <main className="main">
          {view === "live" ? (
            <LivePage status={liveStatus} notify={notify} scrollRef={liveScrollRef} />
          ) : !profilesLoaded ? (
            <div className="empty-state loading-state">
              <Spinner size={24} />
              <h2>{t("nav.loading")}</h2>
            </div>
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
              <p className="empty-shortcut">{t("nav.emptyShortcut", { key: modLabel("K") })}</p>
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
                      {selected.exporters.map((e) =>
                        EXPORTERS[e] ? t(EXPORTERS[e].labelKey) : e
                      ).join(" / ") || t("profile.noExporters")}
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
                    className={cls("btn", selected.running ? "danger" : "primary")}
                    title={`${selected.running ? t("profile.cancelUpload") : t("profile.uploadNow")} (${modLabel("↵")})`}
                    onClick={() =>
                      void runAction(
                        () => (selected.running ? S3SI.cancelRun(selected.id) : S3SI.runNow(selected.id)),
                        selected.running ? t("profile.canceledToast") : undefined,
                      )}
                  >
                    {selected.running ? <Icon name="x" /> : <Icon name="upload" />}
                    {selected.running ? t("profile.cancelUpload") : t("profile.uploadNow")}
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
                <button
                  type="button"
                  className={cls("tab", tab === "overview" && "active")}
                  onClick={() => selectTab("overview")}
                >
                  {t("tabs.overview")}
                </button>
                <button
                  type="button"
                  className={cls("tab", tab === "settings" && "active")}
                  onClick={() => selectTab("settings")}
                >
                  {t("tabs.settings")}
                </button>
                <button
                  type="button"
                  className={cls("tab", tab === "logs" && "active")}
                  onClick={() => selectTab("logs")}
                >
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
                    onCancel={() =>
                      void runAction(
                        () => S3SI.cancelRun(selected.id),
                        t("profile.canceledToast"),
                      )}
                    onOpenFolder={() => void runAction(() => S3SI.openProfileDir(selected.id))}
                    onLogs={() => selectTab("logs")}
                    notify={notify}
                  />
                ) : null}

                {tab === "settings" ? (
                  <ProfileSettings
                    key={selected.id}
                    profile={selected}
                    notify={notify}
                    onError={(message) => notify("error", message)}
                    onSaved={(profile) => {
                      setProfiles((list) => list.map((x) => (x.id === profile.id ? profile : x)));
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
                          onClick={() => clearProfileLogs(selected)}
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
                        const element = e.currentTarget;
                        logStick.current =
                          element.scrollHeight - element.scrollTop - element.clientHeight < 60;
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
        <CreateProfileDialog
          name={newName}
          busy={createBusy}
          onNameChange={setNewName}
          onClose={() => {
            if (!createBusy) {
              setCreating(false);
              setNewName("");
            }
          }}
          onCancel={() => setCreating(false)}
          onSubmit={createProfile}
        />
      ) : null}

      {consentFor ? (
        <ConsentDialog
          loginMode={runtime?.loginMode}
          onClose={() => setConsentFor(null)}
          onAgree={() => void acceptConsent()}
          onOpenNxapi={() =>
            void runAction(() => S3SI.openURL("https://github.com/samuelthomas2774/nxapi-znca-api"))}
        />
      ) : null}

      {loginState ? (
        <LoginDialog
          loginState={loginState}
          loginProfile={loginProfile}
          manualUrl={manualUrl}
          manualBusy={manualBusy}
          onManualChange={setManualUrl}
          onSubmitManual={() => void submitManual()}
          onClose={() => {
            if (loginState.state === "waiting") {
              S3SI.cancelLogin(loginState.profileId);
            }
            setLoginState(null);
          }}
          onCancel={() => {
            S3SI.cancelLogin(loginState.profileId);
            setLoginState(null);
          }}
          onRetry={() => {
            if (loginProfile) beginLogin(loginProfile);
          }}
          onOpenUrl={(url) => void runAction(() => S3SI.openURL(url))}
        />
      ) : null}

      {deleteFor ? (
        <DeleteProfileDialog
          profile={deleteFor}
          busy={deleteBusy}
          onClose={() => {
            if (!deleteBusy) setDeleteFor(null);
          }}
          onConfirm={() => void confirmDelete()}
        />
      ) : null}

      {updateOpen ? (
        <UpdateDialog
          key={updateKey}
          runtime={runtime}
          appInfo={appInfo}
          onClose={() => setUpdateOpen(false)}
          notify={notify}
          refreshRuntime={refreshRuntime}
          innerRef={updateRef}
        />
      ) : null}

      {paletteOpen ? <CommandPalette onClose={() => setPaletteOpen(false)} /> : null}

      {shortcutsOpen ? <ShortcutsDialog onClose={() => setShortcutsOpen(false)} /> : null}

      <div className="toasts" aria-live="polite">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={cls("toast", `toast-${toast.kind}`)}
            role={toast.kind === "error" ? "alert" : "status"}
          >
            <span className="toast-icon">
              {toast.kind === "success" ? <Icon name="check" size={16} /> : null}
              {toast.kind === "error" ? <Icon name="alert" size={16} /> : null}
              {toast.kind === "info" ? <Icon name="info" size={16} /> : null}
            </span>
            <span>{toast.message}</span>
            {toast.action ? (
              <button
                type="button"
                className="toast-action"
                onClick={() => {
                  toast.action?.run();
                  setToasts((list) => list.filter((x) => x.id !== toast.id));
                }}
              >
                {toast.action.label}
              </button>
            ) : null}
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
