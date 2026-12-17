# VOD replay queue and ground-truth helpers

Offline feedback triage: pull feedback JSON from a local export or R2, validate
VOD links/timestamps, build a replay manifest and download VOD sections with
`yt-dlp`; shared alignment/diff/VOD helpers live in `src/ground_truth/`.

## Sub-features

- ground-truth-helpers: `src/ground_truth/types.ts` normalized
  `TruthBattle`/`LocalObservation` (missing stays `null`, never silent zero);
  `align.ts` scores local observation vs SplatNet/stat.ink records by start time
  with rule/stage/weapon evidence, reports ambiguous/unsupported instead of
  forcing; `diff.ts` field diffs + one-to-one event matching with
  `local_missing`/`truth_missing` distinct from `mismatch`; `vod.ts` parses
  `12:34` / `1:23:45`, validates Bilibili/YouTube/Twitch links, builds repro
  manifest and `yt-dlp --download-sections` args.
- pull-feedback: `scripts/pull_feedback_vods.ts` reads `--dir <folder>` of
  exported feedback JSON or `--r2-bucket <bucket> --keys <file>` (calls
  `npx wrangler r2 object get`), `--limit`, `--out` (default
  `./feedback-repro`); writes `repro-manifest.json` and a Markdown `README.md`
  queue; skips unreadable objects; `--download` runs `yt-dlp` for reports with
  VOD links (fails logged, exit stays summary); `--whole` ignores section,
  `--format` passes format selector.
- r2-export-workflow: docs show exporting keys with
  `npx wrangler r2 object list s3si-share --prefix feedback-vod/ > keys.json`
  and feeding keys file to the script; script never uploads anything.
- match-bundles: GUI recording pairing writes
  `<data dir>/match-bundles/<sample_id>.json` with recording offsets and live
  event stream (see `gui-match-feedback`); feedback payload carries the VOD/time
  link used by this queue.
- tests: `src/ground_truth/*.test.ts` cover alignment, diff, VOD parsing/host
  validation and args.

## How to get to it (user POV)

Maintainers export feedback objects from R2 (or a local folder), run
`deno run -A scripts/pull_feedback_vods.ts --dir ./feedback-export` to get a
README queue + `repro-manifest.json`, then optionally rerun with `--download` to
fetch match sections with `yt-dlp` and feed them to the analyzer/run_file for
replay. End users never run this; they submit feedback/VOD links in the GUI.

## Driving it with verify-s3si

```bash
# helpers unit tests
deno test src/ground_truth/

# local replay-queue drive using a temp fixture folder
mkdir -p /tmp/s3si-feedback/fb
cat > /tmp/s3si-feedback/fb/sample.json <<'JSON'
{"sample_id":"m_test_1","kind":"feedback","created_at":"2026-12-10T12:34:56Z",
 "vod_url":"https://www.bilibili.com/video/BV1xx411c7mD","vod_timestamp":"12:34",
 "reasons":["missed_kill"]}
JSON
deno run -A scripts/pull_feedback_vods.ts --dir /tmp/s3si-feedback/fb \
  --out /tmp/s3si-feedback/out
cat /tmp/s3si-feedback/out/repro-manifest.json
```

- Verify manifest fields (VOD section start/end, errors/reasons) and Markdown
  index; add a malformed JSON and a non-allowlisted VOD host to confirm skips or
  validation errors.
- `--download` needs `yt-dlp` and network access to the VOD host (Bilibili may
  need cookies/region). That external path is often unreachable in automation:
  state the blocker, verify `buildYtDlpArgs` via unit tests and cover local
  manifest generation without `--download`.
- `--r2-bucket` needs `wrangler login`/Cloudflare access; without credentials
  use `--dir` and state the R2 path as unreachable. Never commit real feedback
  JSON or VOD downloads to the repo.

## Gotchas

- VOD host allow-list is strict (Bilibili/YouTube/Twitch); timestamps require a
  VOD URL and match `12:34` / `1:23:45` shapes. Invalid reports are rejected at
  feedback submit and in the helper tests.
- The script never uploads; do not add write/delete R2 operations to it.
- `--r2-bucket` requires `--keys` file with one object key per line; JSON keys
  only are kept. Wrangler output parsing/skip warnings are expected for bad
  keys.
- `--download` failures leave exit code 0 with a summary; check the printed
  downloaded count and files, not just exit code.
- Ground-truth alignment keys on start time with supporting evidence; do not
  force ambiguous matches. Missing truth values remain null, not zero.
- Fixtures with real player names/URLs from users must not be committed;
  sanitize or generate synthetic fixtures.
