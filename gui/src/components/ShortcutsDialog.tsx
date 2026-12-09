import { t, type TKey } from "../i18n";
import { modLabel } from "../utils/format";
import { Kbd, Modal } from "./ui";

const ROWS: Array<{ keys: string; labelKey: TKey }> = [
  { keys: modLabel("K"), labelKey: "shortcuts.palette" },
  { keys: modLabel("N"), labelKey: "shortcuts.newProfile" },
  { keys: `${modLabel("1")} ${modLabel("2")} ${modLabel("3")}`, labelKey: "shortcuts.tabs" },
  { keys: modLabel("L"), labelKey: "shortcuts.live" },
  { keys: modLabel("↵"), labelKey: "shortcuts.upload" },
  { keys: "↑ ↓", labelKey: "shortcuts.profileList" },
  { keys: "esc", labelKey: "shortcuts.escape" },
  { keys: "?", labelKey: "shortcuts.help" },
];

/** Progressive disclosure for every keyboard affordance in the app. */
export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal title={t("shortcuts.title")} subtitle={t("shortcuts.subtitle")} onClose={onClose}>
      <ul className="shortcut-list">
        {ROWS.map((row) => (
          <li key={row.labelKey} className="shortcut-row">
            <span className="shortcut-keys">
              {row.keys.split(" ").map((key, index) => <Kbd key={`${row.labelKey}-${index}`}>{key}</Kbd>)}
            </span>
            <span>{t(row.labelKey)}</span>
          </li>
        ))}
      </ul>
      <p className="modal-hint shortcut-note">{t("shortcuts.note")}</p>
    </Modal>
  );
}
