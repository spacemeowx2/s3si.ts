import { useMemo, useRef, useState } from "react";
import { Command } from "cmdk";
import { t } from "../i18n";
import { useCommandList, runCommand, type AppCommand } from "../framework/commands";
import { useFocusTrap, useHotkey } from "../framework/hooks";
import { readRecentCommands } from "../utils/store";
import { Icon } from "./icons";

/**
 * ⌘K command palette. It renders whatever the mounted surfaces registered,
 * puts the most recent intents first, and filters on labels plus hidden
 * keywords so users can type what they mean instead of where to click.
 */
export function CommandPalette({ onClose }: { onClose: () => void }) {
  const commands = useCommandList();
  const [query, setQuery] = useState("");
  const panelRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(panelRef, true);
  useHotkey("escape", onClose, { allowInEditable: true });

  const groups = useMemo(() => {
    const recentIds = readRecentCommands();
    const byId = new Map(commands.map((command) => [command.id, command]));
    const recent = recentIds
      .map((id) => byId.get(id))
      .filter((command): command is AppCommand => Boolean(command));
    const rest = commands.filter((command) => !recentIds.includes(command.id));

    const out: Array<{ name: string; items: AppCommand[] }> = [];
    for (const command of rest) {
      const group = out.find((candidate) => candidate.name === command.group);
      if (group) group.items.push(command);
      else out.push({ name: command.group, items: [command] });
    }
    const rank = (items: AppCommand[]) =>
      items.reduce((max, command) => Math.max(max, command.priority ?? 0), 0);
    out.sort((a, b) => rank(b.items) - rank(a.items));

    if (!query.trim() && recent.length > 0) {
      out.unshift({ name: t("command.groupRecent"), items: recent });
    }
    return out;
  }, [commands, query]);

  return (
    <div
      className="palette-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <Command
        ref={panelRef}
        className="palette"
        label={t("command.open")}
        role="dialog"
        aria-modal="true"
        shouldFilter
        loop
      >
        <div className="palette-search-row">
          <Icon name="search" size={17} />
          <Command.Input
            className="palette-search"
            autoFocus
            value={query}
            onValueChange={setQuery}
            placeholder={t("command.placeholder")}
          />
          <kbd className="kbd">esc</kbd>
        </div>
        <Command.List className="palette-list">
          <Command.Empty className="palette-empty">
            <strong>{t("command.empty")}</strong>
            <span>{t("command.emptyHint")}</span>
          </Command.Empty>
          {groups.map((group) => (
            <Command.Group key={group.name} heading={group.name} className="palette-group">
              {group.items.map((command) => (
                <Command.Item
                  key={command.id}
                  value={`${command.label} ${command.id} ${(command.keywords ?? []).join(" ")}`}
                  disabled={command.disabled}
                  className="palette-item"
                  onSelect={() => {
                    onClose();
                    runCommand(command);
                  }}
                >
                  <span className="palette-item-icon">
                    {command.icon ? <Icon name={command.icon} size={16} /> : null}
                  </span>
                  <span className="palette-item-text">
                    <span className="palette-item-label">{command.label}</span>
                    {command.hint ? <span className="palette-item-hint">{command.hint}</span> : null}
                  </span>
                  {command.shortcut ? <kbd className="kbd">{command.shortcut}</kbd> : null}
                </Command.Item>
              ))}
            </Command.Group>
          ))}
        </Command.List>
        <div className="palette-foot">
          <span>{t("command.hint")}</span>
        </div>
      </Command>
    </div>
  );
}
