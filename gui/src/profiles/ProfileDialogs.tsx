import type { FormEvent } from "react";
import type { LoginUpdate, ProfileView } from "../mygo";
import { t, tb } from "../i18n";
import { cls } from "../utils/format";
import { Icon } from "../components/icons";
import { Modal, Spinner } from "../components/ui";

export function CreateProfileDialog({
  name,
  busy,
  onNameChange,
  onClose,
  onCancel,
  onSubmit,
}: {
  name: string;
  busy: boolean;
  onNameChange: (value: string) => void;
  onClose: () => void;
  onCancel: () => void;
  onSubmit: (event: FormEvent) => void;
}) {
  return (
    <Modal
      title={t("modal.newProfileTitle")}
      subtitle={t("modal.newProfileSubtitle")}
      onClose={onClose}
    >
      <form className="create-form" onSubmit={onSubmit}>
        <label className="field">
          <span>{t("modal.name")}</span>
          <input
            autoFocus
            type="text"
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            placeholder={t("settings.namePlaceholder")}
            maxLength={60}
          />
        </label>
        <p className="modal-hint">{t("modal.createHint")}</p>
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>
            {t("common.cancel")}
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? <Spinner /> : <Icon name="plus" />}
            {t("common.create")}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function ConsentDialog({
  loginMode,
  onClose,
  onAgree,
  onOpenNxapi,
}: {
  loginMode: string | undefined;
  onClose: () => void;
  onAgree: () => void;
  onOpenNxapi: () => void;
}) {
  return (
    <Modal title={t("consent.title")} subtitle={t("consent.subtitle")} onClose={onClose}>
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
              onOpenNxapi();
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
          {loginMode === "embedded" ? t("loginMode.embedded.label") : t("loginMode.external.label")}
          {t("consent.switchHint")}
        </p>
        <p className="consent-note">{t("consent.remember")}</p>
      </div>
      <div className="modal-actions">
        <button type="button" className="btn ghost" onClick={onClose}>
          {t("common.cancel")}
        </button>
        <button type="button" className="btn primary" onClick={onAgree}>
          <Icon name="check" />
          {t("consent.agree")}
        </button>
      </div>
    </Modal>
  );
}

export function LoginDialog({
  loginState,
  loginProfile,
  manualUrl,
  manualBusy,
  onManualChange,
  onSubmitManual,
  onClose,
  onCancel,
  onRetry,
  onOpenUrl,
}: {
  loginState: LoginUpdate;
  loginProfile: ProfileView | null;
  manualUrl: string;
  manualBusy: boolean;
  onManualChange: (value: string) => void;
  onSubmitManual: () => void;
  onClose: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onOpenUrl: (url: string) => void;
}) {
  const manualCallbackForm = (
    <div className="manual-row">
      <input
        type="text"
        value={manualUrl}
        onChange={(e) => onManualChange(e.target.value)}
        placeholder="npf71b963c1b7b6d119://auth#session_token_code=…"
        autoFocus={loginState.mode === "external"}
      />
      <button
        type="button"
        className="btn small"
        onClick={onSubmitManual}
        disabled={manualBusy || !manualUrl.trim()}
      >
        {manualBusy ? <Spinner size={14} /> : t("common.submit")}
      </button>
    </div>
  );

  return (
    <Modal
      title={t("login.title")}
      subtitle={loginProfile ? t("login.subtitle", { name: loginProfile.name }) : undefined}
      onClose={onClose}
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
                onClick={() => onOpenUrl(loginState.url)}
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
            <button type="button" className="btn ghost" onClick={onCancel}>
              {t("login.cancel")}
            </button>
          ) : (
            <button type="button" className="btn" onClick={onClose}>
              {t("login.close")}
            </button>
          )}
          {loginState.state === "error" && loginProfile ? (
            <button type="button" className="btn primary" onClick={onRetry}>
              <Icon name="refresh" />
              {t("login.retry")}
            </button>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}

export function DeleteProfileDialog({
  profile,
  busy,
  onClose,
  onConfirm,
}: {
  profile: ProfileView;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      title={t("delete.title", { name: profile.name })}
      subtitle={t("delete.subtitle")}
      onClose={onClose}
    >
      <div className="danger-card">
        <Icon name="alert" size={22} />
        <div>
          <strong>{t("delete.cannotUndo")}</strong>
          <p>{t("delete.backupHint")}</p>
        </div>
      </div>
      <div className="modal-actions">
        <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>
          {t("common.cancel")}
        </button>
        <button type="button" className="btn danger" onClick={onConfirm} disabled={busy}>
          {busy ? <Spinner /> : <Icon name="trash" />}
          {t("common.delete")}
        </button>
      </div>
    </Modal>
  );
}
