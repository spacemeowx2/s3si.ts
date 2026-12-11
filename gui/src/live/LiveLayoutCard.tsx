import { useCallback, useRef, useState } from "react";
import { S3SI, type OverlayLayout } from "../mygo";
import { t, type TKey } from "../i18n";
import { Icon } from "../components/icons";
import { Spinner } from "../components/ui";
import { Select } from "../components/select";
import {
  useDebouncedTask,
  useMountTask,
  useWindowMessage,
} from "../framework/hooks";
import { cls, errText } from "../utils/format";
import type { Toast } from "../profiles/model";

const MODULE_IDS = ["score", "team", "victims", "chart", "multi"] as const;
type ModuleId = (typeof MODULE_IDS)[number];

const DEFAULT_POST_MATCH_LINGER_SEC = 15;
const MIN_POST_MATCH_LINGER_SEC = 0;
const MAX_POST_MATCH_LINGER_SEC = 60;

/** The two left-timeline renderers that ship in `overlay.html`. */
const CHART_STYLES = ["advantage", "classic"] as const;
type ChartStyle = (typeof CHART_STYLES)[number];
const DEFAULT_CHART_STYLE: ChartStyle = "advantage";

function normalizeChartStyle(value: unknown): ChartStyle {
  return typeof value === "string" &&
      (CHART_STYLES as readonly string[]).includes(value)
    ? value as ChartStyle
    : DEFAULT_CHART_STYLE;
}

function normalizeLinger(value: unknown): number {
  const seconds = typeof value === "number" && Number.isFinite(value)
    ? Math.round(value)
    : DEFAULT_POST_MATCH_LINGER_SEC;
  return Math.max(
    MIN_POST_MATCH_LINGER_SEC,
    Math.min(MAX_POST_MATCH_LINGER_SEC, seconds),
  );
}

const MODULE_LABELS: Record<ModuleId, TKey> = {
  score: "live.layout.module.score",
  team: "live.layout.module.team",
  victims: "live.layout.module.victims",
  chart: "live.layout.module.chart",
  multi: "live.layout.module.multi",
};

function moduleAt() {
  return { x: 0, y: 0, scale: 1, visible: true };
}

function defaultLayout(): OverlayLayout {
  return {
    version: 1,
    modules: {
      score: moduleAt(),
      team: moduleAt(),
      victims: moduleAt(),
      chart: moduleAt(),
      multi: moduleAt(),
    },
    postMatchLingerSec: DEFAULT_POST_MATCH_LINGER_SEC,
    chartStyle: DEFAULT_CHART_STYLE,
  };
}

function withModule(
  layout: OverlayLayout,
  id: ModuleId,
  patch: Partial<OverlayLayout["modules"][ModuleId]>,
): OverlayLayout {
  return {
    ...layout,
    modules: {
      ...layout.modules,
      [id]: { ...layout.modules[id], ...patch },
    },
  };
}

function compactLayout(layout: OverlayLayout): OverlayLayout {
  // "Compact" hides the timeline and shrinks the panels; it is about panel
  // size, so the streamer's chart flavour and linger window survive.
  let next: OverlayLayout = {
    ...defaultLayout(),
    postMatchLingerSec: layout.postMatchLingerSec,
    chartStyle: normalizeChartStyle(layout.chartStyle),
  };
  next = withModule(next, "chart", { visible: false });
  next = withModule(next, "score", { scale: 0.9 });
  next = withModule(next, "team", { scale: 0.9 });
  next = withModule(next, "victims", { scale: 0.85 });
  return next;
}

function isOverlayLayout(value: unknown): value is OverlayLayout {
  if (!value || typeof value !== "object") return false;
  const modules = (value as { modules?: unknown }).modules;
  if (!modules || typeof modules !== "object") return false;
  return MODULE_IDS.every((id) => {
    const mod = (modules as Record<string, unknown>)[id];
    return Boolean(mod && typeof mod === "object");
  });
}

