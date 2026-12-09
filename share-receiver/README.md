# s3si share receiver

A tiny, runnable receiver for the GUI's opt-in anonymized samples. It is the
matching server for the client in `gui/share.go`; nothing in the GUI requires
it, but without one `AutoSend` and the send button have nowhere to post.

```bash
# local, writable directory, open to localhost only
deno task share:receiver --dir ./data/share

# public: require a secret and bind all interfaces behind your proxy
SHARE_TOKEN="$(openssl rand -hex 24)" \
  deno run -A share-receiver/server.ts --host 0.0.0.0 --port 8788 --dir ./data/share
```

The client's **Receiver URL** is then `https://your-host/ingest` (or the root
`/`). With a token, put it in the URL (`https://your-host/ingest?token=…`); the
client has no separate header field, and the URL is stored locally in
`sharing.json`. Query strings can end up in proxy logs, so use a long random
token and TLS.

## Contract

- `POST /` or `POST /ingest`
- `Content-Type: application/json`, one object, at most 512 KiB
- `2xx` means accepted; `sample_id` is the idempotency key, so retrying the same
  sample returns `200 {"status":"duplicate"}` instead of storing it twice
- `400` invalid payload, `401` bad/missing token, `413` too large
- `GET /healthz` → `{"ok":true,"samples":N}` (no sample data)
- Optional auth: `Authorization: Bearer <token>` or `?token=<token>`

Payload (`schema: "s3si-share/1"`):

```json
{
  "schema": "s3si-share/1",
  "kind": "battle_events",
  "sample_id": "0123456789abcdef",
  "captured_at": "2026-12-09T04:05:06Z",
  "local_source": "live_next",
  "battle": { "rule": "AREA", "mode": "REGULAR", "duration_s": 120.5 },
  "self": { "kills": 3, "deaths": 2 },
  "events": [{ "kind": "kill", "t": 31.235 }]
}
```

`kind` is `battle_events` or `diff_sample`. The receiver re-applies the same
allowlist as the client: unknown keys are dropped, `sample_id` must be 16
lowercase hex chars, `field` names must match `^[a-z0-9_.]{1,64}$`, and no
`match_id`, player name, account, token, replay code or recording path is ever
stored.

## Storage, retention, deletion

Samples are appended to `<dir>/samples.jsonl`, one JSON object per line with an
added `received_at`. Nothing is served back over HTTP, so the file (or a copy
shipped to your own storage) is the only export channel.

- **Retention:** the receiver never deletes anything. Rotate or prune the file
  on your own schedule; `samples.jsonl` is append-only and safe to truncate only
  while the process is stopped, because ids are rebuilt from it at startup.
- **Deletion:** delete the matching lines from `samples.jsonl`. There is no
  remote delete endpoint yet, by design: an exposed delete route would let
  anyone with the URL remove everyone's samples. If a contributor asks to remove
  their data, the id they need is the 16-char `sample_id` shown in their own
  outbox file.
- **Withdrawal:** the client can only stop future sends. A sample already
  accepted by this receiver stays until you delete it.

## Deployment

Any host that can run Deno works; the file needs a persistent volume:

- Deno Deploy: point the entrypoint at this file and use Deno KV / R2 instead of
  a local file for `samples.jsonl`.
- Cloudflare Worker: port `validateSample` (it is dependency-free) and write to
  R2 or D1 keyed by `sample_id`.
- A small VPS: run under systemd behind nginx/Caddy with TLS; keep
  `--host 127.0.0.1` and let the proxy terminate TLS.

Set `SHARE_TOKEN` before exposing the port. Without it the receiver accepts
anonymous posts, which is fine on localhost and a bad idea on the internet.

## Contract test

The GUI's anonymizer and this receiver are checked against each other with a
real HTTP round trip:

```bash
deno task share:receiver --port 8792 --dir ./data/share-contract &
S3SI_SHARE_RECEIVER=http://127.0.0.1:8792/ingest \
  go test ./... -run ContractReceiver -count=1   # run inside gui/
```

Set `S3SI_SHARE_SAMPLE_FILE` to replay a producer document captured from
`<user data>/live/share-inbox/` instead of the built-in fixture.

## Privacy of the directory

`samples.jsonl` can contain map/weapon/mode ids, counts and event timestamps,
but never player names or Nintendo identifiers. Treat the `--dir` like the GUI's
outbox: local only, not committed to the repository.
