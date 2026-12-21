package main

import (
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// The native UI follows the web app's design tokens closely: the pink accent,
// the two text grays, the very light borders, the 16 DIP cards and their soft
// shadow. Tokens are named in comments after the CSS variables they came from
// so a difference can be traced back to one place.
func appLightTheme() *ui.Theme {
	t := ui.LightTheme()
	t.Background = s.Hex("#f2f4f8")     // --bg
	t.Surface = s.Hex("#ffffff")        // --panel
	t.SurfaceHover = s.Hex("#f7f8fb")   // --panel-2
	t.SurfacePressed = s.Hex("#eef1f6") // --panel-3
	t.Border = s.RGBA(18, 24, 40, 0.08) // --border
	t.BorderStrong = s.RGBA(18, 24, 40, 0.14)
	t.Text = s.Hex("#181c24")      // --text
	t.TextMuted = s.Hex("#5e6778") // --text-2
	t.Accent = s.Hex("#ff5c8d")    // --accent
	t.AccentHover = s.Hex("#f7487f")
	t.AccentPressed = s.Hex("#d92e69")
	t.AccentText = s.Hex("#ffffff")
	t.Danger = s.Hex("#dd3d43")  // --err
	t.Warning = s.Hex("#dd8a0b") // --warn
	t.Success = s.Hex("#16a765") // --ok
	t.Selection = s.RGBA(255, 92, 141, 0.22)
	t.Focus = s.Hex("#ff5c8d")
	t.Scrollbar = s.RGBA(18, 24, 40, 0.18)
	t.Inverse = s.Hex("#181c24")
	t.InverseText = s.Hex("#f8f9fc")
	t.Radius = 10
	t.FontSize = 14
	return t
}

func appDarkTheme() *ui.Theme {
	t := ui.DarkTheme()
	t.Background = s.Hex("#0c0e13")
	t.Surface = s.Hex("#141821")
	t.SurfaceHover = s.Hex("#191e28")
	t.SurfacePressed = s.Hex("#222836")
	t.Border = s.RGBA(255, 255, 255, 0.075)
	t.BorderStrong = s.RGBA(255, 255, 255, 0.14)
	t.Text = s.Hex("#edf0f6")
	t.TextMuted = s.Hex("#a4adbe")
	t.Accent = s.Hex("#ff5c8d")
	t.AccentHover = s.Hex("#ff74a0")
	t.AccentPressed = s.Hex("#d92e69")
	t.AccentText = s.Hex("#ffffff")
	t.Danger = s.Hex("#ff6b70")
	t.Warning = s.Hex("#f0ad3a")
	t.Success = s.Hex("#39c98a")
	t.Selection = s.RGBA(255, 92, 141, 0.28)
	t.Focus = s.Hex("#ff86ab")
	t.Scrollbar = s.RGBA(255, 255, 255, 0.2)
	t.Inverse = s.Hex("#edf0f6")
	t.InverseText = s.Hex("#12151d")
	t.Radius = 10
	t.FontSize = 14
	return t
}

// ---------------------------------------------------------------- tokens

func dimText() s.Color {
	return s.LightDark(s.Hex("#8b94a5"), s.Hex("#757f92")) // --text-3
}

func accentInk() s.Color {
	return s.LightDark(s.Hex("#d92e69"), s.Hex("#ff86ab")) // --accent-text
}

func dangerPressed() s.Color {
	return s.LightDark(s.Hex("#b92d33"), s.Hex("#d13b41"))
}

func accentSoft() s.Color {
	return s.LightDark(s.RGBA(255, 92, 141, 0.11), s.RGBA(255, 92, 141, 0.14))
}

func infoSoft() s.Color {
	return s.LightDark(s.RGBA(61, 155, 255, 0.12), s.RGBA(61, 155, 255, 0.15))
}

func okSoft() s.Color {
	return s.LightDark(s.RGBA(22, 167, 101, 0.12), s.RGBA(57, 201, 138, 0.13))
}

func warnSoft() s.Color {
	return s.LightDark(s.RGBA(221, 138, 11, 0.13), s.RGBA(240, 173, 58, 0.14))
}

func errSoft() s.Color {
	return s.LightDark(s.RGBA(221, 61, 67, 0.11), s.RGBA(255, 107, 112, 0.12))
}

func toneSoft(tone string) s.Color {
	switch tone {
	case "ok":
		return okSoft()
	case "run":
		return infoSoft()
	case "warn":
		return warnSoft()
	case "error":
		return errSoft()
	default:
		return s.Palette.SurfacePressed
	}
}

// A card lifts off the page by these two shadows, as --shadow did.
var cardShadow = s.Shadow(
	s.BoxShadow{Y: 1, Blur: 2, Color: s.LightDark(s.RGBA(18, 24, 40, 0.04), s.RGBA(0, 0, 0, 0.2))},
	s.BoxShadow{Y: 10, Blur: 30, Spread: -18, Color: s.LightDark(s.RGBA(18, 24, 40, 0.28), s.RGBA(0, 0, 0, 0.8))},
)

var primaryShadow = s.Shadow(
	s.BoxShadow{Y: 6, Blur: 18, Spread: -8, Color: s.RGBA(255, 92, 141, 0.55)},
)

// ---------------------------------------------------------------- styles

const sidebarWidth = 272

var (
	stylePage = s.Of(
		s.Width(s.Fill), s.Height(s.Fill),
		s.Direction(s.Horizontal), s.Align(s.Stretch),
		s.Background(s.Palette.Background),
	)
	styleSidebar = s.Of(
		s.Width(sidebarWidth), s.Height(s.Fill), s.Padding(18, 14, 12, 14), s.Gap(10),
		s.Background(s.LightDark(s.RGBA(255, 255, 255, 0.72), s.RGBA(17, 21, 29, 0.74))),
		s.BorderWidth(0, 1, 0, 0), s.BorderColor(s.Palette.Border),
	)
	styleMain       = s.Of(s.Grow(1), s.Height(s.Fill), s.Background(s.Transparent))
	styleRow        = s.Of(s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Center))
	styleRowStart   = s.Of(s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Start))
	styleMuted      = s.Of(s.TextColor(s.Palette.TextMuted))
	styleSmallMuted = s.Of(s.FontSize(11.5), s.TextColor(dimText()))
	styleBodyMuted  = s.Of(s.FontSize(12.5), s.TextColor(s.Palette.TextMuted))
	styleTiny       = s.Of(s.FontSize(10.5), s.TextColor(dimText()))
	styleBold       = s.Of(s.FontWeight(s.Semibold))
	styleH1         = s.Of(s.FontSize(22), s.FontWeight(s.Bold), s.LetterSpacing(-0.4))
	styleH2         = s.Of(s.FontSize(21), s.FontWeight(s.Bold), s.LetterSpacing(-0.4))
	styleH3         = s.Of(s.FontSize(14), s.FontWeight(s.Semibold))
	styleCardStyle  = s.Of(
		s.Width(s.Fill), s.Padding(18), s.Gap(12),
		s.Background(s.Palette.Surface), s.Radius(16),
		s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		cardShadow,
	)
	styleHero = s.Of(
		s.Width(s.Fill), s.Padding(24, 26), s.Gap(18), s.Radius(20),
		s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		s.Background(s.Palette.Surface),
		s.Direction(s.Horizontal), s.Align(s.Center), s.Justify(s.SpaceBetween),
		s.Overflow(s.Clip), cardShadow,
	)
	styleChip = s.Of(
		s.Direction(s.Horizontal), s.Gap(4), s.Align(s.Center),
		s.Height(22), s.Padding(0, 8), s.Radius(6),
		s.Background(s.Palette.SurfacePressed),
		s.FontSize(11), s.FontWeight(s.Medium),
		s.TextColor(s.Palette.TextMuted),
	)
	styleChipAccent = s.Of(
		styleChip,
		s.Background(accentSoft()),
		s.TextColor(accentInk()),
	)
	styleChipMuted = s.Of(
		styleChip,
		s.Background(s.Transparent),
		s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		s.TextColor(dimText()),
	)
	styleBadge = s.Of(
		s.Direction(s.Horizontal), s.Gap(6), s.Align(s.Center),
		s.Height(23), s.Padding(0, 9), s.Radius(999), s.FontSize(11),
		s.FontWeight(s.Semibold),
		s.Background(s.Palette.SurfacePressed),
		s.TextColor(s.Palette.TextMuted),
	)
	styleTextButton = s.Of(
		s.Background(s.Transparent), s.Padding(4, 2), s.FontSize(12),
		s.FontWeight(s.Semibold), s.AlignSelf(s.Start), s.Cursor(s.CursorPointer),
		s.TextColor(accentInk()),
		s.Hover(s.Underline(true)),
	)
	// Buttons follow .btn: 34 high, 13 of side padding, 10 corner radius.
	// Every filled variant declares its own Pressed state, otherwise the
	// base button's SurfacePressed + white text makes a press unreadable.
	styleButton = s.Of(
		s.AlignSelf(s.Start), s.Align(s.Center), s.Justify(s.Center),
		s.Height(34), s.Padding(0, 13), s.Radius(10), s.FontSize(12.5),
		s.FontWeight(s.Semibold),
		s.Background(s.Palette.Surface), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		s.TextColor(s.Palette.Text), s.NoWrap(true),
		s.Hover(s.Background(s.Palette.SurfaceHover), s.BorderColor(s.Palette.BorderStrong)),
		s.Pressed(s.Background(s.Palette.SurfacePressed), s.BorderColor(s.Palette.BorderStrong), s.TextColor(s.Palette.Text)),
		s.Disabled(
			s.Background(s.LightDark(s.Hex("#e9edf3"), s.Hex("#1e2430"))),
			s.BorderWidth(1), s.BorderColor(s.Palette.BorderStrong),
			s.TextColor(s.Palette.TextMuted), s.Shadow(s.BoxShadow{}),
		),
	)
	stylePrimaryButton = s.Of(
		styleButton,
		s.Background(s.Palette.Accent), s.BorderColor(s.Transparent),
		s.TextColor(s.Palette.AccentText), primaryShadow,
		s.Hover(s.Background(s.Palette.AccentHover), s.TextColor(s.Palette.AccentText)),
		s.Pressed(s.Background(s.Palette.AccentPressed), s.TextColor(s.Palette.AccentText)),
		s.Disabled(
			s.Background(s.LightDark(s.Hex("#e9edf3"), s.Hex("#1e2430"))),
			s.BorderWidth(1), s.BorderColor(s.Palette.BorderStrong),
			s.TextColor(s.Palette.TextMuted), s.Shadow(s.BoxShadow{}),
		),
	)
	styleDangerButton = s.Of(
		styleButton,
		s.Background(s.Palette.Danger), s.BorderColor(s.Transparent),
		s.TextColor(s.Palette.AccentText),
		s.Hover(s.Background(s.Palette.Danger), s.TextColor(s.Palette.AccentText)),
		s.Pressed(s.Background(dangerPressed()), s.TextColor(s.Palette.AccentText)),
		s.Disabled(
			s.Background(s.LightDark(s.Hex("#e9edf3"), s.Hex("#1e2430"))),
			s.BorderWidth(1), s.BorderColor(s.Palette.BorderStrong),
			s.TextColor(s.Palette.TextMuted), s.Shadow(s.BoxShadow{}),
		),
	)
	styleToolbarButton = s.Of(
		styleButton,
		s.Height(30), s.Padding(0, 10), s.Radius(8), s.FontSize(12),
		s.Disabled(
			s.Background(s.LightDark(s.Hex("#e9edf3"), s.Hex("#1e2430"))),
			s.BorderWidth(1), s.BorderColor(s.Palette.BorderStrong),
			s.TextColor(s.Palette.TextMuted), s.Shadow(s.BoxShadow{}),
		),
	)
	styleGhostButton = s.Of(
		styleButton,
		s.Background(s.Transparent), s.BorderColor(s.Transparent),
		s.TextColor(s.Palette.TextMuted),
		s.Hover(s.Background(s.Palette.SurfaceHover), s.TextColor(s.Palette.Text)),
		s.Pressed(s.Background(s.Palette.SurfacePressed), s.TextColor(s.Palette.Text)),
	)
	styleSmallGhost = s.Of(
		styleGhostButton,
		s.Height(30), s.Padding(0, 10), s.Radius(8), s.FontSize(12),
	)
	// Tabs and segmented switches share one flat style: the outer track is a
	// soft surface, the active item a white pill with a shadow. Inactive
	// items carry no border, so a tab never draws a box inside a box.
	styleSegmented = s.Of(
		s.Direction(s.Horizontal), s.Height(34), s.Padding(3), s.Gap(4),
		s.Radius(10), s.Background(s.Palette.SurfacePressed),
		s.Align(s.Center), s.NoShrink(true),
	)
	styleSegment = s.Of(
		s.Direction(s.Horizontal), s.Align(s.Center), s.Justify(s.Center), s.Gap(5),
		s.Height(28), s.Padding(0, 12), s.Radius(8),
		s.Background(s.Transparent), s.BorderWidth(0),
		s.Cursor(s.CursorPointer), s.FontSize(12), s.FontWeight(s.Medium),
		s.TextColor(s.Palette.TextMuted), s.NoWrap(true),
		s.Hover(s.TextColor(s.Palette.Text)),
		s.Pressed(s.Background(s.Palette.SurfaceHover), s.TextColor(s.Palette.Text)),
	)
	styleSegmentActive = s.Of(
		s.Background(s.Palette.Surface), s.TextColor(s.Palette.Text),
		s.FontWeight(s.Semibold), cardShadow,
		s.Pressed(s.Background(s.Palette.Surface), s.TextColor(s.Palette.Text)),
	)
	styleFieldLabel = s.Of(s.FontSize(12), s.FontWeight(s.Semibold), s.TextColor(s.Palette.TextMuted))
	styleFieldHint  = s.Of(s.FontSize(11), s.TextColor(dimText()), s.Wrap(true))
	styleDivider    = s.Of(s.Height(1), s.Width(s.Fill), s.Background(s.Palette.Border))
	styleScroll     = s.Of(s.Width(s.Fill), s.Height(s.Fill), s.Overflow(s.Scroll))
	styleLogBox     = s.Of(
		s.Width(s.Fill), s.Height(420), s.Padding(10, 12), s.Gap(0),
		s.Background(s.LightDark(s.Hex("#f6f7fa"), s.Hex("#10131a"))),
		s.Radius(12), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
	)
	styleMono     = s.Of(s.Font("monospace"), s.FontSize(11.5))
	styleInputRow = s.Of(s.Direction(s.Horizontal), s.Gap(6), s.Align(s.Center), s.Width(s.Fill))
)

