# GUI settings, updates, login and repair

App-wide **Settings & updates / 设置与更新** dialog and its dialogs: profile
creation/deletion, Nintendo login, consent, language, login mode, close action,
update check, runtime/data-dir repair.

## Sub-features

- general-preferences: interface language (`system`, `简体中文`, `日本語`,
  `English`), close action (tray vs quit), recording folder picker (match-data
  pairing); changes persist to `settings.json` / `live.json`.
- match-data-section: experience-program telemetry toggle with auto-save and
  privacy text (see `gui-match-feedback`).
- about-updates: GUI version, **Check for updates** (MyGo signed updater), open
  data dir, repair data directory (elevated helper on Windows, clears stale temp
  files, validates path not root/home), runtime details tucked under
  advanced/disclosure (shell/deno/platform/data dir).
- nintendo-login-mode: default external browser on macOS, embedded WebView on
  Windows/Linux; app-wide preference; login dialog supports pasted
  `npf71...://auth` callback (external) or embedded callback interception;
  requires nxapi consent first; reuses bundled `login-daemon.js` JSON-RPC.
- profile-dialogs: create profile (name, submit/focus, default name), import
  config (file picker -> profile), delete profile with confirmation and busy
  state, consent dialog with nxapi disclosure link and Agree/Cancel.
- shortcuts-dialog: lists ⌘/Ctrl+N new profile, ⌘/Ctrl+L live, ⌘/Ctrl+1/2/3
  tabs, ⌘/Ctrl+Enter upload, ↑/↓ profile list, `?` help, Esc close; active
  shortcuts honor modal/focus guards.
- updates: MyGo checks signed shell releases (`shell-v*`). On startup the
  runtime also checks whether the bundled uploader needs refreshing. Update
  dialog tests cover controls and no-reprompt behavior.
- i18n: `zh-CN`, `ja`, `en` dictionaries complete with matching placeholders;
  backend messages translated with parameterized templates.

## How to get to it (user POV)

Click the gear in the sidebar header (or **Settings and updates** item) to open
the app-wide dialog; scroll sections for language, close action, recording
folder, match-data telemetry, updates and repair. Dialog buttons in the
sidebar/profile header open Create, Import, Delete, Consent and Login dialogs.
Press `?` (Shift+/) outside text inputs for shortcuts.

## Driving it with verify-s3si

```bash
cd gui && go test ./...

cd gui && go test -run 'TestNativeUpdateDialog|TestNativeUpdateDialogControlsAndNoReprompt|TestNativeRepairDataDirButton|TestNativeSettingsCloseActionSelector|TestNativeTabsAndDialogs|TestCloseAction|TestCoreRepairDataDir|TestValidateRepairDataDir|TestCleanStaleTempFiles|TestNativeShortcutsWithoutPalette|TestI18nDictionaries|TestNativeUIKeysExist|TestBackendTranslationMatchesChineseTemplates' ./...

cd gui && go test -race -run 'TestSettingsWriteFailure|TestCloseWithoutTray|TestDeleteProfileOnlyUsesTrash|TestLoginSuccessWaitsForSplatnetValidation' ./...

# i18n / changelog / native guardrails
deno task verify:static

# visual scenarios for settings & consent
deno task verify:ui
```

- Use `ui.Tester` event helpers to open the update dialog, change selects,
  toggle telemetry, click repair, and assert persisted `settings.json` /
  `RuntimeView` values. `TestNativeVisualGate` renders settings/consent
  scenarios (`gui.settings-match-data`, `gui.experience-consent`).
- Repair CLI can be tested headlessly with `go test -run TestRepair...` and
  `before mygo` seam; elevated Windows UAC path is OS-manual/unreachable on
  other platforms — cover validation/temp cleanup and state the gap.
- Update checks hit GitHub releases; offline/unavailable network is an
  unreachable path. Cover dialog state/controls and updater config tests; do not
  fake a completed download.

## Gotchas

- macOS defaults to external browser login; Windows/Linux embedded. Changing
  login mode affects next login, not a running attempt.
- Login cannot start before nxapi consent; the error is user-visible and
  expected when consent is unset. After receiving the callback, keep the dialog
  in verification until SplatNet validates the token. Only the final
  verification can show login success.
- Failed preference writes preserve the previous language, login mode and close
  action. With no tray, the window must stay recoverable. Profile deletion uses
  the system trash and surfaces failures without a permanent deletion fallback.
- `i18n` dictionaries must have identical keys/placeholders across zh-CN/en/ja;
  `verify:static` (`I18N-PARITY`, `I18N-BACKEND-COVERAGE`) and Go tests enforce
  this. New labels need all three languages.
- Settings dialog scroll area height is dynamic; tests assert rows stack at
  standard window sizes (`TestNativeSettingsRowsStackAtStandardWindowSizes`).
- Elevated data-dir repair is Windows-heavy (UAC helper, command-line quoting,
  permission hints); Linux/macOS exercise the shared validator/cleanup and can
  leave the elevated path to platform testing with an explicit reason.
- Write these files atomically via the shared helper; `GUI-ATOMIC-DATA-WRITE`
  guardrail forbids direct `os.WriteFile` in production GUI data paths.
