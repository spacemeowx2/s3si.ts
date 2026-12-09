import type { ProfileView } from "../mygo";
import { t } from "../i18n";
import { modLabel } from "../utils/format";
import type { AppCommand } from "../framework/commands";
import { profileStatus, type Tab } from "./model";

/** Callbacks the shell exposes to the command palette. */
export interface CommandActions {
  upload: (profile: ProfileView) => void;
  toggleEnabled: (profile: ProfileView) => void;
  login: (profile: ProfileView) => void;
  openSplatnet: (profile: ProfileView) => void;
  openFolder: (profile: ProfileView) => void;
  openDiagnostics: (profile: ProfileView) => void;
  deleteProfile: (profile: ProfileView) => void;
  selectLive: () => void;
  selectProfile: (id: string) => void;
  selectTab: (tab: Tab) => void;
  newProfile: () => void;
  importProfile: () => void;
  openDataDir: () => void;
  openSettings: () => void;
  openShortcuts: () => void;
}

/**
 * Builds the shell-level command set. Keeping it outside App.tsx keeps the
 * component under the monolith budget and makes the palette vocabulary easy to
 * review in one place.
 */
export function buildAppCommands(
  selected: ProfileView | null,
  profiles: ProfileView[],
  actions: CommandActions,
): AppCommand[] {
  const list: AppCommand[] = [];
  const profileGroup = t("command.groupProfile");
  const goGroup = t("command.groupNavigate");
  const appGroup = t("command.groupApp");

  if (selected) {
    const profile = selected;
    list.push({
      id: "profile.upload",
      label: profile.running ? t("profile.cancelUpload") : t("overview.uploadNow"),
      group: profileGroup,
      icon: profile.running ? "x" : "upload",
      shortcut: modLabel("↵"),
      keywords: ["upload", "run", "now", "cancel"],
      hint: profileStatus(profile).label,
      priority: 5,
      run: () => actions.upload(profile),
    });
    list.push({
      id: "profile.toggle",
      label: profile.enabled ? t("overview.pauseAuto") : t("overview.resumeAuto"),
      group: profileGroup,
      icon: profile.enabled ? "pause" : "play",
      keywords: ["pause", "resume", "auto", "schedule"],
      priority: 5,
      run: () => actions.toggleEnabled(profile),
    });
    list.push({
      id: "profile.login",
      label: profile.hasGToken ? t("profile.relogin") : t("profile.loginNintendo"),
      group: profileGroup,
      icon: "login",
      keywords: ["login", "nintendo", "token"],
      disabled: profile.running,
      priority: 5,
      run: () => actions.login(profile),
    });
    list.push({
      id: "profile.splatnet",
      label: t("profile.splatnet"),
      group: profileGroup,
      icon: "external",
      keywords: ["splatnet", "browser"],
      disabled: !profile.hasGToken,
      priority: 5,
      run: () => actions.openSplatnet(profile),
    });
    list.push({
      id: "profile.folder",
      label: t("command.openFolder"),
      group: profileGroup,
      icon: "folder",
      keywords: ["folder", "files", "path"],
      priority: 5,
      run: () => actions.openFolder(profile),
    });
    list.push({
      id: "profile.diagnostics",
      label: t("diagnostics.open"),
      group: profileGroup,
      icon: "terminal",
      keywords: ["diagnostics", "logs", "troubleshoot", "support"],
      priority: 5,
      run: () => actions.openDiagnostics(profile),
    });
    list.push({
      id: "profile.delete",
      label: t("profile.deleteTitle"),
      group: profileGroup,
      icon: "trash",
      keywords: ["delete", "remove"],
      priority: 5,
      run: () => actions.deleteProfile(profile),
    });
  }

  list.push({
    id: "nav.live",
    label: t("command.goLive"),
    group: goGroup,
    icon: "broadcast",
    shortcut: modLabel("L"),
    keywords: ["live", "obs", "overlay", "stream"],
    run: actions.selectLive,
  });
  for (const profile of profiles) {
    list.push({
      id: `nav.profile.${profile.id}`,
      label: profile.name,
      group: goGroup,
      hint: profileStatus(profile).label,
      keywords: [profile.id, "profile", "account"],
      run: () => actions.selectProfile(profile.id),
    });
  }
  if (selected) {
    list.push({
      id: "nav.overview",
      label: t("command.goOverview"),
      group: goGroup,
      shortcut: modLabel("1"),
      run: () => actions.selectTab("overview"),
    });
    list.push({
      id: "nav.battles",
      label: t("command.goBattles"),
      group: goGroup,
      shortcut: modLabel("2"),
      run: () => actions.selectTab("battles"),
    });
    list.push({
      id: "nav.settings",
      label: t("command.goSettings"),
      group: goGroup,
      shortcut: modLabel("3"),
      run: () => actions.selectTab("settings"),
    });
  }

  list.push({
    id: "app.newProfile",
    label: t("nav.newProfile"),
    group: appGroup,
    icon: "plus",
    shortcut: modLabel("N"),
    keywords: ["new", "create", "profile", "account"],
    run: actions.newProfile,
  });
  list.push({
    id: "app.import",
    label: t("nav.importConfig"),
    group: appGroup,
    icon: "download",
    keywords: ["import", "profile.json"],
    run: actions.importProfile,
  });
  list.push({
    id: "app.dataDir",
    label: t("nav.dataDir"),
    group: appGroup,
    icon: "folder",
    keywords: ["data", "folder"],
    run: actions.openDataDir,
  });
  list.push({
    id: "app.settings",
    label: t("app.settingsTitle"),
    group: appGroup,
    icon: "settings",
    keywords: ["settings", "update", "language", "runtime"],
    run: actions.openSettings,
  });
  list.push({
    id: "app.shortcuts",
    label: t("command.shortcuts"),
    group: appGroup,
    icon: "keyboard",
    shortcut: "?",
    keywords: ["keyboard", "keys", "help"],
    run: actions.openShortcuts,
  });

  return list;
}
