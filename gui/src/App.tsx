import { useCallback, useMemo, useRef, useState, type FormEvent } from "react";
import {
  S3SI,
  events,
  type AppInfo,
  type LiveStatus,
  type LogEntry,
  type LoginUpdate,
  type ProfileView,
  type RuntimeView,
  type ShareStatus,
} from "./mygo";
import { isLanguage, setLanguage, t, tb, tp, useI18n } from "./i18n";
import {
  useAsyncValue,
  useBodyClass,
  useInterval,
  useMountTask,
  useMyGoEvent,
  useStickToBottom,
  useTimedCallback,
} from "./framework/hooks";
import { cls, errText, fmtClock, fmtRelative, shortVersion } from "./utils/format";
import { Icon } from "./components/icons";
import { Avatar, Spinner, StatusDot } from "./components/ui";
import { EXPORTERS, profileStatus, type Tab, type Toast } from "./profiles/model";
import { Overview } from "./profiles/Overview";
import { ProfileSettings } from "./profiles/ProfileSettings";
import { UpdateDialog } from "./profiles/UpdateDialog";
import { ShareConsentDialog } from "./profiles/ShareConsent";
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
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [profiles, setProfiles] = useState<ProfileView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<RuntimeView | null>(null);
  const [view, setView] = useState<"profiles" | "live">("profiles");
  const [liveStatus, setLiveStatus] = useState<LiveStatus | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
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
  const [shareStatus, setShareStatus] = useState<ShareStatus | null>(null);
  const [sharePrompt, setSharePrompt] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const updateRef = useRef<HTMLDivElement | null>(null);

  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const logStick = useRef(true);
  const contentRef = useRef<HTMLDivElement | null>(null);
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

  const notify = useCallback((kind: Toast["kind"], message: string) => {
    const id = ++toastSeq.current;
    setToasts((list) => [...list.slice(-3), { id, kind, message }]);
    window.setTimeout(() => {
      setToasts((list) => list.filter((toast) => toast.id !== id));
    }, kind === "error" ? 7000 : 4200);
  }, []);

  const resetContentScroll = useCallback(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, []);

  const applyProfiles = useCallback((list: ProfileView[]) => {
    setProfiles(list);
    const current = selectedIdRef.current;
    const next = current && list.some((p) => p.id === current) ? current : list[0]?.id ?? null;
    if (next !== current) {
      selectedIdRef.current = next;
      resetContentScroll();
    }
    setSelectedId(next);
  }, [resetContentScroll]);

  const refreshProfiles = useCallback(async () => {
    try {
      applyProfiles(await S3SI.profiles());
    } catch (err) {
      notify("error", errText(err));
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

  const selectProfile = (id: string) => {
    selectedIdRef.current = id;
    setSelectedId(id);
    setView("profiles");
    setTab("overview");
    resetContentScroll();
  };

  const selectLive = () => {
    setView("live");
    resetContentScroll();
    void S3SI.liveStatus().then(setLiveStatus).catch(() => undefined);
  };

  const selectTab = (nextTab: Tab) => {
    setTab(nextTab);
    resetContentScroll();
  };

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
    try {
      const status = await S3SI.shareStatus();
      setShareStatus(status);
      if (!status.asked) setSharePrompt(true);
    } catch {
      // Sharing stays off when its state cannot be read.
    }
  });

  useMyGoEvent(events.profilesChanged, applyProfiles);
  useMyGoEvent(events.runtimeChanged, (next) => {
    setRuntime(next);
    if (isLanguage(next.language)) setLanguage(next.language);
  });
  useMyGoEvent(events.liveChanged, setLiveStatus);
  useMyGoEvent(events.shareChanged, setShareStatus);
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
      selectedIdRef.current = profile.id;
      setSelectedId(profile.id);
      setView("profiles");
      setCreating(false);
      setNewName("");
      selectTab("settings");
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
      selectedIdRef.current = profile.id;
      setSelectedId(profile.id);
      setView("profiles");
      selectTab("overview");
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

  const decideShare = async (consent: boolean, rawVideo: boolean) => {
    if (shareBusy) return;
    setShareBusy(true);
    try {
      const next = await S3SI.saveShareSettings({
        asked: true,
        consent,
        rawVideo,
        autoSend: shareStatus?.autoSend ?? false,
        endpoint: shareStatus?.endpoint ?? "",
      });
      setShareStatus(next);
      setSharePrompt(false);
      if (consent) notify("success", t("share.saved"));
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setShareBusy(false);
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

  const toggleEnabled = (profile: ProfileView) =>
    runAction(
      () => S3SI.setEnabled(profile.id, !profile.enabled),
      profile.enabled ? t("nav.pausedToast") : t("nav.resumedToast"),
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

  const updateKey = [
    runtime?.repo ?? "",
    runtime?.autoCheckUpdate ?? "",
    runtime?.loginMode ?? "",
    runtime?.languagePreference ?? "",
  ].join("|");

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
              <span className="sidebar-count">{tp("profiles.accountCount", profiles.length)}</span>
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

          <div className="profile-list">
            {profiles.map((profile) => {
              const status = profileStatus(profile);
              return (
                <button
                  type="button"
                  key={profile.id}
                  className={cls("profile-item", profile.id === selectedId && "active")}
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
            <button
              type="button"
              className="foot-link"
              onClick={() => setUpdateOpen(true)}
              title={t("share.openSettings")}
            >
              <Icon name={shareStatus?.consent ? "shield" : "info"} size={14} />
              {shareStatus?.consent ? t("share.shared") : t("share.statusOff")}
            </button>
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
          shareStatus={shareStatus}
          onShareSaved={setShareStatus}
          onClose={() => setUpdateOpen(false)}
          notify={notify}
          refreshRuntime={refreshRuntime}
          innerRef={updateRef}
        />
      ) : null}

      {sharePrompt ? (
        <ShareConsentDialog busy={shareBusy} onDecide={(consent, rawVideo) => void decideShare(consent, rawVideo)} />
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
