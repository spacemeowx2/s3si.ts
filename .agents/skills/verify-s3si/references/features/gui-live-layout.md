# GUI overlay layout editor

**实时识别 → 悬浮层布局** edits the live OBS layout in `overlay-layout.json`.
The local preview works even with capture stopped. Recording review uses a
separate [event timeline](replay-player.md) below the video.

## Sub-features

- The preview loads `overlay.html` in a local WebView with
  `window.__S3SI_LAYOUT_EDIT__ = true`. It never dials `/ws`.
- modules: K/D, team, victims, timeline chart, multi-kill — per-module
  offset/scale/visibility plus post-match linger seconds and chart style
  (`advantage` zero-axis vs `classic` lines).
- interactions: **Edit layout** toggles edit mode; drag modules to move, wheel
  to scale, double-click reset a module, visibility toggles, **Compact** preset
  (hides the chart and retains the other four modules), **Reset all**, collapse
  preview, open in browser (`?edit=1`).
- `LiveLayoutBridge.Save` accepts only the current live editor page. Its writes
  are clamped, serialized and atomic. Attached OBS sources poll the live
  server's `/layout.json`. The untrusted player WebView has no layout bridge.
- controls: layout controls stay on the card surface, never inside the 1920x1080
  preview canvas; chart style switch is a card control.
- The native controls and the WebView use the same layout store. The dashboard
  and editor warn when all five modules are hidden. **显示全部模块** restores
  visibility in place and offers Undo.

## How to get to it (user POV)

Open Live overlay in the sidebar, switch to **Overlay Layout**. Click **Edit
layout**, drag/scale modules or toggle them in the preview, change Chart style
or keep-panel-after-match seconds, then **Done**; **Compact** or **Reset all**
apply presets. Changes persist and reach an attached OBS Browser Source.

## Driving it with verify-s3si

```bash
# A native reset supersedes any older wheel edit queued by its WebView
deno test --allow-read verify/layout-preload.test.ts

# native layout tests (normalize, clamp, compact/reset, persistence, linger)
(cd gui && go test -run 'TestNativeLayout|TestNormalizeOverlayLayout|TestDefaultOverlayLayoutShowsAllModules|TestCompactLayoutKeepsModulesVisibleAndPreferences|TestReadOverlayLayout|TestSaveLayoutConcurrentSerialized|TestOverlayPostMatchLinger' ./...)

# full native gate
(cd gui && go test ./...)

# web overlay side can be driven in Chromium via the runtime/visual gates
deno task verify:runtime --out artifacts/e2e-runtime
deno task verify:ui
```

- For the overlay page itself, open `http://127.0.0.1:<port>/?edit=1` (or embed
  `__S3SI_LAYOUT_EDIT__`) and inspect `#score` and `#chart-panel` during drag
  and wheel gestures. Check the resulting `s3si-overlay-layout` messages.
- Check persistence through the file after editing (or `/layout.json` if a test
  server runs) and confirm a reload re-reads the same values.
- `verify:ui` covers `gui.live-layout-chart`.
  `TestNativeLayoutBridgeAcceptsOnlyLiveEditor` rejects saves from other pages.
  `TestNativeLayoutSaveFailureRestoresControls` covers failed writes.

## Gotchas

- The preview works locally without fetching data. A native reset cancels a
  queued wheel save, even if the editor closes. Drag completion saves
  immediately. Exercise the real preload in `verify/layout-preload.test.ts`.
- Both Go and TypeScript clamp offsets/scale/visibility; changing bounds on one
  side without updating the other breaks parity/contract tests.
- Layout writes are atomic and serialized; concurrent saves must not corrupt
  `overlay-layout.json` (tests cover this).
- `postMatchLingerSec` and `chartStyle` are behavior preferences preserved by
  Compact/Reset; Reset all should still keep those two preferences.
- If a manual check runs the embedded WebView, the edit-mode preview is not the
  OBS overlay page; verify the OBS path via `/layout.json` polling separately.
- Don't move controls into the preview canvas; the preview is the user's overlay
  pixels and must stay unobstructed.
