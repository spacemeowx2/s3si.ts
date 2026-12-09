import { useState, type FormEvent } from "react";
import { S3SI, type ProfileInput, type ProfileView } from "../mygo";
import { t } from "../i18n";
import { cls, errText } from "../utils/format";
import { Icon } from "../components/icons";
import { Spinner, Toggle } from "../components/ui";
import { Select } from "../components/select";
import { ALL_EXPORTERS, EXPORTERS, LANGS, type Toast } from "./model";

export function ProfileSettings({
  profile,
  onSaved,
  onError,
  notify,
  onDiagnostics,
}: {
  profile: ProfileView;
  onSaved: (profile: ProfileView) => void;
  onError: (message: string) => void;
  notify: (kind: Toast["kind"], message: string) => void;
  onDiagnostics: () => void;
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
      notify("success", profile.running ? t("settings.savedNextRun") : t("settings.saved"));
    } catch (err) {
      onError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="settings" onSubmit={submit}>
      {profile.running ? (
        <div className="settings-running-banner" role="status">
          <Icon name="info" size={16} />
          <p>{t("settings.runningBanner")}</p>
        </div>
      ) : null}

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
          <div className="field">
            <span>{t("settings.splatnetLanguage")}</span>
            <Select
              value={form.userLang}
              options={LANGS.map(([value, label]) => ({ value, label }))}
              onChange={(next) => set("userLang", next)}
              disabled={form.exporters.includes("splashcat")}
              ariaLabel={t("settings.splatnetLanguage")}
            />
            {form.exporters.includes("splashcat") ? (
              <small>{t("settings.splashcatLanguageNote")}</small>
            ) : null}
          </div>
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
        <div className="settings-diagnostics">
          <div>
            <strong>{t("diagnostics.title")}</strong>
            <p>{t("diagnostics.subtitle")}</p>
          </div>
          <button type="button" className="btn small ghost" onClick={onDiagnostics}>
            <Icon name="terminal" size={15} />
            {t("diagnostics.open")}
          </button>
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
