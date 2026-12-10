import { useState } from "react";
import { S3SI } from "../mygo";
import { t } from "../i18n";
import { errText } from "../utils/format";
import { Icon } from "../components/icons";
import { Modal, Spinner } from "../components/ui";
import type { Toast } from "./model";

/**
 * First-run (and upgrade) consent. It is deliberately not dismissible: the
 * user must pick "accept" or "decline" before automatic accuracy reports are
 * possible. Declining never blocks explicit single-match feedback.
 */
export function ExperienceProgramDialog({
  onDone,
  notify,
}: {
  onDone: (consent: "accepted" | "declined") => void;
  notify: (kind: Toast["kind"], message: string) => void;
}) {
  const [busy, setBusy] = useState<"accepted" | "declined" | null>(null);

  const choose = async (consent: "accepted" | "declined") => {
    if (busy) return;
    setBusy(consent);
    try {
      await S3SI.setExperienceProgramConsent(consent);
      onDone(consent);
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal
      title={t("experience.title")}
      subtitle={t("experience.subtitle")}
      onClose={() => undefined}
      closable={false}
    >
      <div className="experience-consent">
        <div className="experience-hero">
          <span className="experience-icon">
            <Icon name="shield" size={22} />
          </span>
          <p>{t("experience.intro")}</p>
        </div>
        <ul className="experience-points">
          <li>{t("experience.pointAccuracy")}</li>
          <li>{t("experience.pointStats")}</li>
          <li>{t("experience.pointPrivacy")}</li>
          <li>{t("experience.pointLeave")}</li>
        </ul>
        <div className="experience-actions">
          <button
            type="button"
            className="btn ghost"
            onClick={() => void choose("declined")}
            disabled={busy !== null}
          >
            {busy === "declined" ? <Spinner size={14} /> : null}
            {t("experience.decline")}
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => void choose("accepted")}
            disabled={busy !== null}
          >
            {busy === "accepted" ? <Spinner size={14} /> : <Icon name="check" size={15} />}
            {t("experience.accept")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