// ---------------------------------------------------------------- buttons

func appPrimary[V ui.StringValue](label V) ui.Element {
	return ui.Button(label).Style(stylePrimaryButton)
}

func appButton[V ui.StringValue](label V) ui.Element {
	return ui.Button(label).Style(styleButton)
}

func appSmall[V ui.StringValue](label V) ui.Element {
	return ui.Button(label).Style(styleToolbarButton)
}

func appGhost[V ui.StringValue](label V) ui.Element {
	return ui.Button(label).Style(styleGhostButton)
}

func appDanger[V ui.StringValue](label V) ui.Element {
	return ui.Button(label).Style(styleDangerButton)
}

func segmentStyle(active bool) s.Attr {
	if active {
		return s.Of(styleSegment, styleSegmentActive)
	}
	return styleSegment
}

func segmentButton(label string, active bool, fn func()) ui.Element {
	return ui.Button(label).Style(segmentStyle(active)).OnClick(fn)
}

// pageTabBar is the one page-level tab strip both Profile and Live use: a
// full-width hairline row with straight underline indicators, never a pill.
func pageTabBar(fn func()) ui.Element {
	return ui.Row().Style(
		s.Width(s.Fill), s.Padding(0, 28), s.Gap(24),
		s.Direction(s.Horizontal), s.Align(s.End),
		s.BorderWidth(0, 0, 1, 0), s.BorderColor(s.Palette.Border),
	).Children(fn)
}

