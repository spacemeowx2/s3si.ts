# CLI sync and export

The uploader run loop: fetching SplatNet battles, filtering already-exported
records, and sending them to stat.ink, Splashcat and/or the local file exporter.

## Sub-features

- exporters: `--exporter` accepts a comma-separated list of `stat.ink`,
  `splashcat`, `file`; `--with-summary` exports the SplatNet summary when the
  exporter supports it (`stat.ink`).
- list-methods: `--list-method latest` (latest 50), `all` (all modes, max 250),
  `auto` (default: latest 50, falls back to all-mode list when 50 are still
  unexported).
- mode-skip: `--skip-mode vs,coop,sideorder` skips VS, Salmon Run (`coop`) or
  Side Order export stages.
- monitor: `--monitor` / `-m` loops with `monitorInterval` seconds between runs;
  `--nxapi-presence <url>` only exports while Splatoon 3 is active (or
  transitions) according to nxapi presence.
- rank-tracking: `initRank.ts` initializes `rankState` from the user's current
  rank; `GameFetcher.updateRank` reports rank changes to stat.ink and only
  commits the new state when all VS exporters succeed.
- local-cache: `cacheDir` + `FileCache` reuse fetched details; `profile.json`
  state writes preserve tokens; progress lines (`Local export progress`,
  `Stat.ink upload progress`) feed the GUI phase/progress bar.
- file-export: `--exporter file --no-progress` writes one JSON record per battle
  into `fileExportPath` (default `./export`), skipping existing files.
- parity-tools: `scripts/verify-statink-parity.ts` compares SplatNet fields to
  the stat.ink payload without uploading; `scripts/export-file-to-stat-ink.ts`
  uploads previously file-exported battles.

## How to get to it (user POV)

Run `deno run -A s3si.ts --exporter file --no-progress` (requires valid SplatNet
login) and inspect `./export/*.json`. With `--exporter stat.ink` the CLI prompts
for a missing stat.ink API key and prints upload URLs/progress. Monitor mode
keeps running until interrupted. The GUI executes the same logic through the
bundled `s3si.js` with `--no-progress` and parses its progress lines.

## Driving it with verify-s3si

```bash
# core uploader tests and typecheck
deno task check
deno test src/

# real file-export path with a temp profile/output (needs valid login)
deno run -A s3si.ts -p /tmp/s3si-export/profile.json \
  --exporter file --no-progress
ls /tmp/s3si-export/export

# read-only field parity against a copied profile (hits public stat.ink data)
S3SI_PROFILE=/tmp/s3si-parity/profile.json \
  deno run -A scripts/verify-statink-parity.ts
```

- Deterministic proof for mapping changes lives in
  `src/exporters/stat.ink.test.ts` using committed fixtures under
  `src/exporters/fixtures/`; run it directly and quote test counts.
- `deno task verify:runtime` includes native GUI upload-progress views for the
  GUI-facing progress parser; `cd gui && go test ./...` covers
  `gui/progress_test.go` and `gui/history_test.go`.
- Never point a test at the user's real `stat.ink` or Splashcat credentials or a
  real upload unless the task explicitly asks for a live upload; state the
  live-service path as unreachable/not run and cover the file exporter or
  fixtures instead.

## Gotchas

- `--exporter file` still authenticates to SplatNet/nxapi; it is not an offline
  mode. Offline proof uses exporter unit tests/fixtures.
- `--list-method auto` only fetches all modes when the latest list still has 50
  unexported entries; do not assume all modes are always queried.
- Splashcat only accepts `userLang: en-US`; the GUI repairs old profiles on
  read, the CLI relies on the profile setting.
- Monitor mode is an infinite loop; stop it and leave no child process behind.
- Progress log lines are parsed by `gui/progress.go`; changing their wording is
  a GUI contract change and must update/verify `gui/progress_test.go`.
- Rank state is only saved when every VS exporter succeeded; a partial failure
  intentionally retains the old rank state.
