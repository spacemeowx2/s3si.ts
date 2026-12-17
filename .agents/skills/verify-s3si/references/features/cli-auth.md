# CLI authentication

Nintendo/nxapi login, consent, token refresh and the `--login-only` check for
`deno run -A s3si.ts`.

## Sub-features

- nxapi-consent: first-use disclosure of what nxapi receives, persisted as
  `nxapiConsent: true` in `profile.json`; removing the field asks again.
- session-token-login: Nintendo browser login through the nxapi encrypted
  protocol (`src/iksm.ts`), pasting the
  `npf71b963c1b7b6d119://auth#session_token_code=...` link; existing
  `sessionToken` values are reused.
- token-refresh: expired game/bullet tokens refreshed via nxapi; reads the
  supported app version from `/api/znca/config` with `NSOAPP_VERSION` fallback;
  failed refresh keeps the saved pair; a rejected service token is renewed once;
  rate limits/outages report service error code and debug id without retry
  storms.
- token-file: optional `tokenFile` (nxapi/STU output) imports gToken/bulletToken
  and locale; invalid/partial files rejected; reread once when tokens are
  missing or rejected; explicit `userLang` and exporter settings preserved.
- login-only: `--login-only` verifies SplatNet 3 access
  (`getLatestBattleHistoriesQuery`) without exporting anything.
- profile-resolution: `--profile-path` / `-p` selects `profile.json` (default
  `./profile.json`), relative paths resolve from cwd; `userLang`, `userCountry`,
  `cacheDir`, `nxapiClientId` are profile fields.

## How to get to it (user POV)

Run `deno run -A s3si.ts` on a fresh profile: the CLI prints the nxapi data
disclosure and asks for confirmation, then prints the Nintendo login URL and
waits for the pasted callback link. Re-running with valid saved tokens skips the
browser step. `--login-only` prints
`Login verified: SplatNet 3 access succeeded. Nothing exported.` when the
profile can query SplatNet. In the GUI, the same flow runs behind **登录
Nintendo / Sign in to Nintendo** after the consent dialog.

## Driving it with verify-s3si

```bash
# typecheck and offline auth units (fake Env fetcher/prompts)
deno task check
deno test src/iksm.test.ts src/tokens.test.ts src/nsoAppVersion.test.ts

# CLI smoke that must not touch the network
deno run -A s3si.ts --help

# real check with a COPIED profile (token refresh rewrites the copy only)
cp profile.json /tmp/s3si-login/profile.json
deno run -A s3si.ts -p /tmp/s3si-login/profile.json --login-only
```

- Deterministic auth tests inject a fake `Env` (`newFetcher`, `prompts`,
  `logger`) and assert consent, refresh and version negotiation paths; use those
  for logic changes.
- Real Nintendo login needs a Nintendo account and nxapi reachability. If
  unavailable, record that exact reason and cover the closest deterministic path
  (unit tests with fake Env, plus `--help` CLI boot). Do not claim a live login
  was verified from a mock.
- For GUI login, drive `gui` tests (`cd gui && go test ./...`) and inspect the
  login dialog / consent flow; the GUI spawns `login-daemon.js` over stdio.

## Gotchas

- `profile.json` stores credentials. Never paste, commit or log its contents;
  always verify against a temp copy and delete it afterward.
- nxapi HTTP 406 (unsupported app version), rate limits and service outages are
  external failures. Report the service code/debug id; only treat as a product
  bug if the repo's version negotiation or retry contract violated its tests.
- `fGen` and legacy custom endpoints are ignored; old profile files may still
  contain them without effect.
- npm/Node/nxapi CLI/Python/emulators are not required for the CLI login flow;
  it runs directly in Deno. `nxapiClientId` is optional (project default
  exists).
- Consent is required by the GUI before starting login; a missing `nxapiConsent`
  is a user-visible gate, not a broken button.
