import { useState, type FormEvent } from "react";
import { S3SI, type ProfileInput, type ProfileView } from "../mygo";
import { t, tb } from "../i18n";
import { cls, errText } from "../utils/format";
import { Icon } from "../components/icons";
import { Spinner } from "../components/ui";
import type { Toast } from "./model";

/**
 * Beginner-friendly three-step checklist shown on the Overview tab while a
 * profile is not fully configured. It disappears by itself once the profile has
 * a SplatNet token and stat.ink key.
 */
export function QuickSetupCard({
  profile,
  notify,
  onLogin,
  onRun,
  onSkip,
}: {
  profile: ProfileView;
  notify: (kind: Toast["kind"], message: string) => void;
  onLogin: () => void;
  onRun: () => void;
  onSkip: () => void;
}) {
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);

  const loginDone = profile.hasGToken;
  const keyDone = !profile.setupError;
  const ready = loginDone && keyDone;

  const saveKey = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const value = key.trim();
    if (!value) {
      notify("error", t("quickSetup.keyRequired"));
      return;
    }
    setSaving(true);
    // Saving stays available while an upload runs; the backend merges the new
    // key into profile.json and the change applies to the next upload.
    const input: ProfileInput = {
      id: profile.id,
      name: profile.name,
      enabled: profile.enabled,
      intervalMinutes: profile.intervalMinutes,
      exporters: profile.exporters.length > 0 ? profile.exporters.slice() : ["stat.ink"],
      userLang: profile.userLang || "zh-CN",
      nxapiClientId: profile.nxapiClientId || "",
      statInkApiKey: value,
      splashcatApiKey: profile.splashcatApiKey || "",
      tokenFile: profile.tokenFile || "",
      fileExportPath: profile.fileExportPath || "",
      cacheDir: profile.cacheDir || "",
    };
    try {
      await S3SI.saveProfile(input);
      setKey("");
      notify("success", t("quickSetup.keySaved"));
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setSaving(false);
    }
  };

  const openKeyPage = () => {
    void S3SI.openURL("https://stat.ink/profile").catch((err) =>
      notify("error", t("errors.openHost", { host: "stat.ink", error: errText(err) }))
    );
  };

  return (
    <section className="card quick-setup-card">
      <div className="quick-setup-head">
        <div>
          <h3>{t("quickSetup.title")}</h3>
          <p className="card-hint">{t("quickSetup.subtitle")}</p>
        </div>
        <button
          type="button"
          className="btn small ghost quick-setup-skip"
          onClick={onSkip}
        >
          {t("quickSetup.skip")}
        </button>
      </div>

      <ol className="quick-setup-steps">
        <li className={cls("quick-setup-step", loginDone && "done")}>
          <span className="quick-setup-index" aria-hidden="true">
            {loginDone ? <Icon name="check" size={14} /> : "1"}
          </span>
          <div className="quick-setup-body">
            <strong>{t("quickSetup.step1")}</strong>
            <small>{loginDone ? t("quickSetup.step1Done") : t("quickSetup.step1Hint")}</small>
            {!loginDone ? (
              <div className="quick-setup-actions">
                <button type="button" className="btn small primary" onClick={onLogin}>
                  <Icon name="login" size={15} />
                  {t("quickSetup.loginFirst")}
                </button>
              </div>
            ) : null}
          </div>
        </li>

        <li className={cls("quick-setup-step", keyDone && "done")}>
          <span className="quick-setup-index" aria-hidden="true">
            {keyDone ? <Icon name="check" size={14} /> : "2"}
          </span>
          <div className="quick-setup-body">
            <strong>{t("quickSetup.step2")}</strong>
            {keyDone ? (
              <small>{t("quickSetup.step2Done")}</small>
            ) : (
              <>
                <small>{t("quickSetup.step2Hint")}</small>
                <form className="quick-setup-key" onSubmit={saveKey}>
                  <input
                    type="password"
                    value={key}
                    onChange={(e) => setKey(e.target.value)}
                    placeholder={t("quickSetup.keyPlaceholder")}
                    aria-label={t("quickSetup.step2")}
                    autoComplete="off"
                  />
                  <button
                    type="submit"
                    className="btn small primary"
                    disabled={saving || !key.trim()}
                  >
                    {saving ? <Spinner size={14} /> : <Icon name="check" size={15} />}
                    {t("quickSetup.save")}
                  </button>
                  <button type="button" className="field-link" onClick={openKeyPage}>
                    {t("quickSetup.getKey")}
                    <Icon name="external" size={12} />
                  </button>
                </form>
                {profile.setupError ? <small>{tb(profile.setupError)}</small> : null}
              </>
            )}
          </div>
        </li>

        <li className={cls("quick-setup-step", ready && "done")}>
          <span className="quick-setup-index" aria-hidden="true">
            {ready && !profile.running ? <Icon name="check" size={14} /> : "3"}
          </span>
          <div className="quick-setup-body">
            <strong>{t("quickSetup.step3")}</strong>
            <small>
              {profile.running
                ? t("quickSetup.step3Running")
                : ready
                  ? t("quickSetup.step3Ready")
                  : t("quickSetup.step3Blocked")}
            </small>
            <div className="quick-setup-actions">
              <button
                type="button"
                className="btn small primary"
                onClick={onRun}
                disabled={!ready || profile.running}
              >
                {profile.running ? <Spinner size={14} /> : <Icon name="upload" size={15} />}
                {t("overview.uploadNow")}
              </button>
            </div>
          </div>
        </li>
      </ol>
    </section>
  );
}
