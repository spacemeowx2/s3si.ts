# Share receiver Worker and R2 storage

`share-receiver-worker/` — Cloudflare Worker writing anonymous telemetry,
explicit feedback and support log bundles to a private R2 bucket.

## Sub-features

- routes: `GET /healthz`; `POST /v1/telemetry`, `POST /v1/feedback`,
  `POST /v1/logs`; CORS/OPTIONS; unknown routes 404; wrong methods 405.
- validation: strict field allow-list (rejects unknown/nested forbidden fields,
  names/account/credentials/images/contact fields with 400), JSON content-type
  required (`415`), declared and actual body over 1 MB rejected (`413`), JSON
  parse errors `400`, missing R2 binding `503`, optional `X-Share-Token`
  (`SHARE_TOKEN` secret) checked constant-time (`401`).
- storage: private R2 keys `telemetry/YYYY-MM-DD/<sample_id>.json`,
  `feedback/YYYY-MM-DD/<sample_id>.json`,
  `feedback-vod/YYYY-MM-DD/<sample_id>.json`,
  `logs/YYYY-MM-DD/<report_id>.json`; idempotent by `sample_id`/`report_id`
  returning `{status:"duplicate"}`.
- feedback-upgrade: a report without VOD stored in `feedback/` can later be
  upgraded for the same `sample_id` to `feedback-vod/` when a VOD is added;
  retrying without VOD afterward stays duplicate and never overwrites the richer
  copy.
- payloads: telemetry accuracy sample (`kind: "accuracy"`, app/match
  recognized/truth/diff/events/settings), feedback adds reasons subset
  (`missed_kill`, `extra_kill`, `assist_wrong`, `death_wrong`,
  `map_context_wrong`, `other`), note, `vod_url` (Bilibili/YouTube/Twitch) and
  optional `vod_timestamp`; logs bundle has report_id, app/runtime/settings,
  note and capped log lines.
- ops: `wrangler.toml` binds private bucket `s3si-share` (`workers_dev = true`
  exposes only Worker), deploy instructions and optional secret in README, R2
  retention guidance (90–180 days), no public read route.
- local-dev: Worker tests use in-memory R2 fake without Cloudflare account;
  `npx wrangler dev` runs with emulated R2.

## How to get to it (user POV)

End users do not browse the Worker; the GUI posts telemetry/feedback/support
bundles to the shared endpoint. Maintainers inspect R2 object keys via
`wrangler r2 object get` or `scripts/pull_feedback_vods.ts` and deploy with
`cd share-receiver-worker && npm install && npx wrangler deploy`.

## Driving it with verify-s3si

```bash
# offline Worker unit tests (router, allow-list, limits, token, idempotency)
deno task worker:test
deno test share-receiver-worker/src/

# optional local HTTP drive with emulated R2
cd share-receiver-worker && npx wrangler dev
curl -s http://127.0.0.1:8787/healthz
curl -s -X POST http://127.0.0.1:8787/v1/telemetry \
  -H 'content-type: application/json' -d @/tmp/sample-telemetry.json
```

- Deterministic proof lives in `share-receiver-worker/src/worker.test.ts`
  (`handleRequest` + in-memory bucket): test new rules there with valid/invalid
  payloads and duplicate/upgrade cases. Real deploy/R2 checks need Cloudflare
  credentials; state as unreachable if absent and cover with tests.
- When changing the client payload in `gui/live_feedback.go` or
  `gui/support.go`, also run the corresponding Go tests and ideally post a
  fixture to a local `wrangler dev` Worker; keep the TS allow-list and Go
  payload in lockstep.

## Gotchas

- The Worker never accepts extra fields; adding a client field without updating
  `validate.ts` produces 400s. The allow-list is a privacy contract, not just
  validation.
- Logs body cap is 1 MB at Worker; client caps are smaller (feedback/telemetry
  256 KB, support logs 900 KB). Don't raise one side alone.
- No public read route exists by design; never add a GET list endpoint or make
  the bucket public to "make debugging easier".
- Duplicate handling is idempotent and must not overwrite richer objects;
  feedback upgrade keeps the old `feedback/` object.
- Optional `SHARE_TOKEN` changes client header requirement; tests cover
  configured token enforcement. Keep constant-time comparison.
- R2 keys are day-partitioned using the payload `created_at`; invalid/foreign
  ids are rejected (logs test covers). Deploy step is manual/CI-governed; if
  `share-receiver-worker/` changes, follow release policy and deploy before
  tagging a GUI release (`AGENTS.md`).
