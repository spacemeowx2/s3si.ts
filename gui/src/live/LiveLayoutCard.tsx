import { useCallback, useRef, useState } from "react";
import { S3SI, type OverlayLayout } from "../mygo";
import { t, type TKey } from "../i18n";
import { Icon } from "../components/icons";
import { Spinner } from "../components/ui";
import {
  useDebouncedTask,
  useMountTask,
  useWindowMessage,
} from "../framework/hooks";
import { cls, errText } from "../utils/format";
import type { Toast } from "../profiles/model";

const MODULE_IDS = ["score", "team", "victims", "chart", "multi"] as const;
type ModuleId = (typeof MODULE_IDS)[number];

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

function compactLayout(): OverlayLayout {
  let next = defaultLayout();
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
      setLayout(isOverlayLayout(saved) ? saved : defaultLayout());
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
    setLayout(data.layout);
    persist.schedule(data.layout);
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
                  onClick={() => commit(compactLayout(), true)}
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
