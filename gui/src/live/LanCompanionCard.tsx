import { S3SI, type LiveInfo, type LiveSettings, type LiveStatus } from "../mygo";
import { t } from "../i18n";
import { Icon } from "../components/icons";
import { StatusDot, Toggle } from "../components/ui";
import { Select } from "../components/select";
import { cls, errText } from "../utils/format";
import type { Toast } from "../profiles/model";
import { QrCode } from "./QrCode";

/**
 * LAN companion card.
 *
 * Off by default. Enabling it widens the live server bind to 0.0.0.0, but only
 * `/companion` and its read-only stream are exposed to the network; the OBS
 * overlay, layout writes and diagnostics keep rejecting non-loopback peers.
 * The QR is generated locally from the selected private IPv4 plus the short
 * process token, so phones can scan without typing a URL.
 */
export function LanCompanionCard({
  settings,
  info,
  status,
  notify,
  onUpdate,
}: {
  settings: LiveSettings | null;
  info: LiveInfo | null;
  status: LiveStatus | null;
  notify: (kind: Toast["kind"], message: string) => void;
  onUpdate: <K extends keyof LiveSettings>(key: K, value: LiveSettings[K]) => void;
}) {
  const ips = info?.lanIPs ?? [];
  const enabled = settings?.lanCompanion ?? false;
  const selected = settings?.lanIP && ips.includes(settings.lanIP)
    ? settings.lanIP
    : ips[0] ?? "";
  const running = status?.running ?? false;
  const port = status?.port ?? settings?.port ?? 8765;
  const token = settings?.lanToken ?? "";
  const url = selected
    ? `http://${selected}:${port}/companion${token ? `?t=${encodeURIComponent(token)}` : ""}`
    : "";
  const active = status?.companionActive ?? false;
  const needsRestart = running && enabled !== active;
  // Go mints the token asynchronously on first enable; never show a scan code
  // that would be rejected once the phone leaves loopback.
  const scannable = Boolean(url && token);

  const copy = async () => {
    if (!url) return;
    try {
      await S3SI.copyText(url);
      notify("success", t("live.copied"));
    } catch (err) {
      try {
        await navigator.clipboard.writeText(url);
        notify("success", t("live.copied"));
      } catch {
        notify("error", t("live.copyFailed", { error: errText(err) }));
      }
    }
  };

  const open = async () => {
    if (!url) return;
    try {
      await S3SI.openURL(url);
    } catch (err) {
      notify("error", errText(err));
    }
  };

  return (
    <section className={cls("card lan-card", enabled && "is-on")} data-lan-companion={enabled}>
      <div className="card-head">
        <div className="lan-head-text">
          <h3>
            <Icon name="wifi" size={17} />
            {t("live.lan.title")}
          </h3>
          <p className="card-hint">{t("live.lan.hint")}</p>
        </div>
        <div className="lan-switch">
          <span className={cls("lan-state", enabled ? "on" : "off")}>
            <StatusDot tone={enabled ? (needsRestart ? "warn" : "ok") : "idle"} />
            {enabled ? t("live.lan.on") : t("live.lan.off")}
          </span>
          <Toggle
            checked={enabled}
            onChange={(value) => onUpdate("lanCompanion", value)}
            label={t("live.lan.toggle")}
          />
        </div>
      </div>

      {!enabled ? (
        <div className="lan-idle">
          <Icon name="wifi" size={20} />
          <p>{t("live.lan.offHint")}</p>
        </div>
      ) : (
        <div className="lan-body">
          <div className="lan-code">
            {scannable ? (
              <QrCode text={url} size={148} label={t("live.lan.qrLabel")} />
            ) : (
              <div className="lan-qr lan-qr-empty" style={{ width: 148, height: 148 }}>
                <Icon name="wifi" size={26} />
              </div>
            )}
            <span className="lan-code-caption">
              {scannable ? t("live.lan.scan") : t("live.lan.noNetwork")}
            </span>
          </div>

          <div className="lan-detail">
            <div className="lan-row">
              <span className="lan-label">{t("live.lan.ip")}</span>
              {ips.length > 1 ? (
                <Select
                  value={selected}
                  options={ips.map((ip) => ({ value: ip, label: ip }))}
                  onChange={(value) => onUpdate("lanIP", value)}
                  ariaLabel={t("live.lan.ip")}
                  className="lan-ip-select"
                />
              ) : (
                <code className="lan-ip-value">{selected || t("live.lan.noNetwork")}</code>
              )}
            </div>

            <code className="lan-url" title={url}>{url || t("live.lan.noNetwork")}</code>

            <div className="lan-actions">
              <button type="button" className="btn small primary" onClick={() => void copy()} disabled={!url}>
                <Icon name="copy" size={15} />
                {t("live.lan.copy")}
              </button>
              <button type="button" className="btn small ghost" onClick={() => void open()} disabled={!url || !running}>
                <Icon name="external" size={15} />
                {t("live.lan.open")}
              </button>
            </div>

            <div className="lan-notes">
              <p>
                <Icon name="info" size={14} />
                <span>{t("live.lan.wifiHint")}</span>
              </p>
              <p>
                <Icon name="shield" size={14} />
                <span>{t("live.lan.firewallHint")}</span>
              </p>
              <p>
                <Icon name="broadcast" size={14} />
                <span>{t("live.lan.tokenHint")}</span>
              </p>
              {enabled && !running ? (
                <p>
                  <Icon name="play" size={14} />
                  <span>{t("live.lan.startHint")}</span>
                </p>
              ) : null}
              {needsRestart ? (
                <p className="lan-note-warn">
                  <Icon name="alert" size={14} />
                  <span>{t("live.lan.restartHint")}</span>
                </p>
              ) : null}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
