import { useState } from "react";
import { S3SI, type ShareStatus } from "../mygo";
import { t } from "../i18n";
import { cls, errText } from "../utils/format";
import { Icon } from "../components/icons";
import { Modal, Spinner, Toggle } from "../components/ui";
import type { Toast } from "./model";

/**
 * First-run consent. Nothing is preselected: the accept button stays disabled
 * until the user ticks the main box, and raw video is a separate opt-in that
 * is disabled while overall consent is off.
 */
export function ShareConsentDialog({
  busy,
  onDecide,
}: {
  busy: boolean;
  onDecide: (consent: boolean, rawVideo: boolean) => void;
}) {
  const [agree, setAgree] = useState(false);
  const [rawVideo, setRawVideo] = useState(false);

  return (
    <Modal
      title={t("share.title")}
      subtitle={t("share.subtitle")}
      onClose={() => {
        if (!busy) onDecide(false, false);
      }}
    >
      <div className="share-dialog">
        <p className="share-lead">{t("share.intro")}</p>
        <ul className="share-points">
          <li>
            <Icon name="info" size={15} />
            <span>{t("share.point.events")}</span>
          </li>
          <li>
            <Icon name="info" size={15} />
            <span>{t("share.point.diffs")}</span>
          </li>
          <li>
            <Icon name="shield" size={15} />
            <span>{t("share.point.noCredentials")}</span>
          </li>
          <li>
            <Icon name="broadcast" size={15} />
            <span>{t("share.point.rawVideo")}</span>
          </li>
        </ul>

        <label className="share-check">
          <input
            type="checkbox"
            checked={agree}
            disabled={busy}
            onChange={(e) => {
              setAgree(e.target.checked);
              if (!e.target.checked) setRawVideo(false);
            }}
          />
          <span>
            <strong>{t("share.consentLabel")}</strong>
            <small>{t("share.consentHint")}</small>
          </span>
        </label>

        <label className={cls("share-check", !agree && "is-muted")}>
          <input
            type="checkbox"
            checked={rawVideo}
            disabled={!agree || busy}
            onChange={(e) => setRawVideo(e.target.checked)}
          />
          <span>
            <strong>{t("share.rawVideoLabel")}</strong>
            <small>{t("share.rawVideoHint")}</small>
          </span>
        </label>

        <p className="modal-hint">{t("share.privacyNote")}</p>
      </div>

      <div className="modal-actions">
        <button
          type="button"
          className="btn ghost"
          disabled={busy}
          onClick={() => onDecide(false, false)}
        >
          {t("share.decline")}
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={!agree || busy}
          onClick={() => onDecide(true, rawVideo)}
        >
          {busy ? <Spinner size={14} /> : <Icon name="shield" size={15} />}
          {t("share.accept")}
        </button>
      </div>
    </Modal>
  );
}

function statusLabel(status: ShareStatus): string {
  if (!status.consent) return t("share.statusOff");
  if (status.endpoint) return t("share.statusActive");
  return t("share.statusLocal");
}

/**
 * Settings card. It edits the same consent flag as the first-run dialog, so
 * turning the switch off here is the revocation path. Saving never uploads
 * queued samples: that is a separate, explicit button.
 */
