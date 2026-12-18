# GUI profiles workspace

Native Go main window (MyGo) for managing Nintendo profiles, scheduled uploads,
quick setup and per-profile settings.

## Sub-features

- sidebar: brand header with Settings shortcut; **Live Tools** section with Live
  overlay entry and live status subtitle; **Accounts** list with per-profile
  status subtitles, import-config button, **New Profile**; footer with **Send
  logs** and app version.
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
  per run (`--cached-only`), Run All / Pause All toggle with Undo toast,
  close-to-tray (default) or quit action, single-instance lock, tray menu,
  restores last view/tab/profile from `ui-state.json`.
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

# targeted view / upload progress / quick setup tests
cd gui && go test -run 'TestNativeProfilesViewRenders|TestNativeTabsAndDialogs|TestNativeQuickSetupDismissPersists|TestNativeUploadProgressShowsPhaseAndCount|TestNativeViewFuzz|TestNativeShortcutsWithoutPalette|TestNativeSettingsRowsStackAtStandardWindowSizes' ./...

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
- Tests isolate `resourcesDir`; local `gui/resources/bundle` or `live` build
  outputs must not change test results.
- New profiles default to `stat.ink` + `file`; older profiles with empty
  exporters normalize to `stat.ink` on load. Setup errors block Upload now.
- Saving profile settings during an active run intentionally queues a patch;
  `profile.json` may not show the edit until the run ends.
- Splashcat forces and repairs `userLang: en-US` when reading profiles; a
  `zh-CN` profile with Splashcat is not expected to persist.
- `ui.Tester` elements expire every frame; tests must re-query views rather than
  capturing elements across frames (see `gui/.agents/skills/mygo-maintenance`).
- Go tests should use `go test ./...` (and `-count=1` when avoiding cache for
  proof); CI uses `-race` in `verify:static`.
