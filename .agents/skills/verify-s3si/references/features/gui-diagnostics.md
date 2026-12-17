# GUI diagnostics and logs

Per-profile **Diagnostics & logs** dialog and the Live **Live log** dialog for
the analyzer process.

## Sub-features

- diagnostics-dialog: profile meta (account, state, last success, last issue),
  log list with severity coloring (error/warn/info keywords), empty state, hint,
  all/issues-only filter chips with counts.
- copy-diagnostics: copies app/shell/Deno/platform/profile/state header plus the
  latest 120 log lines to the clipboard; failure shows an error toast.
- open-log-file: opens the profile's `run.log` in the OS file handler.
- clear-logs: hides logs immediately; commits deletion after a 6-second toast
  window; Undo restores the snapshot and cancels deletion (profile logs use same
  deferred pattern in `gui/ui_diagnostics.go`).
- live-logs-dialog: opened from the Live page overflow menu; shows live server
  logs (filtering `[models] progress` lines), pause/resume auto-scroll, open log
  file, send logs, clear with deferred commit + Undo; tracks the latest line.
- log-store: `gui/logs.go` stores bounded per-profile and live logs; backend
  messages are translated through `ui_i18n.go`.

## How to get to it (user POV)

Profile header overflow menu (**…**) -> **Diagnostics & logs** opens the profile
dialog. On the Live page, **…** (More) -> **Live log** opens the live dialog. In
both, use the filter chips, copy/open/clear/send controls; close with the X or
Escape.

## Driving it with verify-s3si

```bash
cd gui && go test ./...

# targeted diagnostics / logging / translation tests
cd gui && go test -run 'TestNativeTabsAndDialogs|TestNativeLiveConsoleUsesCleanLabels|TestNativeViewFuzz|TestBackendTranslationMatchesChineseTemplates|TestI18nDictionaries' ./...

# native runtime screenshots (dialog coverage via ui.Tester)
deno task verify:runtime --out artifacts/e2e-runtime
```

- Drive via `ui.Tester`: open the dialog through the same menu handler, inject
  log entries through the test seams/Core, switch filters, assert row
  text/color/empty state, trigger copy (assert Clipboard service receives the
  report text), open/clear and advance the deferred timer window to confirm
  commit vs Undo.
- For live logs, verify the `[models] progress` filter and pause/resume scroll
  by appending entries while paused and ensuring the view stays at the old
  position.

## Gotchas

- Log clearing is deliberately deferred for 6 seconds; an immediate file check
  after clicking Clear still sees the old log. Tests must exercise both the Undo
  branch and the committed branch.
- Log severity is keyword-based (`失败`, `错误`, `denied`, `timeout`, `429`,
  `503`, ...). Adding localized error wording without keywords can make real
  errors render as `info`; update `logSeverity` tests when adding translations.
- `Diagnostics` metadata comes from live profile views; a closed/deleted profile
  dialog closes with a no-op render, not an error.
- Copy/open-folder depend on OS clipboard/file-opener services; in headless
  `ui.Tester` tests use the service seam rather than asserting a real clipboard.
- Live log lines are capped in the UI (600) and log store; do not assume the
  full log file is in memory.
