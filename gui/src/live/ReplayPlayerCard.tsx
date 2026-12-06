import { S3SI, type LiveStatus } from "../mygo";
import { t, tb } from "../i18n";
import { errText } from "../utils/format";
import { Icon } from "../components/icons";
import { Spinner } from "../components/ui";
import type { Toast } from "../profiles/model";
import { baseName, fmtBytes } from "./model";

/**
 * Integrated 16:9 replay player. In file mode the analysis server serves a
 * scrub-able `/player` page that renders the video with the Splatoon 3 overlay
 * on top, so the recording plays right inside the Live workspace.
 *
 * The card is also the file-mode call to action: choosing an MKV used to
 * update a path field with no visible response, so the empty state is now a
 * real play button and starting renders progress before the first frame.
 */
export function ReplayPlayerCard({
  status,
  running,
  kind,
  file,
  busy,
  state,
  onStart,
  onPick,
  notify,
}: {
  status: LiveStatus | null;
  running: boolean;
  kind: string;
  file: string;
  busy: string | null;
  state: string;
  onStart: () => void;
  onPick: () => void;
  notify: (kind: Toast["kind"], message: string) => void;
}) {
  if (kind !== "file") return null;

  const hasFile = file.trim().length > 0;
  const fileLabel = hasFile ? baseName(file) : "";
  const preparing = state === "preparing" || state === "starting" ||
    busy === "start";

  const openPlayer = async () => {
    try {
      await S3SI.openReplayURL();
    } catch (err) {
      notify("error", errText(err));
    }
  };

  if (preparing) {
    const progress = status?.progress;
    return (
      <section className="live-replay-card live-replay-empty live-replay-busy">
        <div className="live-replay-placeholder">
          <Spinner size={26} />
          <strong>
            {state === "preparing"
              ? t("live.replay.preparing")
              : t("live.replay.starting")}
          </strong>
          <p>
            {progress
              ? `${progress.label} · ${fmtBytes(progress.done)} / ${fmtBytes(progress.total)}`
              : t("live.replay.preparingHint")}
          </p>
        </div>
      </section>
    );
  }

  if (running && status?.replayUrl) {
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
            key={status.replayUrl}
            className="live-replay-frame"
            src={status.replayUrl}
            title={t("live.replay.frameTitle")}
            allow="autoplay; fullscreen"
          />
        </div>
      </section>
    );
  }

  if (state === "error" && (status?.error || status?.message)) {
    return (
      <section className="live-replay-card live-replay-empty live-replay-error">
        <div className="live-replay-placeholder">
          <span className="live-replay-icon danger" aria-hidden="true">
            <Icon name="broadcast" size={24} />
          </span>
          <strong>{t("live.replay.errorTitle")}</strong>
          <p>{tb(status?.error || status?.message || "")}</p>
          <div className="live-replay-actions">
            <button
              type="button"
              className="btn small primary"
              onClick={onStart}
              disabled={!hasFile || busy !== null}
            >
              <Icon name="play" size={15} />
              {t("live.replay.retry")}
            </button>
            <button type="button" className="btn small" onClick={onPick} disabled={busy !== null}>
              <Icon name="folder" size={15} />
              {t("live.replay.change")}
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="live-replay-card live-replay-empty">
      <div className="live-replay-placeholder">
        <button
          type="button"
          className="live-replay-play"
          onClick={hasFile ? onStart : onPick}
          disabled={busy !== null}
          title={hasFile ? t("live.replay.start") : t("live.replay.pick")}
        >
          {busy === "start" ? <Spinner size={24} /> : <Icon name={hasFile ? "play" : "folder"} size={24} />}
        </button>
        <strong>
          {hasFile ? t("live.replay.readyTitle") : t("live.replay.emptyTitle")}
        </strong>
        <p>
          {hasFile
            ? t("live.replay.readyHint", { name: fileLabel })
            : t("live.replay.emptyHint")}
        </p>
        <div className="live-replay-actions">
          {hasFile ? (
            <button
              type="button"
              className="btn small primary"
              onClick={onStart}
              disabled={busy !== null}
            >
              <Icon name="play" size={15} />
              {t("live.replay.start")}
            </button>
          ) : null}
          <button type="button" className="btn small" onClick={onPick} disabled={busy !== null}>
            <Icon name="folder" size={15} />
            {hasFile ? t("live.replay.change") : t("live.replay.pick")}
          </button>
        </div>
        <small className="live-replay-remux-hint">{t("live.replay.remuxHint")}</small>
      </div>
    </section>
  );
}