// pageTab is a borderless tab whose active marker is a pure square-cornered
// underline bar flush against the tab strip's hairline.
func pageTab(label string, active func() bool, count func() int, fn func()) ui.Element {
	return ui.Button("").Label(label).Style(
		s.Direction(s.Vertical), s.Align(s.Start), s.Justify(s.End),
		s.Padding(10, 2, 0, 2), s.Gap(8),
		s.Background(s.Transparent), s.BorderWidth(0), s.Radius(0),
		s.Cursor(s.CursorPointer), s.NoShrink(true),
		s.Hover(s.Background(s.Transparent)),
		s.Pressed(s.Background(s.Transparent)),
	).OnClick(fn).Children(func() {
		ui.Row().Style(s.Direction(s.Horizontal), s.Align(s.Center), s.Gap(7)).Children(func() {
			ui.Text(label).Style(
				s.FontSize(13.5),
				s.Dynamic(func() s.Attr {
					if active() {
						return s.Of(s.FontWeight(s.Semibold), s.TextColor(s.Palette.Text))
					}
					return s.Of(s.FontWeight(s.Medium), s.TextColor(s.Palette.TextMuted), s.Hover(s.TextColor(s.Palette.Text)))
				}),
			)
			if count != nil {
				ui.Show(func() bool { return count() > 0 }, func() {
					ui.Row().Style(
						s.Height(18), s.Padding(0, 6), s.Radius(999),
						s.Align(s.Center), s.Justify(s.Center),
						s.Dynamic(func() s.Attr {
							if active() {
								return s.Background(accentSoft())
							}
							return s.Background(s.Palette.SurfacePressed)
						}),
					).Children(func() {
						ui.Text(func() string { return intString(count()) }).Style(
							s.FontSize(10.5), s.FontWeight(s.Semibold), s.NoWrap(true),
							s.Dynamic(func() s.Attr {
								if active() {
									return s.TextColor(accentInk())
								}
								return s.TextColor(dimText())
							}),
						)
					})
				})
			}
		})
		ui.Box().Style(
			s.Height(2.5), s.Width(s.Fill), s.Radius(0),
			s.Dynamic(func() s.Attr {
				if active() {
					return s.Background(s.Palette.Accent)
				}
				return s.Background(s.Transparent)
			}),
		)
	})
}

