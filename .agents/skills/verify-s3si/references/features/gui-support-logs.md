# GUI support logs

One-click **Send logs** support bundle dialog: redacts credentials/home path,
caps size, uploads to the share receiver `/v1/logs`, and shows the report id.

## Sub-features

- entry-points: sidebar footer **Send logs** (live + profile logs? profile id
  empty), Diagnostics dialog **Send logs** (includes that profile's log), Live
  log dialog **Send logs**, and Live/Replay error cards that offer support.
- dialog: privacy note, optional note field, Send / Cancel; success state shows
  report id with Copy button, log line count, and a close action; errors surface
  as error toast/report.
- payload-builder: `gui/support.go` collects app/shell/Deno/ffmpeg/OS/arch, live
  capture settings (source kind/source, fps, port, toggles, offsets,
  models_ready), and log tails; redacts iksm/session/gtoken/bullet/access/
  refresh/authorization tokens, bearer tokens, LAN `?t=` tokens; replaces the
  home directory with `~`; truncates long lines; caps body at 900 KB by dropping
  oldest lines.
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
cd gui && go test ./...

# targeted redaction / payload cap / report id / dialog tests
cd gui && go test -run 'TestRedactSupportText|TestEncodeSupportPayloadStaysUnderLimit|TestSupportReportIDIsStableShape|TestNativeSidebarFooterSupportOpensDialog|TestNativeTabsAndDialogs' ./...

# worker accepts / rejects the logs payload (in-memory R2 fake)
deno task worker:test
```

- For proving upload end-to-end without touching production R2, start a local
  Worker or HTTP echo endpoint, point the GUI at it with
  `S3SI_SHARE_ENDPOINT=http://127.0.0.1:<port>` (and optional
  `S3SI_SHARE_TOKEN`), click Send logs, and inspect the received JSON, redacted
  values, size and the stored `logs/.../<report_id>.json` key. Keep the stub
  process cleaned up afterwards.
- Unit tests must cover: secrets/home path redacted, body under 900 KB after
  dropping older lines, report id shape, and nothing sent before submit.
- Never capture a real user's log containing live credentials in screenshots or
  committed artifacts; use synthetic log lines.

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
