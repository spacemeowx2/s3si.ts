# s3si GUI

A desktop shell for [s3si.ts](../README.md), built with
[MyGo](https://mygo.run/). It keeps several Nintendo profiles signed in at
once, uploads on a per-profile interval, and opens SplatNet 3 ("鱿鱼圈") for
each account in its own window.

The shell and the uploader update independently:

| Release tag     | Contents                                              | Updated by                  |
| --------------- | ----------------------------------------------------- | --------------------------- |
| `shell-v*`      | `s3si.exe` / `.dmg` / `.AppImage` / installer          | Signed in-app update        |
| `s3si-bundle-*` | `s3si.js`, `login-daemon.js`, `manifest.json`          | The app, in place           |

The shell uses MyGo's signed in-app updater (`shell-v*` releases); the
installer is still there for the first install. The installer ships one
bundle so the first run works offline. The app looks
for newer `s3si-bundle-*` releases in the repository configured under
**设置与更新** (default `spacemeowx2/s3si.ts`) and verifies every download
against the SHA-256 in `manifest.json`.

## How it works

- **Deno is bundled.** `resources/<goos>-<goarch>/bin/deno(.exe)` is the
  runtime MyGo copies into the installed app. s3si.ts never uses Deno's
  installer, updater or the user's `PATH`.
- **One process per profile per run.** Each upload is
  `deno run -A --cached-only s3si.js -p <profile>/profile.json -e …`.
  A profile is never uploaded by two processes at once.
- **Profiles.** Credentials live in `<user data>/profiles/<id>/profile.json`
  (owned by s3si.ts); GUI metadata lives in `gui.json` next to it. The user
  data folder is `%APPDATA%\s3si` on Windows, `~/Library/Application
  Support/s3si` on macOS and `~/.config/s3si` on Linux.
- **Login.** macOS uses the default browser by default; after signing in,
  paste the `npf71…://auth#session_token_code=…` link back into the login
  dialog. Windows and Linux use the embedded window. The choice is an app-wide
  preference under **设置与更新 → Nintendo 登录**, not a per-profile setting.
  The `npf71b963c1b7b6d119://auth` callback is caught with `OnWillNavigate`
  (and by a preload script as a fallback) when the embedded window is used;
  either way the session token is written to `profile.json` before
  `--login-only` refreshes the SplatNet tokens.
- **Interface language.** Simplified Chinese, Japanese and English live in
  `src/i18n/{zh-CN,ja,en}.json`. The app-wide choice is under
  **设置与更新 → 界面语言**; **跟随系统** picks the first supported system
  language, falling back to English. It is separate from each profile's
  SplatNet `userLang` data language.
- **SplatNet.** Each profile gets a persistent cookie jar and a window
  showing `https://api.lp1.av5ja.srv.nintendo.net/?lang=…`, signed in by the
  profile's `gToken`.
- **Close to tray.** Closing the window hides it; quit from the tray menu.

## Development

Requirements: Go 1.27+, Node 20+ and Deno 2.x (only to build the bundles).

```sh
npm install
npm run fetch:deno     # downloads runtime for this machine into resources/
npm run bundle:s3si    # bundles s3si.ts + src/daemon.ts into resources/bundle/
npm run dev            # MyGo dev server + Vite at http://localhost:5173
```

`npm run dev` runs `mygo dev`, which starts Vite with `devUrl` from
`mygo.config.ts`. Changes to Go rebuild the app; changes to React hot-reload.

Type-check the frontend with `npm run typecheck`. `npm run build:web` writes
`dist/`, which MyGo embeds into the executable.

## Building installers

```sh
npm run fetch:deno -- --all   # every platform's Deno, for a matrix build
npm run bundle:s3si
npm run build                 # mygo build for the current platform
```

Outputs are under `build/<goos>-<goarch>/`. MyGo produces a Windows installer
(NSIS), a macOS `.app`/`.dmg` and Linux packages. On macOS the bundled Deno is
signed with `deno.entitlements` so V8 can JIT under the hardened runtime; set
`macos.signingIdentity` / notarization in `mygo.config.ts` for distribution.

Releases are built by `.github/workflows/gui.yaml`:

- Push a `shell-v*` tag to build all platforms and attach them to one GitHub
  release.
- Push an `s3si-bundle-*` tag to bundle and publish the uploader only.

## Project layout

```
gui/
  main.go            app lifecycle, tray, single instance
  core.go            profiles, scheduler, events
  profile.go         profile.json + gui.json handling
  runner.go          one Deno process per upload, streaming logs
  login.go           Nintendo login web view + JSON-RPC client
  splatnet.go        per-profile SplatNet window and cookies
  runtime.go         bundled Deno/s3si resolution and update downloads
  service.go         bindings exposed to the frontend as `S3SI`
  types.go           payloads shared with TypeScript
  resources/         icon, tray icon, bundled Deno and s3si bundle
  scripts/           fetch-deno.ts, build-s3si.ts
  src/               React frontend; src/mygo.ts is generated
```
