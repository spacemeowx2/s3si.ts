package main

import (
	_ "embed"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// icon parses a Lucide-style 24x24 stroked icon drawn in the current text
// color, as the web UI's inline SVGs were.
func icon(shapes string) *ui.SVG {
	return ui.MustParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">` + shapes + `</svg>`))
}

var (
	iconPlus      = icon(`<path d="M12 5v14M5 12h14"/>`)
	iconUpload    = icon(`<path d="M12 16V4"/><path d="m6.5 9.5 5.5-5.5 5.5 5.5"/><path d="M4 16v2.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V16"/>`)
	iconLogin     = icon(`<path d="M14 4h4.5A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5H14"/><path d="M10 8l4 4-4 4"/><path d="M14 12H4"/>`)
	iconExternal  = icon(`<path d="M13 5h6v6"/><path d="m19 5-8 8"/><path d="M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10"/>`)
	iconSettings  = icon(`<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .32 1.77l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.6 1.6 0 0 0-1.77-.32 1.6 1.6 0 0 0-.97 1.47V21a2 2 0 1 1-4 0v-.09a1.6 1.6 0 0 0-1.05-1.47 1.6 1.6 0 0 0-1.77.32l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.6 1.6 0 0 0 .32-1.77 1.6 1.6 0 0 0-1.47-.97H3a2 2 0 1 1 0-4h.09a1.6 1.6 0 0 0 1.47-1.05 1.6 1.6 0 0 0-.32-1.77l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.6 1.6 0 0 0 1.77.32H9a1.6 1.6 0 0 0 .97-1.47V3a2 2 0 1 1 4 0v.09a1.6 1.6 0 0 0 .97 1.47 1.6 1.6 0 0 0 1.77-.32l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.6 1.6 0 0 0-.32 1.77V9a1.6 1.6 0 0 0 1.47.97H21a2 2 0 1 1 0 4h-.09a1.6 1.6 0 0 0-1.47.97Z"/>`)
	iconTrash     = icon(`<path d="M4 7h16"/><path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7"/><path d="M6.5 7l.8 12A1.5 1.5 0 0 0 8.8 20h6.4a1.5 1.5 0 0 0 1.5-1.4l.8-11.6"/><path d="M10 11v5M14 11v5"/>`)
	iconFolder    = icon(`<path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5Z"/>`)
	iconRefresh   = icon(`<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 5v6h-6"/>`)
	iconCheck     = icon(`<path d="m5 12.5 4.5 4.5L19 7"/>`)
	iconAlert     = icon(`<path d="M12 4.5 21 20H3Z"/><path d="M12 10v4.5M12 17.4v.1"/>`)
	iconX         = icon(`<path d="M6 6l12 12M18 6 6 18"/>`)
	iconChevron   = icon(`<path d="m9 5 7 7-7 7"/>`)
	iconTerminal  = icon(`<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m7 9 3 3-3 3M12.5 15H17"/>`)
	iconShield    = icon(`<path d="M12 3.5 19.5 6v6c0 4.4-3.2 7.5-7.5 9-4.3-1.5-7.5-4.6-7.5-9V6Z"/><path d="m9 12 2 2 4-4"/>`)
	iconDownload  = icon(`<path d="M12 4v12"/><path d="m6.5 10.5 5.5 5.5 5.5-5.5"/><path d="M4 19h16"/>`)
	iconPause     = icon(`<path d="M9 5v14M15 5v14"/>`)
	iconPlay      = icon(`<path d="M8 5.5v13l10-6.5Z"/>`)
	iconInfo      = icon(`<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.8v.1"/>`)
	iconCopy      = icon(`<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M15 5.5A1.5 1.5 0 0 0 13.5 4h-8A1.5 1.5 0 0 0 4 5.5v8A1.5 1.5 0 0 0 5.5 15"/>`)
	iconBroadcast = icon(`<circle cx="12" cy="12" r="2.4"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4"/><path d="M4.9 4.9a10 10 0 0 0 0 14.2M19.1 4.9a10 10 0 0 1 0 14.2"/>`)
	iconWifi      = icon(`<path d="M3.5 8.5a14 14 0 0 1 17 0"/><path d="M6.5 12a9.5 9.5 0 0 1 11 0"/><path d="M9.5 15.5a5 5 0 0 1 5 0"/><path d="M12 19h.01"/>`)
	iconMore      = icon(`<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>`)
	iconSearch    = icon(`<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>`)
	iconSun       = icon(`<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>`)
)

// icon16 and icon14 keep icons from being squeezed by text.
var (
	icon16 = s.Of(s.Width(16), s.Height(16), s.NoShrink(true))
	icon15 = s.Of(s.Width(15), s.Height(15), s.NoShrink(true))
	icon14 = s.Of(s.Width(14), s.Height(14), s.NoShrink(true))
	icon18 = s.Of(s.Width(18), s.Height(18), s.NoShrink(true))
)

//go:embed resources/icon.png
var appIconPNG []byte

var appIconImage *ui.Bitmap

func loadAppIcon() *ui.Bitmap {
	if appIconImage != nil {
		return appIconImage
	}
	src, err := ui.DecodeBitmap(appIconPNG)
	if err != nil {
		return nil
	}
	appIconImage = src
	return src
}
