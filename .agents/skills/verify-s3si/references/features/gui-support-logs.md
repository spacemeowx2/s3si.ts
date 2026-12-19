# GUI support logs

One-click **Send logs** support bundle dialog: redacts credentials/home path,
caps size, uploads to the share receiver `/v1/logs`, and shows the report id.

## Sub-features

- entry-points: sidebar footer **Send logs**, Diagnostics dialog **Send logs**,
  Live log dialog **Send logs**, and Live/Replay error cards. Both analyzers
  contribute their recent logs. A selected profile adds its uploader log.
- dialog: privacy note, optional note field, Send / Cancel; success state shows
  report id with Copy button, log line count, and a close action; errors surface
  as error toast/report.
- payload-builder: `gui/support.go` merges `[live]`, `[file]` and optional
  `[profile]` lines by timestamp before trimming. The last three lines describe
  the two sessions and the number of visible modules in the saved live layout.
  Each running session reports its own port, total clients, OBS connections,
  match entry, timer validity and translation status. A stopped session has
  `mode=none`. Missing or stale health is never used as proof of recognition.
- settings: the existing Worker object describes the live session if present,
  otherwise the running replay. The final line uses `settings=saved` when
  neither is active. The live source is reduced to a category. A file source has
  no device name or recording path. The replay uses its own layout, so
  `saved_live_visible_modules=0/5` only diagnoses the saved OBS layout.
- privacy: redact credentials, home paths, media and screenshot references,
  source/remux messages and legacy OCR/name traces. The report omits raw health
  errors, gateway details and profile IDs. Each line is capped at 1,800 UTF-16
  units including the prefix. Keep at most 2,000 lines and 900 KiB by dropping
  the oldest first.
- transport: POSTs JSON to the built-in share endpoint or `S3SI_SHARE_ENDPOINT`,
  with optional `S3SI_SHARE_TOKEN` header; generates a 16-hex `report_id`;
  `kind: "logs"`; receiver stores it at `logs/YYYY-MM-DD/<report_id>.json` (see
  `worker-r2-receiver`).
- copy-report-id: copies the shown report id to the clipboard and toasts.

## How to get to it (user POV)

Click **Send logs** in the sidebar footer, the Diagnostics dialog, the Live log
dialog, or a Live/Replay error card. Optionally type a note, click the send
button; after success the dialog shows the report id with a Copy button. Users
can quote that id in an issue/comment. Nothing uploads until the user clicks.

## Driving it with verify-s3si

```bash
(cd gui && go test ./...)

# targeted redaction / payload cap / report id / dialog tests
(cd gui && go test -race -run 'TestRedactSupportText|TestEncodeSupportPayload|TestSupport|TestNativeSidebarFooterSupportOpensDialog|TestNativeTabsAndDialogs' ./...)

# worker accepts / rejects the logs payload (in-memory R2 fake)
deno task worker:test
```

- For proving upload end-to-end without touching production R2, start a local
  Worker or HTTP echo endpoint, point the GUI at it with
  `S3SI_SHARE_ENDPOINT=http://127.0.0.1:<port>` (and optional
  `S3SI_SHARE_TOKEN`), click Send logs, and inspect the received JSON, redacted
  values, size and the stored `logs/.../<report_id>.json` key. Keep the stub
  process cleaned up afterwards.
- Unit tests cover parallel, replay-only, stopped and absent managers, actual
  ports, hidden layouts, redaction, timestamp ordering, line and byte caps,
  report ID shape and an explicit submit to a loopback HTTP fake.
- Never capture a real user's log containing live credentials in screenshots or
  committed artifacts; use synthetic log lines.
- Run `deno task verify:support` after reviewing the public conversation and
  private reports. Record only anonymous case state in
  `verify/support-cases.json`. The acceptance report displays outstanding cases
  even when the register is valid. Follow the six installer checks in
  `multi-surface-journeys.md` and record a player's confirmation separately.

## Gotchas

- Upload is explicit only; there is no background retry/auto-send for logs.
  Telemetry auto-upload is a separate consent-gated feature
  (`gui-match-feedback`).
- Client cap is 900 KB and the Worker rejects bodies over 1 MB; changing one
  side needs the other side updated too.
- Redaction is regex-based; new credential keys or URL token shapes require new
  redaction rules and tests. Do not paste raw logs with tokens into reports.
- The dialog's Send button is disabled while busy; duplicate clicks must not
  double-post.
- Environment overrides (`S3SI_SHARE_ENDPOINT`, `S3SI_SHARE_TOKEN`) are for
  local development; the production GUI does not show the URL/token.
- Clipboard copy uses the app clipboard service; headless tests verify through
  the seam, not the host clipboard.
