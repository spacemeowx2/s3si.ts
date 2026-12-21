# GUI profiles workspace

Native Go main window (MyGo) for managing Nintendo profiles, scheduled uploads,
quick setup and per-profile settings.

## Sub-features

- sidebar: brand header with Settings shortcut; **Live Tools** section with Live
  overlay entry and live status subtitle; **Accounts** list with per-profile
  status subtitles, import-config button, **New Profile**; footer with **Send
  logs** and app version.
- empty-state: on a fresh launch with no profiles, the illustration, heading,
  hint and action group stay centered in the main pane to the right of the
  sidebar, even at the minimum window size.
- profile-header: avatar, name, summary (`every N minutes · exporters`), **Sign
  in to Nintendo / Sign in again**, **Upload now / Cancel upload**, overflow
  menu (**Diagnostics & logs**, **SplatNet 3**, **Open profile folder**,
  **Delete profile**).
- tabs: Overview, Battles, Settings (⌘/Ctrl+1/2/3; ⌘/Ctrl+Enter uploads or
  cancels the selected profile; ↑/↓ switch profiles; `?` opens shortcuts
  dialog).
- status-console: plain-language state/status, primary upload action, progress
  card with parsed phase/target/count, error card with last failure, recent
  battles preview, info cards (last success, next run, account/exporters).
- quick-setup: 3-step card (Nintendo login, API key when the selected exporters
  need one, Upload now), file-only profiles do not claim a key; dismissal
  persists per profile in `ui-state.json`.
- profile-settings: name, interval minutes, enabled toggle, SplatNet data
  language (`zh-CN`, `zh-TW`, `ja-JP`, `en-US`, `ko-KR`), exporters `stat.ink` /
  `splashcat` / `file`, API keys, `tokenFile`, `fileExportPath`, `cacheDir`,
  `nxapiClientId`; editable while a run is active (saved patch flushes/flushes
  at run end); progressive disclosure for advanced fields.
- scheduler-tray: per-profile interval scheduler, one Deno process per profile
  per run (`--cached-only`), upload all configured accounts, pause automatic
  uploads and resume the schedules paused through the tray. A manual pause
  survives tray actions and restarts. If the tray is unavailable, closing
  minimizes the window unless the user chose Quit.
- language: app-wide interface language `system` / `简体中文` / `日本語` /
  `English` from Settings; separate from profile data language.

## How to get to it (user POV)

Launch the GUI (`npm run dev` in `gui`, or a built app). A fresh data directory
shows the empty-state **New Profile** / **Import configuration** actions. Create
a profile to land on its Settings tab, fill the API key or pick `file` export,
use **Upload now** / **Sign in to Nintendo** in the header, and switch to
Overview/Battles with the tab row or shortcuts. Settings (gear, top right) opens
app-wide preferences.

## Driving it with verify-s3si

```bash
# build bundles the manual app runs (no window needed for tests)
cd gui && npm ci && npm run bundle:s3si && npm run bundle:live

# headless native view + behaviour tests (ui.Tester, fuzz, dialogs)
cd gui && go test ./...

# first launch at minimum, default and wide sizes, including New Profile
cd gui && go test -run '^TestNativeEmptyStateCentersInMainPane$' ./...

# targeted view / upload progress / quick setup tests
cd gui && go test -run 'TestNativeProfilesViewRenders|TestNativeTabsAndDialogs|TestNativeQuickSetupDismissPersists|TestNativeUploadProgressShowsPhaseAndCount|TestNativeViewFuzz|TestNativeShortcutsWithoutPalette|TestNativeSettingsRowsStackAtStandardWindowSizes' ./...

# Account and schedule safety with disposable profiles and no account login
cd gui && go test -race -run 'TestProfileUploadEligibility|TestNativeFileOnlyUploadButtons|TestProfileLoadDoesNotRequireWriting|TestTrayResume|TestDeleteProfileOnlyUsesTrash' ./...

# repository runtime gate writes native PNG screenshots
deno task verify:runtime --out artifacts/e2e-runtime
```

- `ui.Tester` tests render real views without a window and cover profile
  create/import/save, status updates, progress phases, quick setup, shortcuts,
  settings while running and fuzzing. `TestNativeRenderScreenshot` /
  `S3SI_NATIVE_SHOT` write PNGs for evidence; `verify:ui` compares them with the
  baseline scenario list.
- Manual launch (`cd gui && npm run dev`) needs Node, Go (go.mod pins 1.27.3)
  and `npm ci` (mygo-cli); use a disposable data directory/profile when possible
  and never leave a running upload against a real account. Browser login itself
  is a manual external-account path (see `cli-auth`).
- For the actual upload path, `verify:runtime`/`ui.Tester` cover progress phases
  and state, while `cli-sync-export` covers destination logic.

## Gotchas

- The main window has no DOM/CDP: do not automate it with Chromium/WebView
  tools. Only the layout preview and replay player embed a `ui.WebView`.
- Both the sidebar and the empty main pane contain **New Profile**. Check the
  button inside the main pane and measure it together with **Import
  configuration**. The three `gui.first-launch` screenshots use no profiles.
- Tests isolate `resourcesDir`; local `gui/resources/bundle` or `live` build
  outputs must not change test results.
- New profiles default to `stat.ink` + `file`; older profiles with empty
  exporters normalize to `stat.ink` on load. File-only export needs no API key.
  The header, quick setup and unattended uploads require credentials. A token
  file or a complete SplatNet token pair can be used directly. Refreshing a
  session token requires prior nxapi consent. The file is validated by the
  uploader when it runs.
- Account listing must work in a read-only directory. User edits that fail to
  persist leave the previous schedule in effect and surface the write error. An
  active account cannot be deleted. A failed move to the trash preserves both
  the folder and the account entry.
- Saving profile settings during an active run intentionally queues a patch;
  `profile.json` may not show the edit until the run ends.
- Splashcat forces and repairs `userLang: en-US` when reading profiles; a
  `zh-CN` profile with Splashcat is not expected to persist.
- `ui.Tester` elements expire every frame; tests must re-query views rather than
  capturing elements across frames (see `gui/.agents/skills/mygo-maintenance`).
- Go tests should use `go test ./...` (and `-count=1` when avoiding cache for
  proof); CI uses `-race` in `verify:static`.
