// Small, failure-tolerant persistence helpers for renderer preferences.
// Restricted WebViews can throw on localStorage access, so every helper here
// degrades to an in-memory default instead of breaking the UI.

export type AppView = "profiles" | "live";
export type NavTab = "overview" | "battles" | "settings";

export interface NavMemory {
  view: AppView;
  tab: NavTab;
  profileId: string | null;
}

const NAV_KEY = "s3si.nav.v1";
const RECENT_COMMANDS_KEY = "s3si.commands.recent.v1";
const RECENT_COMMANDS_LIMIT = 20;

function readJSON<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJSON(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode or a locked-down WebView: preferences are best effort.
  }
}

/** Restores the workspace, tab and profile the user last looked at. */
export function readNav(): NavMemory {
  const raw = readJSON<Partial<NavMemory>>(NAV_KEY);
  return {
    view: raw?.view === "live" ? "live" : "profiles",
    tab: raw?.tab === "settings" || raw?.tab === "battles" ? raw.tab : "overview",
    profileId: typeof raw?.profileId === "string" && raw.profileId ? raw.profileId : null,
  };
}

export function writeNav(nav: NavMemory): void {
  writeJSON(NAV_KEY, nav);
}

/** Most recently run command ids, newest first. */
export function readRecentCommands(limit = 5): string[] {
  const raw = readJSON<string[]>(RECENT_COMMANDS_KEY);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === "string" && item.length > 0)
    .slice(0, limit);
}

export function rememberCommand(id: string): void {
  const next = [id, ...readRecentCommands(RECENT_COMMANDS_LIMIT).filter((item) => item !== id)]
    .slice(0, RECENT_COMMANDS_LIMIT);
  writeJSON(RECENT_COMMANDS_KEY, next);
}