export function ShareSettingsCard({
  status,
  onSaved,
  notify,
}: {
  status: ShareStatus;
  onSaved: (status: ShareStatus) => void;
  notify: (kind: Toast["kind"], message: string) => void;
}) {
  const [consent, setConsent] = useState(status.consent);
  const [rawVideo, setRawVideo] = useState(status.rawVideo);
  const [autoSend, setAutoSend] = useState(status.autoSend);
  const [endpoint, setEndpoint] = useState(status.endpoint);
  const [saving, setSaving] = useState(false);
  const [flushing, setFlushing] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      const next = await S3SI.saveShareSettings({
        asked: true,
        consent,
        rawVideo: consent && rawVideo,
        autoSend: consent && endpoint.trim() !== "" && autoSend,
        endpoint: endpoint.trim(),
      });
      setConsent(next.consent);
      setRawVideo(next.rawVideo);
      setAutoSend(next.autoSend);
      setEndpoint(next.endpoint);
      onSaved(next);
      notify(next.consent ? "success" : "info", t("share.saved"));
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setSaving(false);
    }
  };

  const flush = async () => {
    setFlushing(true);
    try {
      const result = await S3SI.flushShareOutbox();
      onSaved(await S3SI.shareStatus());
      notify(
        "info",
        result.sent + result.failed > 0
          ? t("share.flushed", { sent: result.sent, failed: result.failed })
          : t("share.flushEmpty"),
      );
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setFlushing(false);
    }
  };

  return (
    <section className="card update-section share-settings">
      <div className="card-head">
        <div>
          <h3>{t("share.settingsTitle")}</h3>
          <p className="card-hint">{t("share.settingsHint")}</p>
        </div>
        <span className={cls("share-status", status.consent ? "is-on" : "is-off")}>
          <span className={cls("status-dot", status.consent ? "tone-ok" : "tone-idle")} />
          {statusLabel(status)}
        </span>
      </div>

      <div className="share-checks">
        <div className="switch-row">
          <Toggle
            checked={consent}
            disabled={saving || flushing}
            label={t("share.consentToggle")}
            onChange={(next) => {
              setConsent(next);
              if (!next) {
                setRawVideo(false);
                setAutoSend(false);
              }
            }}
          />
          <div>
            <strong>{t("share.consentToggle")}</strong>
            <small>{t("share.revokeHint")}</small>
          </div>
        </div>
        <div className={cls("switch-row", !consent && "is-muted")}>
          <Toggle
            checked={consent && rawVideo}
            disabled={!consent || saving || flushing}
            label={t("share.rawVideoToggle")}
            onChange={setRawVideo}
          />
          <div>
            <strong>{t("share.rawVideoToggle")}</strong>
            <small>{t("share.rawVideoHint")}</small>
          </div>
        </div>
        <div className={cls("switch-row", (!consent || !endpoint.trim()) && "is-muted")}>
          <Toggle
            checked={consent && endpoint.trim() !== "" && autoSend}
            disabled={!consent || endpoint.trim() === "" || saving || flushing}
            label={t("share.autoSendToggle")}
            onChange={setAutoSend}
          />
          <div>
            <strong>{t("share.autoSendToggle")}</strong>
            <small>{t("share.autoSendHint")}</small>
          </div>
        </div>
      </div>

      <div className="form-grid">
        <label className="field">
          <span>{t("share.endpointLabel")}</span>
          <input
            type="url"
            value={endpoint}
            placeholder={t("share.endpointPlaceholder")}
            spellCheck={false}
            disabled={!consent || saving}
            onChange={(e) => setEndpoint(e.target.value)}
          />
          <small>{t("share.endpointHint")}</small>
        </label>
      </div>

      <div className="share-meta">
        <span>{t("share.outboxCount", { count: status.outboxCount })}</span>
        <span>
          {status.lastQueuedAt
            ? t("share.lastQueued", { time: status.lastQueuedAt })
            : t("share.neverQueued")}
        </span>
        <span>
          {status.lastSentAt
            ? t("share.lastSent", { time: status.lastSentAt })
            : t("share.neverSent")}
        </span>
      </div>
      {status.lastError ? <p className="share-error">{status.lastError}</p> : null}

      <div className="form-actions">
        <button
          type="button"
          className="btn small primary"
          onClick={() => void save()}
          disabled={saving || flushing}
        >
          {saving ? <Spinner size={14} /> : <Icon name="check" size={15} />}
          {t("share.save")}
        </button>
        <button
          type="button"
          className="btn small"
          onClick={() => void flush()}
          disabled={flushing || saving || !consent || status.outboxCount === 0}
        >
          {flushing ? <Spinner size={14} /> : <Icon name="upload" size={15} />}
          {t("share.flush")}
        </button>
        <button
          type="button"
          className="btn small ghost"
          onClick={() => void S3SI.openShareOutbox().catch((err) => notify("error", errText(err)))}
        >
          <Icon name="folder" size={15} />
          {t("share.openOutbox")}
        </button>
      </div>

      <p className="card-hint">{t("share.configureHint")}</p>
    </section>
  );
}
