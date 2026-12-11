import { useId, useRef, type ReactNode } from "react";
import { useFocusTrap, useWindowKey } from "../framework/hooks";
import { avatarLabel, cls, hashHue } from "../utils/format";
import { t } from "../i18n";
import { Icon } from "./icons";
import type { Status } from "../profiles/model";

export function Avatar({
  id,
  name,
  size = "md",
}: {
  id: string;
  name: string;
  size?: "sm" | "md" | "lg";
}) {
  const hue = hashHue(id);
  const style = {
    background: `linear-gradient(145deg, hsl(${hue} 85% 68%), hsl(${(hue + 48) % 360} 85% 58%))`,
  };
  return (
    <span className={cls("avatar", `avatar-${size}`)} style={style} aria-hidden="true">
      {avatarLabel(name)}
    </span>
  );
}

export function StatusDot({ tone }: { tone: Status["tone"] }) {
  return <span className={cls("status-dot", `tone-${tone}`)} aria-hidden="true" />;
}

export function Spinner({ size = 16 }: { size?: number }) {
  return <span className="spinner" style={{ width: size, height: size }} aria-hidden="true" />;
}

export function StatCard({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint: string;
  tone: "ok" | "info" | "idle";
}) {
  return (
    <section className={cls("card stat-card", `stat-${tone}`)}>
      <span className="stat-label">{label}</span>
      <strong className="stat-value">{value}</strong>
      <span className="stat-hint">{hint}</span>
    </section>
  );
}

export function Toggle({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={cls("toggle", checked && "on")}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="toggle-knob" />
    </button>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

export function Modal({
  title,
  subtitle,
  children,
  onClose,
  wide,
  closable = true,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  /** First-run consent needs an explicit choice, not a backdrop dismissal. */
  closable?: boolean;
}) {
  useWindowKey("Escape", () => {
    if (closable) onClose();
  });
  const panelRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  useFocusTrap(panelRef, true);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => closable && e.target === e.currentTarget && onClose()}
    >
      <div
        ref={panelRef}
        className={cls("modal", wide && "modal-wide")}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <header className="modal-head">
          <div>
            <h2 id={titleId}>{title}</h2>
            {subtitle ? <p>{subtitle}</p> : null}
          </div>
          {closable ? (
            <button type="button" className="icon-btn" onClick={onClose} aria-label={t("common.close")}>
              <Icon name="x" />
            </button>
          ) : null}
        </header>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
