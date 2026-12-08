import { useState } from "react";
import { S3SI } from "../mygo";
import { t } from "../i18n";
import { Icon } from "../components/icons";
import { cls, errText } from "../utils/format";
import type { Toast } from "../profiles/model";

/**
 * Embeds the overlay's own editor (`/?edit=1`) instead of re-implementing the
 * panels: what the user drags is exactly what OBS renders. The editor writes
 * the layout through the live server, so saving works while the source is
 * already attached to OBS.
 */
export function LiveLayoutCard({
  running,
  url,
  notify,
}: {
  running: boolean;
  url: string;
  notify: (kind: Toast["kind"], message: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const editorURL = url ? `${url.replace(/\/$/, "")}/?edit=1` : "";

  const openInBrowser = async () => {
    if (!editorURL) return;
    try {
      await S3SI.openURL(editorURL);
    } catch (err) {
      notify("error", errText(err));
    }
  };

  const active = running && editing;

  return (
    <section className="card live-layout-card">
      <div className="card-head">
        <div>
          <h3>{t("live.layout.title")}</h3>
          <p className="card-hint">{t("live.layout.hint")}</p>
        </div>
        <div className="live-layout-actions">
          <button
            type="button"
            className="btn small ghost"
            onClick={() => void openInBrowser()}
            disabled={!running}
          >
            <Icon name="external" size={15} />
            {t("live.layout.openWindow")}
          </button>
          <button
            type="button"
            className={cls("btn small", active && "ghost", !active && "primary")}
            onClick={() => setEditing((value) => !value)}
            disabled={!running}
          >
            <Icon name={active ? "x" : "settings"} size={15} />
            {active ? t("live.layout.collapse") : t("live.layout.edit")}
          </button>
        </div>
      </div>

      {active ? (
        <div className="live-layout-stage">
          <iframe
            key={editorURL}
            className="live-layout-frame"
            src={editorURL}
            title={t("live.layout.title")}
          />
        </div>
      ) : (
        <div className={cls("live-layout-empty", !running && "is-disabled")}>
          <Icon name="settings" size={20} />
          <p>{running ? t("live.layout.emptyIdle") : t("live.layout.needStart")}</p>
        </div>
      )}

      <p className="live-layout-tip">{t("live.layout.tip")}</p>
    </section>
  );
}
