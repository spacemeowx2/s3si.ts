# JSON-RPC login/export daemon

Line-delimited JSON-RPC service over stdio (`src/daemon.ts`, `src/jsonrpc/`)
used by the native GUI login flow and library embedders.

## Sub-features

- stdio-transport: `DenoIO` reads/writes newline-delimited JSON-RPC messages on
  stdin/stdout; supports single and batch requests; parse errors are fatal.
- hello: `hello` returns `"world"` for a connectivity handshake.
- login-steps: `loginSteps()` (no args) returns `{authCodeVerifier, url}`;
  `loginSteps({authCodeVerifier, login})` returns `{sessionToken}`.
- ensure-token: `ensureTokenValid(state)` validates/refreshes tokens on an
  in-memory `State`, returning the updated state or error code 101.
- logs: `getLogs()` drains queued logger entries (`debug/log/warn/error`).
- run: `run(state, opts)` executes `App` with in-memory state and memory cache
  (`--no-progress` always true) and returns the updated state.
- gui-login: the native GUI spawns the bundled `login-daemon.js`, starts the
  login attempt, passes the callback URL, and refreshes tokens through this
  service; the built bundle is `gui/resources/bundle/login-daemon.js`.

## How to get to it (user POV)

End users reach it through the GUI's Nintendo login/relogin flow. Embedders and
developers spawn `deno run -A src/daemon.ts` and speak JSON-RPC over stdio;
bundled builds use `login-daemon.js` produced by
`cd gui && npm run
bundle:s3si`.

## Driving it with verify-s3si

```bash
# unit test of client/server framing and request dispatch
deno test src/jsonrpc/jsonrpc.test.ts

# stdio handshake smoke (first line in, one response out)
printf '{"jsonrpc":"2.0","id":1,"method":"hello","params":[]}\n' \
  | deno run -A src/daemon.ts
# expect: {"jsonrpc":"2.0","id":1,"result":{"result":"world"}}

# GUI login flow tests
cd gui && go test ./...
```

- For login/export state changes, prefer the in-memory service tests plus
  `src/iksm.test.ts`; do not hit Nintendo/nxapi from automated tests.
- To verify the GUI integration end-to-end, run the bundle build check baked
  into `npm run bundle:s3si` (offline `--cached-only` boot) and the native UI
  login dialog tests; actual browser login is a manual path (reason: external
  Nintendo account).

## Gotchas

- Responses are newline-delimited JSON; do not send pretty multi-line JSON on
  one message.
- Errors thrown inside handlers are wrapped as code 32000 with name/message/
  stack; missing methods return -32601; parse errors set the server fatal and
  stop serving.
- A parse failure is terminal for the server loop, not a per-request warning.
- Consent is not collected by `loginSteps`/`getGToken` for embedders; callers
  must show the nxapi disclosure and include `nxapiConsent: true` themselves
  (README migration table).
- The daemon uses only in-memory state/cache; it will not write `profile.json`
  or touch disk unless the service methods do.
