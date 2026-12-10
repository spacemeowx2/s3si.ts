import { useState, type RefObject } from "react";
import {
  S3SI,
  type AppInfo,
  type MatchDataSettings,
  type RuntimeView,
  type UpdateInfo,
} from "../mygo";
import {
  getLanguage,
  isLanguagePreference,
  LANGUAGES,
  setLanguage,
  t,
  tb,
  type LanguagePreference,
  type TKey,
} from "../i18n";
import { cls, errText } from "../utils/format";
import { useMountTask } from "../framework/hooks";
import { Icon } from "../components/icons";
import { Modal, Spinner, Toggle } from "../components/ui";
import { Select } from "../components/select";
import type { Toast } from "./model";

const LOGIN_MODES: Array<{ value: string; labelKey: TKey; hintKey: TKey }> = [
  { value: "external", labelKey: "loginMode.external.label", hintKey: "loginMode.external.hint" },
  { value: "embedded", labelKey: "loginMode.embedded.label", hintKey: "loginMode.embedded.hint" },
];

export function UpdateDialog({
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
  innerRef: RefObject<HTMLDivElement | null>;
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
  const [matchData, setMatchData] = useState<MatchDataSettings>({
    telemetryEnabled: true,
    telemetryEndpoint: "",
    telemetryToken: "",
    recordingDir: "",
  });
  const [matchSaving, setMatchSaving] = useState(false);

  useMountTask(async (signal) => {
    try {
      const saved = await S3SI.matchDataSettings();
      if (!signal.aborted) setMatchData(saved);
    } catch {
      // The section keeps its safe defaults when live.json is unreadable.
    }
  });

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

  const saveMatchData = async () => {
    setMatchSaving(true);
    try {
      const saved = await S3SI.saveMatchDataSettings(matchData);
      setMatchData(saved);
      notify("success", t("update.settingsSaved"));
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setMatchSaving(false);
    }
  };

  const pickRecordingDir = async () => {
    try {
      const dir = await S3SI.pickRecordingDir();
      if (dir) setMatchData((current) => ({ ...current, recordingDir: dir }));
    } catch (err) {
      const message = errText(err);
      if (!/取消|cancel/i.test(message)) notify("error", message);
    }
  };

  const check = async () => {
    setChecking(true);
    try {
      const result = await S3SI.checkS3siUpdate();
      setInfo(result);
      if (result.available) notify("info", t("update.s3siAvailableToast", { version: result.latest }));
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
      const result = await S3SI.installS3siUpdate();
      setInfo(result);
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
            <div className="field">
              <span>{t("update.loginMode")}</span>
              <Select
                value={loginMode}
                options={LOGIN_MODES.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
                onChange={(next) => void changeLoginMode(next)}
                disabled={loginModeBusy}
                ariaLabel={t("update.loginMode")}
              />
              <small>
                {t(
                  LOGIN_MODES.find((item) => item.value === loginMode)?.hintKey ??
                    "loginMode.external.hint",
                )}
              </small>
            </div>
          </div>
          <p className="card-hint">{t("update.loginSharedHint")}</p>
        </section>

        <section className="card update-section">
          <h3>{t("update.languageSection")}</h3>
          <div className="form-grid">
            <div className="field">
              <span>{t("update.languageLabel")}</span>
              <Select
                value={language}
                options={LANGUAGES.map((item) => ({
                  value: item.value,
                  label: item.label ?? (item.labelKey ? t(item.labelKey) : item.value),
                }))}
                onChange={(next) => void changeLanguage(next)}
                disabled={languageBusy}
                ariaLabel={t("update.languageLabel")}
              />
              <small>{t("update.languageHint")}</small>
            </div>
          </div>
        </section>

        <section className="card update-section match-data-settings">
          <h3>{t("settings.matchData.title")}</h3>
          <p className="card-hint">{t("settings.matchData.hint")}</p>
          <div className="form-grid">
            <div className="field">
              <span>{t("settings.matchData.telemetry")}</span>
              <div className="switch-row">
                <Toggle
                  checked={matchData.telemetryEnabled}
                  onChange={(value) => setMatchData((current) => ({ ...current, telemetryEnabled: value }))}
                  label={t("settings.matchData.telemetry")}
                />
                <small>
                  {matchData.telemetryEnabled
                    ? t("settings.matchData.telemetryOn")
                    : t("settings.matchData.telemetryOff")}
                </small>
              </div>
            </div>
            <label className="field">
              <span>{t("settings.matchData.endpoint")}</span>
              <input
                type="url"
                value={matchData.telemetryEndpoint}
                onChange={(event) =>
                  setMatchData((current) => ({ ...current, telemetryEndpoint: event.target.value }))
                }
                placeholder="https://s3si-share.<account>.workers.dev"
                spellCheck={false}
              />
              <small>{t("settings.matchData.endpointHint")}</small>
            </label>
            <label className="field">
              <span>{t("settings.matchData.token")}</span>
              <input
                type="password"
                value={matchData.telemetryToken}
                onChange={(event) =>
                  setMatchData((current) => ({ ...current, telemetryToken: event.target.value }))
                }
                autoComplete="off"
              />
              <small>{t("settings.matchData.tokenHint")}</small>
            </label>
            <div className="field">
              <span>{t("settings.matchData.recordingDir")}</span>
              <div className="live-input-row">
                <input
                  type="text"
                  value={matchData.recordingDir}
                  onChange={(event) =>
                    setMatchData((current) => ({ ...current, recordingDir: event.target.value }))
                  }
                  placeholder="~/Videos/Splatoon"
                  spellCheck={false}
                />
                <button type="button" className="btn small" onClick={() => void pickRecordingDir()}>
                  <Icon name="folder" size={15} />
                  {t("settings.matchData.pickDir")}
                </button>
              </div>
              <small>{t("settings.matchData.recordingDirHint")}</small>
            </div>
          </div>
          <p className="card-hint">{t("settings.matchData.privacy")}</p>
          <div className="form-actions">
            <button
              type="button"
              className="btn small primary"
              onClick={() => void saveMatchData()}
              disabled={matchSaving}
            >
              {matchSaving ? <Spinner size={14} /> : <Icon name="check" size={15} />}
              {t("common.save")}
            </button>
          </div>
        </section>

        <section className="card update-section">
          <div className="card-head">
            <div>
              <h3>{t("update.s3siSection")}</h3>
              <p className="card-hint">{t("update.s3siHint")}</p>
            </div>
            <button
              type="button"
              className="btn small"
              onClick={() => void check()}
              disabled={checking || installing}
            >
              {checking ? <Spinner size={14} /> : <Icon name="refresh" size={15} />}
              {t("update.check")}
            </button>
          </div>
          {info ? (
            info.available ? (
              <div className="update-available">
                <div>
                  <strong>{t("update.newVersion", { version: info.latest })}</strong>
                  <p>
                    {t("update.currentVersion", {
                      version: info.current || runtime?.s3siVersion || t("common.unknown"),
                    })}
                  </p>
                </div>
                <button
                  type="button"
                  className="btn small primary"
                  onClick={() => void install()}
                  disabled={installing}
                >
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
            <button
              type="button"
              className="btn small primary"
              onClick={() => void saveSettings()}
              disabled={saving}
            >
              {saving ? <Spinner size={14} /> : <Icon name="check" size={15} />}
              {t("common.save")}
            </button>
          </div>
        </section>
      </div>
    </Modal>
  );
}
