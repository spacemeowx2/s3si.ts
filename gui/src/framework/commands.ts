import { useEffect, useSyncExternalStore } from "react";
import type { IconName } from "../components/icons";
import { rememberCommand } from "../utils/store";

/**
 * A single executable intent shown in the command palette. Workspaces register
 * their own commands while mounted, so the palette always reflects what the
 * user can actually do right now (context awareness) instead of a fixed menu.
 */
export interface AppCommand {
  id: string;
  label: string;
  group: string;
  keywords?: string[];
  hint?: string;
  shortcut?: string;
  icon?: IconName;
  /** Higher-priority groups surface first in the palette (context awareness). */
  priority?: number;
  disabled?: boolean;
  run: () => void;
}

const registry = new Map<string, AppCommand>();
const listeners = new Set<() => void>();
let snapshot: AppCommand[] = [];

function publish(): void {
  snapshot = Array.from(registry.values());
  for (const listener of listeners) listener();
}

/** Registers `commands` for as long as the calling surface stays mounted. */
export function useCommands(commands: AppCommand[]): void {
  useEffect(() => {
    for (const command of commands) registry.set(command.id, command);
    publish();
    return () => {
      for (const command of commands) {
        if (registry.get(command.id) === command) registry.delete(command.id);
      }
      publish();
    };
  }, [commands]);
}

/** Live, ordered view of every command registered by mounted surfaces. */
export function useCommandList(): AppCommand[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => snapshot,
    () => snapshot,
  );
}

/** Runs a command and records it for the "recent" section of the palette. */
export function runCommand(command: AppCommand): void {
  if (command.disabled) return;
  rememberCommand(command.id);
  command.run();
}