// ---------------------------------------------------------------- pieces

func toneColor(tone string) s.Color {
	switch tone {
	case "ok":
		return s.Palette.Success
	case "run":
		return s.LightDark(s.Hex("#3d9bff"), s.Hex("#5aaeff"))
	case "warn":
		return s.Palette.Warning
	case "error":
		return s.Palette.Danger
	default:
		return dimText()
	}
}

// statusDot is the 7 DIP dot with the tone's soft halo.
func statusDot(tone string) ui.Element {
	return ui.Box().Style(
		s.Width(7), s.Height(7), s.Radius(4), s.NoShrink(true),
		s.Background(toneColor(tone)),
		s.Shadow(s.BoxShadow{Spread: 3, Color: toneSoft(tone)}),
	)
}

func statusDotFunc(tone func() string) ui.Element {
	return ui.Box().Style(
		s.Width(7), s.Height(7), s.Radius(4), s.NoShrink(true),
		s.Background(func() s.Color { return toneColor(tone()) }),
		s.Shadow(func() []s.BoxShadow {
			return []s.BoxShadow{{Spread: 3, Color: toneSoft(tone())}}
		}),
	)
}

func statCard[V ui.StringValue, H ui.StringValue](label string, value V, hint H, tone string) ui.Element {
	valueColor := s.Palette.Text
	switch tone {
	case "ok":
		valueColor = s.Palette.Success
	case "idle":
		valueColor = s.Palette.TextMuted
	}
	return ui.Column().Style(
		s.Width(s.Fill), s.Padding(15, 16), s.Gap(5), s.Radius(14),
		s.Background(s.Palette.Surface), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		cardShadow,
	).Children(func() {
		ui.Text(label).Style(
			s.FontSize(11), s.FontWeight(s.Semibold), s.TextColor(dimText()), s.LetterSpacing(0.2),
		)
		ui.Text(value).Style(
			s.FontSize(17), s.FontWeight(s.Bold), s.LetterSpacing(-0.2), s.TextColor(valueColor),
			s.NoWrap(true),
		)
		ui.Text(hint).Style(s.FontSize(11), s.TextColor(dimText()), s.NoWrap(true))
	})
}

