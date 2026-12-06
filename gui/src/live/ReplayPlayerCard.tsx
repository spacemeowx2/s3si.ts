import { S3SI, type LiveStatus } from "../mygo";
import { t } from "../i18n";
import { errText } from "../utils/format";
import { Icon } from "../components/icons";
import type { Toast } from "../profiles/model";

/**
 * Integrated 16:9 replay player. In file mode the analysis server serves a
 * scrub-able `/player` page that renders the video with the Splatoon 3 overlay
 * on top, so the recording plays right inside the Live workspace.
 */
export function ReplayPlayerCard({
  status,
  running,
  kind,
  notify,
}: {
  status: LiveStatus | null;
  running: boolean;
  kind: string;
  notify: (kind: Toast["kind"], message: string) => void;
}) {
  if (kind !== "file") return null;

  const openPlayer = async () => {
    try {
      await S3SI.openReplayURL();
    } catch (err) {
      notify("error", errText(err));
    }
  };

  if (!running || !status?.replayUrl) {
    return (
      <section className="live-replay-card live-replay-empty">
        <div className="live-replay-placeholder">
          <span className="live-replay-icon" aria-hidden="true">
            <Icon name="play" size={24} />
          </span>
          <strong>{t("live.replay.emptyTitle")}</strong>
          <p>{t("live.replay.emptyHint")}</p>
        </div>
      </section>
    );
  }

  return (
    <section className="live-replay-card">
      <div className="live-replay-head">
        <div className="live-replay-title">
          <strong>{t("live.replay.title")}</strong>
          <small>
            {t("live.replay.urlLabel")}
            <code>{status.replayUrl}</code>
          </small>
        </div>
        <button type="button" className="btn small" onClick={() => void openPlayer()}>
          <Icon name="external" size={15} />
          {t("live.replay.openInBrowser")}
        </button>
      </div>
      <div className="live-replay-frame-wrap">
        <iframe
          className="live-replay-frame"
          src={status.replayUrl}
          title={t("live.replay.frameTitle")}
          allow="autoplay; fullscreen"
        />
      </div>
    </section>
  );
}
