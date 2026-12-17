# LAN companion

Opt-in read-only `/companion` page and `/companion/ws` for phones/tablets on the
same Wi-Fi, plus the GUI LAN card (QR/token/address).

## Sub-features

- opt-in bind: server `--lan` binds `0.0.0.0` and requires
  `--lan-token <8
  chars>`; without `--lan` the server stays loopback-only and
  needs no token.
- token gate: non-loopback peers must present `?t=<token>`; token checked
  constant-time for non-loopback; loopback OBS overlay URL remains tokenless.
- read-only boundary: non-loopback peers may only `GET /companion` and upgrade
  `/companion/ws`; layout writes, `/ws`, `/media`, `/healthz` and
  `/overlay.html` reject non-loopback peers (403).
- companion page: phone-sized K/D (`#kd-k`, `#kd-d`), alive dots
  (`#theirs-alive`), connection badge (`#conn.online` / `#conn-text`), chart
  (`#chart`), advantage title (`#advantage-title`), objective section
  (`#objective`), special-ready halos on alive dots, wake-lock/fullscreen when
  available, auto reconnect.
- gui-lan-card: Live page LAN companion card toggles `lan`, mints/ensures short
  token (`gui/lan.go`), selects private IPv4 (`192.168/16`, `10/8`, `172.16/12`;
  filters loopback/link-local/100.64/10 and virtual adapters), renders scannable
  QR locally (no external service), copies tokenized URL, explains same Wi-Fi
  and Windows private-network firewall; restart hint when changed while running.

## How to get to it (user POV)

On a desktop/phone browser open `http://<lan-ip>:8765/companion?t=<token>` while
the live server runs with `--lan --lan-token <token>`. In the GUI, open Live
overlay → LAN companion card, turn it on, pick the network address, scan the QR
from the phone, or copy/open the link. Both host and phone need the same Wi-Fi.

## Driving it with verify-s3si

```bash
# Go unit tests: address selection, token, bind host, args, GUI card
cd gui && go test -run 'TestIsCompanionIPv4|TestSelectLanIPv4|TestVirtualInterfaceNames|TestLanIPFor|TestCompanionURL|TestEnsureLanToken|TestBindHostFor|TestLiveServerArgsLan|TestNormalizeLiveSettingsMintsToken|TestNativeLanCompanion' ./...

# analyzer tests for companion
deno task --cwd video-analyzer test

# CDP runtime + visual scenarios for companion (phone viewport 390x844)
deno task verify:runtime --out artifacts/e2e-runtime
deno task verify:ui
```

- For real HTTP boundary checks, start
  `server.ts --file <clip> --lan
  --lan-token test1234 --port <free>` and from
  loopback send requests with a non-loopback-looking Host/source? The server
  distinguishes peer address, so true non-loopback needs a second LAN host; on
  one machine document that limitation and assert unit/route behavior +
  companion CDP. The CDP/runtime harness drives `companion.html` via local
  fixture WebSocket.
- Verify token rejection and loopback exemption via analyzer tests and manual
  curl on loopback; never expose the server beyond the LAN in verification.
- Check selectors `#conn.online`, `#kd-k`, `#kd-d`, `#theirs-alive`,
  `#objective`, `#advantage-title` and reconnect/hydrate behavior.

## Gotchas

- The OBS overlay must stay loopback-only. Non-loopback write/control endpoints
  returning 403 is a security invariant; never relax it to make a test pass.
- The GUI does not show tokens/URLs for production endpoints; the companion
  token is generated per install and short (no look-alike chars). Changing the
  token while running requires restarting live capture.
- Virtual/VPN/container/Tailscale (100.64/10) addresses are intentionally
  filtered; a phone on home Wi-Fi cannot use them. Missing private IPv4 is a
  valid "no LAN address" state, not a crash.
- QR is generated locally (`gui/qr.go`); no external QR request should appear.
- Manual second-device test needs a phone/tablet on the same network; if absent,
  mark it unreachable and cover companion page/CDP + address/token unit tests.
- Companion has no controls; don't test it as a way to edit layout/live config.