func sectionHeading(title, hint string) ui.Element {
	return ui.Column().Style(s.Gap(3)).Children(func() {
		ui.Text(title).Style(styleH3)
		if hint != "" {
			ui.Text(hint).Style(s.FontSize(11.5), s.TextColor(dimText()), s.Wrap(true))
		}
	})
}

func card(fn func()) ui.Element {
	return ui.Column().Style(styleCardStyle).Children(fn)
}

func cardTitled(title, hint string, fn func()) ui.Element {
	return ui.Column().Style(styleCardStyle).Children(func() {
		sectionHeading(title, hint)
		fn()
	})
}

func chip(label string, accent bool) ui.Element {
	style := styleChip
	if accent {
		style = styleChipAccent
	}
	return ui.Row().Style(style, s.Align(s.Center), s.Justify(s.Center)).Children(func() {
		ui.Text(label)
	})
}

func chipMuted(label string) ui.Element {
	return ui.Row().Style(styleChipMuted, s.Align(s.Center), s.Justify(s.Center)).Children(func() {
		ui.Text(label)
	})
}

func chipOK(label string) ui.Element {
	return ui.Row().Style(
		styleChip,
		s.Background(okSoft()),
		s.TextColor(s.Palette.Success),
		s.Align(s.Center), s.Justify(s.Center),
	).Children(func() {
		ui.Text(label)
	})
}

