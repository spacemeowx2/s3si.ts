package main

import (
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// The native UI keeps the web app's calm card look while using the desktop's
// own text, controls and accessibility. Colors are theme tokens where they
// describe a role (text, border, surface) and explicit light/dark colors where
// the design has its own tone (hero tints, status dots).
func appLightTheme() *ui.Theme {
	t := ui.LightTheme()
	t.Background = s.Hex("#f3f5f9")
	t.Surface = s.Hex("#ffffff")
	t.SurfaceHover = s.Hex("#f4f6fa")
	t.SurfacePressed = s.Hex("#e9edf4")
	t.Border = s.Hex("#dfe4ec")
	t.Text = s.Hex("#141824")
	t.TextMuted = s.Hex("#6b7383")
	t.Accent = s.Hex("#4f6ef7")
	t.AccentHover = s.Hex("#4160ea")
	t.AccentPressed = s.Hex("#3654d8")
	t.AccentText = s.Hex("#ffffff")
	t.Danger = s.Hex("#d64545")
	t.Warning = s.Hex("#c98a12")
	t.Success = s.Hex("#1f9d61")
	t.Selection = s.RGBA(79, 110, 247, 0.28)
	t.Focus = s.Hex("#4f6ef7")
	t.Scrollbar = s.Hex("#c2c9d6")
	t.Inverse = s.Hex("#1b2030")
	t.InverseText = s.Hex("#f6f7fb")
	t.Radius = 9
	t.FontSize = 14
	return t
}

func appDarkTheme() *ui.Theme {
	t := ui.DarkTheme()
	t.Background = s.Hex("#0c0e13")
	t.Surface = s.Hex("#151922")
	t.SurfaceHover = s.Hex("#1b2030")
	t.SurfacePressed = s.Hex("#232a3a")
	t.Border = s.Hex("#272d3b")
	t.Text = s.Hex("#eef1f7")
	t.TextMuted = s.Hex("#99a2b5")
	t.Accent = s.Hex("#6f8cff")
	t.AccentHover = s.Hex("#8299ff")
	t.AccentPressed = s.Hex("#5a77ef")
	t.AccentText = s.Hex("#0b0d12")
	t.Danger = s.Hex("#ff6b6b")
	t.Warning = s.Hex("#e2b33c")
	t.Success = s.Hex("#43d18b")
	t.Selection = s.RGBA(111, 140, 255, 0.32)
	t.Focus = s.Hex("#6f8cff")
	t.Scrollbar = s.Hex("#394154")
	t.Inverse = s.Hex("#eef1f7")
	t.InverseText = s.Hex("#12151d")
	t.Radius = 9
	t.FontSize = 14
	return t
}

var (
	stylePage = s.Of(
		s.Width(s.Fill), s.Height(s.Fill),
		s.Direction(s.Horizontal), s.Align(s.Stretch),
		s.Background(s.Palette.Background),
	)
	styleSidebar = s.Of(
		s.Width(292), s.Height(s.Fill), s.Padding(14), s.Gap(10),
		s.Background(s.Palette.Surface), s.BorderWidth(0, 1, 0, 0),
		s.BorderColor(s.Palette.Border),
	)
	styleMain       = s.Of(s.Grow(1), s.Height(s.Fill), s.Background(s.Palette.Background))
	styleRow        = s.Of(s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Center))
	styleRowStart   = s.Of(s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Start))
	styleColumn     = s.Of(s.Gap(10))
	styleMuted      = s.Of(s.TextColor(s.Palette.TextMuted))
	styleSmallMuted = s.Of(s.FontSize(12), s.TextColor(s.Palette.TextMuted))
	styleTiny       = s.Of(s.FontSize(11), s.TextColor(s.Palette.TextMuted))
	styleBold       = s.Of(s.FontWeight(s.Bold))
	styleH1         = s.Of(s.FontSize(22), s.FontWeight(s.Bold))
	styleH2         = s.Of(s.FontSize(20), s.FontWeight(s.Bold))
	styleH3         = s.Of(s.FontSize(15), s.FontWeight(s.Bold))
	styleCardStyle  = s.Of(
		s.Width(s.Fill), s.Padding(16), s.Gap(12),
		s.Background(s.Palette.Surface), s.Radius(12),
		s.BorderWidth(1), s.BorderColor(s.Palette.Border),
	)
	styleHero = s.Of(
		s.Width(s.Fill), s.Padding(18), s.Gap(14), s.Radius(14),
		s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		s.Direction(s.Horizontal), s.Align(s.Center), s.Justify(s.SpaceBetween),
	)
	styleChip = s.Of(
		s.Direction(s.Horizontal), s.Gap(4), s.Align(s.Center),
		s.Padding(2, 8), s.Radius(999),
		s.Background(s.Palette.SurfaceHover),
		s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		s.FontSize(12), s.TextColor(s.Palette.TextMuted),
	)
	styleChipAccent = s.Of(
		styleChip,
		s.Background(s.RGBA(79, 110, 247, 0.12)),
		s.BorderColor(s.RGBA(79, 110, 247, 0.28)),
		s.TextColor(s.Palette.Accent),
	)
	styleBadge = s.Of(
		s.Direction(s.Horizontal), s.Gap(6), s.Align(s.Center),
		s.Padding(2, 9), s.Radius(999), s.FontSize(12),
		s.Background(s.Palette.SurfaceHover),
		s.BorderWidth(1), s.BorderColor(s.Palette.Border),
	)
	styleTextButton = s.Of(
		s.Background(s.Transparent), s.Padding(2, 4), s.FontSize(13), s.AlignSelf(s.Start),
		s.TextColor(s.Palette.Accent), s.Cursor(s.CursorPointer),
		s.Hover(s.TextColor(s.Palette.AccentHover)),
	)
	styleToolbarButton = s.Of(
		s.Padding(5, 10), s.Radius(8), s.FontSize(13),
		s.Background(s.Palette.Surface), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		s.Hover(s.Background(s.Palette.SurfaceHover)),
	)
	styleFieldLabel = s.Of(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(s.Palette.TextMuted))
	styleFieldHint  = s.Of(s.FontSize(12), s.TextColor(s.Palette.TextMuted), s.Wrap(true))
	styleDivider    = s.Of(s.Height(1), s.Width(s.Fill), s.Background(s.Palette.Border))
	styleScroll     = s.Of(s.Width(s.Fill), s.Height(s.Fill), s.Overflow(s.Scroll))
	styleLogBox     = s.Of(
		s.Width(s.Fill), s.Height(320), s.Padding(10, 12), s.Gap(3),
		s.Background(s.Palette.Background), s.Radius(8),
		s.BorderWidth(1), s.BorderColor(s.Palette.Border),
	)
	styleMono     = s.Of(s.Font("monospace"), s.FontSize(12))
	styleInputRow = s.Of(s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Center), s.Width(s.Fill))
)

