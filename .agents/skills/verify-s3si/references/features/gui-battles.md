# GUI battle history

Native Go **Battles** tab and Battle detail dialog built from the local file
exporter, not from uploader logs.

## Sub-features

- history-source: reads exported battle JSON under the profile's
  `fileExportPath` (`gui/history.go`), applies limit/grouping and computes
  total/win-rate/K/D summaries.
- overview-recent: Overview shows the latest battles preview card and links into
  the Battles tab; tab badge shows the loaded count.
- battles-tab: header with Refresh and Open profile folder; summary metrics
  (total, win rate, K/D); day-grouped rows with result chip, mode/rule, stage,
  weapon, time and K/D; "showing X of Y" when truncated.
- empty-and-error-states: loading skeleton, load-failure retry state, no file
  exporter -> one-click **Enable local export** (saves only the exporters
  field), no battles -> Upload now, local-export-disabled banner when data
  exists.
- battle-detail: VS scoreboard for both teams (players, weapons, kills/deaths/
  assists/specials, result, duration/knockout) or Salmon Run members/waves
  breakdown; localized names resolved from `gui/game-data.json` with exported
  name fallback.
- localization: stable SplatNet IDs map to zh/en/ja stage, rule, boss and weapon
  names; regenerated with `npm run generate:game-data`.

## How to get to it (user POV)

Pick a profile, upload once (or enable the `file` exporter), then open the
**Battles** tab (or ⌘/Ctrl+2). Click a row to open the detail dialog; close with
Escape/close. If the file exporter is off, the empty state offers **Enable local
export**.

## Driving it with verify-s3si

```bash
cd gui && go test ./...

# targeted history + localization + detail view tests
cd gui && go test -run 'TestLoadHistory|TestResolveExportPath|TestNewProfileEnablesLocalExport|TestNativeHistoryRowsAndDetail|TestI18nDictionaries|TestNativeViewFuzz' ./...

# screenshots / runtime views
deno task verify:runtime --out artifacts/e2e-runtime
```

- Seed a temp profile directory with synthetic file-exporter JSON (follow the
  helpers in `gui/history_test.go`: a `fileExportPath` with batch records and
  multiple kinds) and inspect rows/summary in `ui.Tester`; no network or
  Nintendo account needed.
- For a real-app check, run the CLI `--exporter file` against a copied valid
  profile (see `cli-sync-export`) then open the Battles tab and compare rows
  against files on disk.
- Verify names via `game-data.json` lookups; when a stage/weapon is unknown the
  exported fallback name must stay visible rather than blank.

## Gotchas

- History comes only from file exporter JSON. If the profile has no `file`
  exporter, an empty Battles tab is expected; the enable action fixes only that
  field and does not run an upload.
- Switching profiles triggers async loading; stale results are guarded by a
  generation counter. Tests must let the async load settle (frames/tester steps)
  before asserting.
- A missing export directory is an empty state, not an error (covered by
  `TestLoadHistoryHonorsLimitAndMissingDir`).
- New game data (stage/weapon/boss) may be missing until
  `npm run generate:game-data` refreshes `game-data.json`; local input requests
  network access and is a manual/online maintenance step.
- Detail dialog is rendered by `ui.DialogFor`; in tests open it via signal after
  selecting a row and re-query the dialog, not stale element handles.