func textButton(label string, fn func()) ui.Element {
	return ui.Button(label).Style(styleTextButton).OnClick(fn)
}

func toolbarButton(label string, fn func()) ui.Element {
	return ui.Button(label).Style(styleToolbarButton).OnClick(fn)
}

func fieldLabel(label string) ui.Element {
	return ui.Text(label).Style(styleFieldLabel)
}

func fieldHint(text string) ui.Element {
	return ui.Text(text).Style(styleFieldHint)
}

func divider() ui.Element { return ui.Box().Style(styleDivider) }

func spinner(size float32) ui.Element {
	return ui.Spinner().Style(s.Width(size), s.Height(size))
}

func hstack(fn func()) ui.Element {
	return ui.Row().Style(styleRow).Children(fn)
}

func vstack(gap float32, fn func()) ui.Element {
	return ui.Column().Style(s.Gap(gap)).Children(fn)
}

func iconButton(tip string, ic *ui.SVG, fn func()) ui.Element {
	return ui.Button("").Style(
		s.Width(30), s.Height(30), s.Padding(0), s.Radius(9),
		s.Background(s.Transparent), s.Cursor(s.CursorPointer),
		s.TextColor(s.Palette.TextMuted),
		s.Hover(s.Background(s.Palette.SurfacePressed), s.TextColor(s.Palette.Text)),
	).Label(tip).Tooltip(tip).OnClick(fn).Children(func() {
		ui.Icon(ic).Style(icon16)
	})
}

func chipButton(label string, active bool, fn func()) ui.Element {
	style := styleChip
	if active {
		style = s.Of(styleChipAccent, s.FontWeight(s.Semibold))
	}
	return ui.Button(label).Style(style, s.Cursor(s.CursorPointer)).OnClick(fn)
}

// avatarFor draws the profile's initial on the hue gradient the web UI gave
// each profile id.
func avatarFor(p ProfileView) ui.Element {
	return appAvatar(p.ID, p.Name, 34, 11, 14)
}

func headerAvatar(p ProfileView) ui.Element {
	return appAvatar(p.ID, p.Name, 52, 15, 21)
}

func appAvatar(id, name string, size, radius, fontSize float32) ui.Element {
	hue := avatarHue(id)
	from := hslColor(hue, 0.85, 0.68)
	to := hslColor(float64((int(hue)+48)%360), 0.85, 0.58)
	label := avatarLabel(name)
	return ui.Box().Style(
		s.Width(size), s.Height(size), s.Radius(radius), s.NoShrink(true),
		s.Align(s.Center), s.Justify(s.Center),
		ui.GradientFill(ui.LinearGradient{From: from, To: to, Angle: 145}),
		s.Shadow(s.BoxShadow{Inset: true, Y: 1, Color: s.RGBA(255, 255, 255, 0.35)}),
	).Children(func() {
		ui.Text(label).Style(
			s.FontSize(fontSize), s.FontWeight(s.Bold), s.TextColor(s.RGBA(255, 255, 255, 1)),
			ui.TextShadow(0, 1, 2, s.RGBA(0, 0, 0, 0.18)),
		)
	})
}