func toneColor(tone string) s.Color {
	switch tone {
	case "ok":
		return s.Palette.Success
	case "run":
		return s.Palette.Accent
	case "warn":
		return s.Palette.Warning
	case "error":
		return s.Palette.Danger
	default:
		return s.Palette.TextMuted
	}
}

// statusDot is the small colored circle used by profile rows, badges and the
// live health strip.
func statusDot(tone string) ui.Element {
	return ui.Box().Style(
		s.Width(8), s.Height(8), s.Radius(4), s.NoShrink(true),
		s.Background(toneColor(tone)),
	)
}

func statusDotFunc(tone func() string) ui.Element {
	return ui.Box().Style(
		s.Width(8), s.Height(8), s.Radius(4), s.NoShrink(true),
		s.Background(func() s.Color { return toneColor(tone()) }),
	)
}

func statCard[V ui.StringValue, H ui.StringValue](label string, value V, hint H, tone string) ui.Element {
	col := toneColor(tone)
	return ui.Column().Style(
		styleCardStyle,
		s.Gap(6), s.Padding(14),
		s.Background(s.Palette.Surface),
	).Children(func() {
		ui.Row().Style(styleRow).Children(func() {
			ui.Box().Style(s.Width(3), s.Height(14), s.Radius(2), s.Background(col))
			ui.Text(label).Style(styleFieldLabel)
		})
		ui.Text(value).Style(s.FontSize(20), s.FontWeight(s.Bold))
		ui.Text(hint).Style(styleFieldHint)
	})
}

func sectionHeading(title, hint string) ui.Element {
	return ui.Column().Style(s.Gap(3)).Children(func() {
		ui.Text(title).Style(styleH3)
		if hint != "" {
			ui.Text(hint).Style(styleSmallMuted)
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
	return ui.Text(label).Style(style)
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
		s.Width(30), s.Height(30), s.Padding(0), s.Radius(8),
		s.Background(s.Transparent), s.Cursor(s.CursorPointer),
		s.Hover(s.Background(s.Palette.SurfaceHover)),
	).Label(tip).Tooltip(tip).OnClick(fn).Children(func() {
		ui.Icon(ic).Style(icon16)
	})
}

func chipButton(label string, active bool, fn func()) ui.Element {
	style := styleChip
	if active {
		style = s.Of(styleChipAccent, s.FontWeight(s.Medium))
	}
	return ui.Button(label).Style(style, s.Cursor(s.CursorPointer)).OnClick(fn)
}

// avatarFor draws the profile's initial with a deterministic tint.
func avatarFor(p ProfileView) ui.Element {
	return ui.Avatar(p.Name, nil).Style(s.Width(30), s.Height(30))
}

// emptyIllustration is the decorative stack the web empty state used.
func emptyIllustration() ui.Element {
	return ui.Column().Style(
		s.Width(120), s.Height(84), s.Align(s.Center), s.Justify(s.Center), s.Gap(5),
	).Children(func() {
		ui.Box().Style(s.Width(86), s.Height(14), s.Radius(7), s.Background(s.Palette.SurfaceHover))
		ui.Box().Style(s.Width(104), s.Height(14), s.Radius(7), s.Background(s.Palette.SurfacePressed))
		ui.Box().Style(s.Width(72), s.Height(14), s.Radius(7), s.Background(s.Palette.SurfaceHover))
	})
}