/**
 * Edits the overlay layout without the live server: `overlay.html` runs in a
 * local srcDoc preview and the GUI persists the layout through Go. Controls
 * live on the card, so the 1920x1080 preview contains only the panels the
 * streamer is arranging.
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
  const [layout, setLayout] = useState<OverlayLayout | null>(null);
  const [overlayHtml, setOverlayHtml] = useState("");
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const editorURL = url ? `${url.replace(/\/$/, "")}/?edit=1` : "";

  useMountTask(async (signal) => {
    try {
      const [saved, html] = await Promise.all([
        S3SI.liveLayout(),
        S3SI.liveOverlayHTML(),
      ]);
      if (signal.aborted) return;
      setLayout(
        isOverlayLayout(saved)
          ? {
            ...saved,
            postMatchLingerSec: normalizeLinger(saved.postMatchLingerSec),
            chartStyle: normalizeChartStyle(saved.chartStyle),
          }
          : defaultLayout(),
      );
      setOverlayHtml(html);
    } catch (err) {
      if (!signal.aborted) notify("error", errText(err));
    }
  });

  const persist = useDebouncedTask<OverlayLayout>(350, async (next) => {
    try {
      await S3SI.saveLiveLayout(next);
    } catch (err) {
      notify("error", errText(err));
    }
  });

  const sendLayout = useCallback((next: OverlayLayout) => {
    frameRef.current?.contentWindow?.postMessage(
      { type: "s3si-layout-set", layout: next },
      "*",
    );
  }, []);

  const commit = (next: OverlayLayout, immediate: boolean) => {
    setLayout(next);
    sendLayout(next);
    if (!immediate) {
      persist.schedule(next);
      return;
    }
    // Discrete controls should survive closing the card immediately.
    persist.cancel();
    void S3SI.saveLiveLayout(next).catch((err) => {
      notify("error", errText(err));
    });
  };

  useWindowMessage((event) => {
    if (event.source !== frameRef.current?.contentWindow) return;
    const data = event.data as { type?: string; layout?: unknown } | null;
    if (!data || data.type !== "s3si-overlay-layout") return;
    if (!isOverlayLayout(data.layout)) return;
    const next: OverlayLayout = {
      ...data.layout,
      chartStyle: normalizeChartStyle(data.layout.chartStyle),
    };
    setLayout(next);
    persist.schedule(next);
  });

  const openInBrowser = async () => {
    if (!editorURL) return;
    try {
      await S3SI.openURL(editorURL);
    } catch (err) {
      notify("error", errText(err));
    }
  };

  const toggleModule = (id: ModuleId, visible: boolean) => {
    if (!layout) return;
    commit(withModule(layout, id, { visible }), true);
  };

  const active = editing;
  const previewReady = overlayHtml !== "" && layout !== null;

  return (
    <section className="card live-layout-card">
      <div className="card-head">
        <div>
          <h3>{t("live.layout.title")}</h3>
          <p className="card-hint">{t("live.layout.hint")}</p>
        </div>
        <div className="live-layout-actions">
          {running ? (
            <button
              type="button"
              className="btn small ghost"
              onClick={() => void openInBrowser()}
            >
              <Icon name="external" size={15} />
              {t("live.layout.openWindow")}
            </button>
          ) : null}
          <button
            type="button"
            className={cls("btn small", active && "ghost", !active && "primary")}
            onClick={() => setEditing((value) => !value)}
            disabled={!previewReady && !active}
          >
            <Icon name={active ? "x" : "settings"} size={15} />
            {active ? t("live.layout.collapse") : t("live.layout.edit")}
          </button>
        </div>
      </div>

      {editing ? (
        <>
          {layout ? (
            <div className="live-layout-controls">
              <div className="live-layout-toggles">
                {MODULE_IDS.map((id) => (
                  <label className="live-layout-toggle" key={id}>
                    <input
                      type="checkbox"
                      data-module={id}
                      checked={layout.modules[id].visible}
                      onChange={(event) =>
                        toggleModule(id, event.target.checked)}
                    />
                    {t(MODULE_LABELS[id])}
                  </label>
                ))}
              </div>
              <div className="live-layout-buttons">
                <button
                  type="button"
                  className="btn small live-layout-compact"
                  onClick={() => commit(compactLayout(layout), true)}
                >
                  {t("live.layout.compact")}
                </button>
                <button
                  type="button"
                  className="btn small ghost live-layout-reset"
                  onClick={() => commit(defaultLayout(), true)}
                >
                  {t("live.layout.reset")}
                </button>
              </div>
              <label className="field live-layout-linger">
                <span>{t("live.layout.postMatchLinger")}</span>
                <input
                  type="number"
                  min={MIN_POST_MATCH_LINGER_SEC}
                  max={MAX_POST_MATCH_LINGER_SEC}
                  step={1}
                  value={layout.postMatchLingerSec}
                  onChange={(event) => {
                    const raw = event.target.value;
                    if (raw.trim() === "") return;
                    const next = Number(raw);
                    if (!Number.isFinite(next)) return;
                    commit(
                      {
                        ...layout,
                        postMatchLingerSec: normalizeLinger(next),
                      },
                      true,
                    );
                  }}
                />
                <small>{t("live.layout.postMatchLingerHint")}</small>
              </label>
              <div className="field live-layout-chart-style">
                <span>{t("live.layout.chartStyle")}</span>
                <Select
                  value={normalizeChartStyle(layout.chartStyle)}
                  options={CHART_STYLES.map((style) => ({
                    value: style,
                    label: t(
                      style === "classic"
                        ? "live.layout.chartClassic"
                        : "live.layout.chartAdvantage",
                    ),
                  }))}
                  onChange={(next) =>
                    commit(
                      { ...layout, chartStyle: normalizeChartStyle(next) },
                      true,
                    )}
                  ariaLabel={t("live.layout.chartStyle")}
                />
                <small>{t("live.layout.chartStyleHint")}</small>
              </div>
            </div>
          ) : null}

          <div className="live-layout-stage">
            {previewReady ? (
              <iframe
                ref={frameRef}
                className="live-layout-frame"
                srcDoc={overlayHtml}
                title={t("live.layout.title")}
                onLoad={() => {
                  if (layout) sendLayout(layout);
                }}
              />
            ) : (
              <div className="live-layout-loading">
                <Spinner />
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="live-layout-empty">
          <Icon name="settings" size={20} />
          <p>{t("live.layout.emptyIdle")}</p>
        </div>
      )}

      <p className="live-layout-tip">{t("live.layout.tip")}</p>
    </section>
  );
}