func avatarHue(id string) float64 {
	hue := 0
	for _, b := range []byte(id) {
		hue = (hue*31 + int(b)) % 360
	}
	return float64(hue)
}

func avatarLabel(name string) string {
	trimmed := []rune(name)
	if len(trimmed) == 0 {
		return "?"
	}
	first := trimmed[0]
	if first >= 'a' && first <= 'z' {
		first -= 'a' - 'A'
	}
	return string(first)
}

// hslColor converts CSS hsl(h s% l%) to sRGB.
func hslColor(h, sat, light float64) s.Color {
	c := (1 - abs(2*light-1)) * sat
	x := c * (1 - abs(mod(h/60, 2)-1))
	m := light - c/2
	var r, g, b float64
	switch {
	case h < 60:
		r, g, b = c, x, 0
	case h < 120:
		r, g, b = x, c, 0
	case h < 180:
		r, g, b = 0, c, x
	case h < 240:
		r, g, b = 0, x, c
	case h < 300:
		r, g, b = x, 0, c
	default:
		r, g, b = c, 0, x
	}
	return s.RGB(uint8((r+m)*255+0.5), uint8((g+m)*255+0.5), uint8((b+m)*255+0.5))
}

func abs(v float64) float64 {
	if v < 0 {
		return -v
	}
	return v
}

func mod(a, b float64) float64 { return a - b*float64(int(a/b)) }

// backgroundGlow paints the pink and blue radial washes behind the shell.
func backgroundGlow() {
	ui.Box().Style(
		s.Position(s.Absolute), s.Left(-120), s.Top(-220), s.Width(900), s.Height(720),
		ui.GradientFill(ui.RadialGradient{Stops: []ui.GradientStop{
			{Color: s.LightDark(s.RGBA(255, 92, 141, 0.12), s.RGBA(255, 92, 141, 0.11)), At: 0},
			{Color: s.Transparent, At: 0.55},
		}}),
	).IgnoreInput(true)
	ui.Box().Style(
		s.Position(s.Absolute), s.Right(-160), s.Top(-260), s.Width(900), s.Height(760),
		ui.GradientFill(ui.RadialGradient{Stops: []ui.GradientStop{
			{Color: s.LightDark(s.RGBA(61, 155, 255, 0.1), s.RGBA(61, 155, 255, 0.09)), At: 0},
			{Color: s.Transparent, At: 0.5},
		}}),
	).IgnoreInput(true)
}

// emptyIllustration is the dashed orbit with a gradient center the web empty
// state showed.
func emptyIllustration() ui.Element {
	return ui.Column().Style(
		s.Width(96), s.Height(96), s.Align(s.Center), s.Justify(s.Center),
	).Children(func() {
		ui.Box().Style(
			s.Position(s.Absolute), s.Left(4), s.Top(4), s.Width(88), s.Height(88),
			s.Radius(44), s.BorderWidth(1.5), s.BorderStyle(s.Dashed),
			s.BorderColor(s.LightDark(s.RGBA(255, 92, 141, 0.45), s.RGBA(255, 92, 141, 0.45))),
		).IgnoreInput(true)
		ui.Box().Style(
			s.Position(s.Absolute), s.Left(18), s.Top(18), s.Width(60), s.Height(60),
			s.Radius(30),
			ui.GradientFill(ui.ConicGradient{Stops: []ui.GradientStop{
				{Color: s.RGBA(255, 92, 141, 0.2), At: 0},
				{Color: s.RGBA(255, 157, 92, 0.2), At: 0.3},
				{Color: s.RGBA(61, 155, 255, 0.2), At: 0.6},
				{Color: s.RGBA(164, 92, 255, 0.2), At: 0.85},
				{Color: s.RGBA(255, 92, 141, 0.2), At: 1},
			}}),
		).IgnoreInput(true)
		ui.Box().Style(
			s.Position(s.Absolute), s.Left(31), s.Top(31), s.Width(34), s.Height(34),
			s.Radius(17), s.BorderWidth(4), s.BorderColor(s.Palette.Accent),
		).IgnoreInput(true)
	})
}
