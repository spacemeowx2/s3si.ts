package main

import (
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// Exporter metadata mirrors the web UI's EXPORTERS table.
type exporterMeta struct {
	labelKey string
	hintKey  string
}

var exporterMetas = map[string]exporterMeta{
	"stat.ink":  {"exporter.statInk.label", "exporter.statInk.hint"},
	"splashcat": {"exporter.splashcat.label", "exporter.splashcat.hint"},
	"file":      {"exporter.file.label", "exporter.file.hint"},
}

var allExporters = []string{"stat.ink", "splashcat", "file"}

// SplatNet data languages the profile editor offers.
var dataLanguages = []struct{ code, label string }{
	{"zh-CN", "简体中文"},
	{"zh-TW", "繁體中文"},
	{"ja-JP", "日本語"},
	{"en-US", "English"},
	{"ko-KR", "한국어"},
}

func dataLanguageLabel(code string) string {
	for _, l := range dataLanguages {
		if l.code == code {
			return l.label
		}
	}
	return "简体中文"
}

func dataLanguageCode(label string) string {
	for _, l := range dataLanguages {
		if l.label == label {
			return l.code
		}
	}
	return "zh-CN"
}

func (a *AppUI) profileWorkspace(p ProfileView) {
	id := p.ID
	ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill)).Children(func() {
		ui.Column().Style(s.Width(s.Fill), s.NoShrink(true)).Children(func() {
			a.profileHead(id)
			a.profileTabs(id)
		})
		ui.Dynamic(func() {
			switch a.tab.Get() {
			case tabSettings:
				a.profileSettings(p)
			case tabLogs:
				a.logsPane(id)
			default:
				a.overview(id)
			}
		})
	})
}

func (a *AppUI) profileHead(id string) {
	p, _ := a.profilePeek(id)
	ui.Row().Style(
		s.Width(s.Fill), s.Padding(22, 28, 14, 28),
		s.Direction(s.Horizontal), s.Align(s.Start), s.Gap(18),
		s.Justify(s.SpaceBetween), s.Wrap(true),
	).Children(func() {
		ui.Row().Style(s.Direction(s.Horizontal), s.Align(s.Center), s.Gap(14)).Children(func() {
			headerAvatar(p)
			ui.Column().Style(s.Gap(3)).Children(func() {
				ui.Row().Style(styleRow).Children(func() {
					ui.Text(func() string { return a.currentName(id) }).Style(styleH2)
					a.statusBadge(id)
				})
				ui.Text(func() string { return a.profileSummary(id) }).Style(
					s.FontSize(12.5), s.TextColor(s.Palette.TextMuted),
				)
			})
		})

		ui.Row().Style(s.Direction(s.Horizontal), s.Gap(7), s.Wrap(true), s.Align(s.Center)).Children(func() {
			ui.Button("").Label(func() string {
				p, _ := a.profileLive(id)
				if p.HasGToken {
					return T(a.lang, "profile.relogin", nil)
				}
				return T(a.lang, "profile.loginNintendo", nil)
			}).Style(styleButton).Disabled(func() bool {
				p, _ := a.profileLive(id)
				return p.Running
			}).OnClick(func() {
				if p, ok := a.profileLive(id); ok {
					a.startLogin(p)
				}
			}).Children(func() {
				ui.Icon(iconLogin).Style(icon15)
				ui.Text(func() string {
					p, _ := a.profileLive(id)
					if p.HasGToken {
						return T(a.lang, "profile.relogin", nil)
					}
					return T(a.lang, "profile.loginNintendo", nil)
				})
			})
			ui.Button("").Label(func() string { return T(a.lang, "profile.splatnet", nil) }).Style(styleButton).Disabled(func() bool {
				p, _ := a.profileLive(id)
				return !p.HasGToken
			}).Tooltip(func() string {
				p, _ := a.profileLive(id)
				if p.HasGToken {
					return T(a.lang, "profile.openSplatnetTitle", nil)
				}
				return T(a.lang, "profile.loginFirstTitle", nil)
			}).OnClick(func() {
				a.runProfileAction(func() error { return a.svc.OpenSplatnet(id) }, "")
			}).Children(func() {
				ui.Icon(iconExternal).Style(icon15)
				ui.Text(T(a.lang, "profile.splatnet", nil))
			})
			ui.Button("").Label(func() string {
				p, _ := a.profileLive(id)
				if p.Running {
					return T(a.lang, "profile.cancelUpload", nil)
				}
				return T(a.lang, "profile.uploadNow", nil)
			}).Style(styleButton).Disabled(func() bool {
				p, _ := a.profileLive(id)
				return !p.Running && p.SetupError != ""
			}).Tooltip(func() string {
				p, _ := a.profileLive(id)
				return TB(a.lang, p.SetupError)
			}).Style(s.Dynamic(func() s.Attr {
				p, _ := a.profileLive(id)
				if p.Running {
					return s.Of(s.Background(s.Palette.Danger), s.TextColor(s.Palette.AccentText))
				}
				return s.Of(s.Background(s.Palette.Accent), s.TextColor(s.Palette.AccentText))
			})).OnClick(func() {
				p, _ := a.profileLive(id)
				if p.Running {
					a.runProfileAction(func() error { return a.svc.CancelRun(id) }, T(a.lang, "profile.canceledToast", nil))
				} else {
					a.runProfileAction(func() error { return a.svc.RunNow(id) }, "")
				}
			}).Children(func() {
				p, _ := a.profileLive(id)
				ic := iconUpload
				if p.Running {
					ic = iconX
				}
				ui.Icon(ic).Style(icon15)
				ui.Text(func() string {
					p, _ := a.profileLive(id)
					if p.Running {
						return T(a.lang, "profile.cancelUpload", nil)
					}
					return T(a.lang, "profile.uploadNow", nil)
				})
			})
			iconButton(T(a.lang, "profile.deleteTitle", nil), iconTrash, func() {
				if p, ok := a.profileLive(id); ok {
					a.deleteFor = &p
					a.deleteOpen.Set(true)
				}
			})
		})
	})
}

func (a *AppUI) currentName(id string) string {
	if p, ok := a.profileLive(id); ok {
		return p.Name
	}
	return ""
}

func (a *AppUI) profileSummary(id string) string {
	p, ok := a.profileLive(id)
	if !ok {
		return ""
	}
	parts := make([]string, 0, len(p.Exporters))
	for _, e := range p.Exporters {
		if meta, ok := exporterMetas[e]; ok {
			parts = append(parts, T(a.lang, meta.labelKey, nil))
		} else {
			parts = append(parts, e)
		}
	}
	exporters := strings.Join(parts, " / ")
	if exporters == "" {
		exporters = T(a.lang, "profile.noExporters", nil)
	}
	return T(a.lang, "profile.everyInterval", map[string]any{"count": p.IntervalMinutes}) + " · " + exporters
}

func (a *AppUI) profileStatusOf(id string) profileStatusInfo {
	if p, ok := a.profileLive(id); ok {
		return a.profileStatus(p)
	}
	return profileStatusInfo{Tone: "idle", Label: "", Detail: ""}
}

func (a *AppUI) statusBadge(id string) ui.Element {
	return ui.Row().Style(styleBadge, s.Dynamic(func() s.Attr {
		tone := a.profileStatusOf(id).Tone
		return s.Of(
			s.Background(toneSoft(tone)),
			s.TextColor(toneColor(tone)),
		)
	})).Children(func() {
		statusDotFunc(func() string { return a.profileStatusOf(id).Tone })
		ui.Text(func() string { return a.profileStatusOf(id).Label }).Style(s.FontSize(11), s.FontWeight(s.Semibold))
	})
}

func (a *AppUI) profileTabs(id string) {
	ui.Row().Style(
		s.Width(s.Fill), s.Padding(0, 28), s.Direction(s.Horizontal), s.Gap(2),
		s.BorderWidth(0, 0, 1, 0), s.BorderColor(s.Palette.Border),
	).Children(func() {
		a.tabButton(id, tabOverview, T(a.lang, "tabs.overview", nil), nil)
		a.tabButton(id, tabSettings, T(a.lang, "tabs.settings", nil), nil)
		a.tabButton(id, tabLogs, T(a.lang, "tabs.logs", nil), func() int {
			if a.logProfile != id {
				return 0
			}
			return len(a.logs.Get())
		})
	})
}

func (a *AppUI) tabButton(id, tab, label string, count func() int) {
	ui.Button("").Style(
		s.Padding(10, 12, 11, 12), s.Background(s.Transparent), s.Cursor(s.CursorPointer),
		s.BorderWidth(0, 0, 2, 0), s.BorderColor(s.Transparent),
		s.FontSize(13), s.FontWeight(s.Semibold),
		s.Dynamic(func() s.Attr {
			if a.tab.Get() == tab {
				return s.Of(s.BorderColor(s.Palette.Accent), s.TextColor(s.Palette.Text))
			}
			return s.Of(s.TextColor(s.Palette.TextMuted))
		}),
		s.Hover(s.TextColor(s.Palette.Text)),
	).OnClick(func() {
		a.tab.Set(tab)
	}).Children(func() {
		ui.Text(label)
		if count != nil {
			ui.Text(func() string {
				return intString(count())
			}).Hidden(func() bool { return count() == 0 }).Style(
				s.Height(17), s.FontSize(10.5), s.FontWeight(s.Semibold), s.Padding(0, 6), s.Radius(999),
				s.Background(s.Palette.SurfacePressed), s.TextColor(dimText()),
			)
		}
	})
}

// ------------------------------------------------------------------ overview

func (a *AppUI) overview(id string) {
	ui.ScrollView().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
		ui.Column().Style(s.Padding(20, 28, 32, 28), s.Gap(16)).Children(func() {
			a.statusHero(id)
			ui.Show(func() bool {
				p, ok := a.profileLive(id)
				return ok && a.quickSetupVisible(p)
			}, func() { a.quickSetupCard(id) })
			a.statGrid(id)
			ui.Show(func() bool {
				p, _ := a.profileLive(id)
				return p.LastError != ""
			}, func() { a.errorCard(id) })
			a.overviewGrid(id)
		})
	})
}

func (a *AppUI) statusHero(id string) {
	ui.Row().Style(styleHero).Children(func() {
		ui.Box().Style(
			s.Position(s.Absolute), s.Top(-110), s.Right(-40), s.Width(280), s.Height(280), s.Radius(140),
			s.Dynamic(func() s.Attr {
				return ui.GradientFill(ui.RadialGradient{Stops: []ui.GradientStop{
					{Color: toneSoft(a.profileStatusOf(id).Tone), At: 0},
					{Color: s.Transparent, At: 1},
				}})
			}),
		).IgnoreInput(true)
		ui.Column().Style(s.Gap(0), s.Grow(1), s.MaxWidth(620)).Children(func() {
			ui.Row().Style(s.Direction(s.Horizontal), s.Gap(7), s.Align(s.Center)).Children(func() {
				statusDotFunc(func() string { return a.profileStatusOf(id).Tone })
				ui.Text(func() string { return a.profileStatusOf(id).Label }).Style(
					s.FontSize(11), s.FontWeight(s.Semibold), s.LetterSpacing(0.8),
					s.TextColor(s.Palette.TextMuted),
				)
			})
			ui.Text(func() string { return a.profileStatusOf(id).Detail }).Style(
				s.FontSize(17), s.FontWeight(s.Semibold), s.LineHeight(1.5),
				s.LetterSpacing(-0.1), s.Wrap(true), s.MarginTop(8),
			)
			ui.Row().Style(s.Direction(s.Horizontal), s.Gap(7), s.Wrap(true), s.MarginTop(16)).Children(func() {
				ui.Button("").Label(func() string {
					if a.profileStatusOf(id).Tone == "run" {
						return T(a.lang, "profile.cancelUpload", nil)
					}
					return T(a.lang, "overview.uploadNow", nil)
				}).Style(s.Dynamic(func() s.Attr {
					if a.profileStatusOf(id).Tone == "run" {
						return styleDangerButton
					}
					return stylePrimaryButton
				})).Disabled(func() bool {
					p, _ := a.profileLive(id)
					return !p.Running && p.SetupError != ""
				}).Tooltip(func() string {
					p, _ := a.profileLive(id)
					return TB(a.lang, p.SetupError)
				}).OnClick(func() {
					p, _ := a.profileLive(id)
					if p.Running {
						a.runProfileAction(func() error { return a.svc.CancelRun(id) }, T(a.lang, "profile.canceledToast", nil))
					} else {
						a.runProfileAction(func() error { return a.svc.RunNow(id) }, "")
					}
				}).Children(func() {
					if a.profileStatusOf(id).Tone == "run" {
						ui.Icon(iconX).Style(icon15)
					} else {
						ui.Icon(iconUpload).Style(icon15)
					}
					ui.Text(func() string {
						if a.profileStatusOf(id).Tone == "run" {
							return T(a.lang, "profile.cancelUpload", nil)
						}
						return T(a.lang, "overview.uploadNow", nil)
					})
				})
				ui.Button("").Label(func() string {
					p, _ := a.profileLive(id)
					if p.Enabled {
						return T(a.lang, "overview.pauseAuto", nil)
					}
					return T(a.lang, "overview.resumeAuto", nil)
				}).Style(styleButton).OnClick(func() {
					p, _ := a.profileLive(id)
					success := T(a.lang, "nav.pausedToast", nil)
					if !p.Enabled {
						success = T(a.lang, "nav.resumedToast", nil)
					}
					a.runProfileAction(func() error { return a.svc.SetEnabled(id, !p.Enabled) }, success)
				}).Children(func() {
					p, _ := a.profileLive(id)
					if p.Enabled {
						ui.Icon(iconPause).Style(icon15)
					} else {
						ui.Icon(iconPlay).Style(icon15)
					}
					ui.Text(func() string {
						p, _ := a.profileLive(id)
						if p.Enabled {
							return T(a.lang, "overview.pauseAuto", nil)
						}
						return T(a.lang, "overview.resumeAuto", nil)
					})
				})
			})
		})
		ui.Column().Style(s.Width(92), s.Height(92), s.NoShrink(true)).Children(func() {
			ui.Box().Style(
				s.Position(s.Absolute), s.Left(4), s.Top(4), s.Width(84), s.Height(84),
				s.Radius(42), s.BorderWidth(1), s.BorderStyle(s.Dashed), s.BorderColor(s.Palette.BorderStrong),
			).IgnoreInput(true)
			ui.Box().Style(
				s.Position(s.Absolute), s.Left(22), s.Top(22), s.Width(48), s.Height(48),
				s.Radius(24), s.Align(s.Center), s.Justify(s.Center),
				ui.GradientFill(ui.ConicGradient{Stops: []ui.GradientStop{
					{Color: s.RGBA(255, 92, 141, 0.95), At: 0},
					{Color: s.RGBA(255, 157, 92, 0.95), At: 0.28},
					{Color: s.RGBA(61, 155, 255, 0.95), At: 0.56},
					{Color: s.RGBA(164, 92, 255, 0.95), At: 0.84},
					{Color: s.RGBA(255, 92, 141, 0.95), At: 1},
				}}),
			).IgnoreInput(true).Children(func() {
				ui.Box().Style(s.Width(22), s.Height(22), s.Radius(11), s.Background(s.Palette.Surface))
			})
		})
	})
}

func (a *AppUI) statGrid(id string) {
	ui.Row().Style(s.Width(s.Fill), s.Gap(12), s.Wrap(true)).Children(func() {
		wrapStat(func() {
			statCard(T(a.lang, "overview.stat.lastSuccess", nil),
				func() string {
					p, _ := a.profileLive(id)
					if p.LastSuccessAt == "" {
						return "—"
					}
					return fmtRelative(a.lang, p.LastSuccessAt, time.UnixMilli(a.now.Get()))
				},
				func() string {
					p, _ := a.profileLive(id)
					if p.LastSuccessAt == "" {
						return T(a.lang, "overview.stat.lastSuccessNone", nil)
					}
					return fmtDateTime(a.lang, p.LastSuccessAt)
				}, "ok")
		})
		wrapStat(func() {
			statCard(T(a.lang, "overview.stat.nextRun", nil),
				func() string { return a.nextRunText(id) },
				func() string {
					p, _ := a.profileLive(id)
					if p.SetupError != "" {
						return TB(a.lang, p.SetupError)
					}
					if !p.Enabled {
						return T(a.lang, "overview.stat.nextResume", nil)
					}
					if p.NextRunAt == "" {
						return T(a.lang, "overview.stat.nextScheduler", nil)
					}
					return fmtDateTime(a.lang, p.NextRunAt)
				}, "info")
		})
		wrapStat(func() {
			statCard(T(a.lang, "overview.stat.lastUploaded", nil),
				func() string {
					p, _ := a.profileLive(id)
					if p.LastUploaded <= 0 {
						return "—"
					}
					return TP(a.lang, "overview.uploadedCount", p.LastUploaded, nil)
				},
				func() string {
					p, _ := a.profileLive(id)
					if p.LastUploaded <= 0 {
						return T(a.lang, "overview.stat.lastUploadedNone", nil)
					}
					return T(a.lang, "overview.stat.lastUploadedHint", nil)
				}, "info")
		})
		wrapStat(func() {
			statCard(T(a.lang, "overview.stat.interval", nil),
				func() string {
					p, _ := a.profileLive(id)
					return intString(p.IntervalMinutes) + " " + T(a.lang, "settings.minutesUnit", nil)
				},
				func() string {
					p, _ := a.profileLive(id)
					if p.Enabled {
						return T(a.lang, "overview.stat.intervalAuto", nil)
					}
					return T(a.lang, "overview.stat.intervalManual", nil)
				}, "ok")
		})
	})
}

func wrapStat(fn func()) {
	ui.Box().Style(s.Grow(1), s.Basis(120)).Children(fn)
}

func (a *AppUI) nextRunText(id string) string {
	p, _ := a.profileLive(id)
	switch {
	case !p.Enabled:
		return T(a.lang, "overview.nextStatusPaused", nil)
	case p.SetupError != "":
		return T(a.lang, "overview.nextStatusSetup", nil)
	}
	next, ok := parseTime(p.NextRunAt)
	if !ok {
		return T(a.lang, "overview.nextStatusWait", nil)
	}
	return fmtDuration(a.lang, next.Sub(time.UnixMilli(a.now.Get())).Seconds())
}

func (a *AppUI) errorCard(id string) {
	p, _ := a.profilePeek(id)
	card(func() {
		ui.Row().Style(styleRow).Children(func() {
			ui.Icon(iconAlert).Style(icon18, s.TextColor(s.Palette.Danger))
			ui.Text(T(a.lang, "overview.lastErrorTitle", nil)).Style(styleBold)
		})
		ui.Text(TB(a.lang, p.LastError)).Style(styleSmallMuted)
		ui.Button(T(a.lang, "overview.viewLogs", nil)).Style(styleToolbarButton).OnClick(func() {
			a.tab.Set(tabLogs)
		})
	})
}

func (a *AppUI) overviewGrid(id string) {
	ui.Row().Style(s.Width(s.Fill), s.Gap(14), s.Align(s.Start), s.Wrap(true)).Children(func() {
		ui.Box().Style(s.Grow(1.15), s.Basis(300)).Children(func() { a.infoCard(id) })
		ui.Box().Style(s.Grow(0.85), s.Basis(260)).Children(func() { a.recentCard(id) })
	})
}

func (a *AppUI) infoCard(id string) {
	ui.Column().Style(styleCardStyle).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
			ui.Text(T(a.lang, "overview.accountExport", nil)).Style(styleH3)
			textButton(func() string {
				p, _ := a.profileLive(id)
				if p.HasGToken {
					return T(a.lang, "profile.relogin", nil)
				}
				return T(a.lang, "overview.goLogin", nil)
			}(), func() {
				if p, ok := a.profileLive(id); ok {
					a.startLogin(p)
				}
			})
		})
		infoRow(T(a.lang, "overview.nintendoLogin", nil), func() {
			p, _ := a.profileLive(id)
			if p.HasSessionToken {
				chipOK(T(a.lang, "overview.sessionSaved", nil))
			} else {
				chip(T(a.lang, "overview.notLoggedIn", nil), false)
			}
			if p.HasGToken {
				chipOK(T(a.lang, "overview.splatnetOnline", nil))
			} else {
				chip(T(a.lang, "overview.missingSplatnetToken", nil), false)
			}
		})
		infoRow(T(a.lang, "overview.exportTargets", nil), func() {
			p, _ := a.profileLive(id)
			if len(p.Exporters) == 0 {
				chip(T(a.lang, "overview.notFilled", nil), false)
			}
			for _, e := range p.Exporters {
				if meta, ok := exporterMetas[e]; ok {
					chip(T(a.lang, meta.labelKey, nil), true)
				} else {
					chip(e, true)
				}
			}
		})
		infoRow(T(a.lang, "overview.statInkKey", nil), func() {
			p, _ := a.profileLive(id)
			text := T(a.lang, "overview.notFilled", nil)
			if p.StatInkApiKey != "" {
				text = maskKey(a.lang, p.StatInkApiKey)
			} else if p.TokenFile != "" {
				text = T(a.lang, "overview.externalTokenFile", nil)
			}
			ui.Text(text).Style(styleSmallMuted)
		})
		ui.Collapsible(T(a.lang, "overview.techDetails", nil), ui.NewSignal(false), func() {
			infoRow(T(a.lang, "overview.nxapiConsentLabel", nil), func() {
				p, _ := a.profileLive(id)
				if p.NxapiConsent {
					chipMuted(T(a.lang, "overview.nxapiConsent", nil))
				} else {
					chip(T(a.lang, "overview.notFilled", nil), false)
				}
			})
			infoRow(T(a.lang, "overview.dataDir", nil), func() {
				p, _ := a.profileLive(id)
				textButton(T(a.lang, "overview.open", nil), func() {
					a.runProfileAction(func() error { return a.svc.OpenProfileDir(id) }, "")
				})
				ui.Text(p.ProfilePath).Style(styleMono, s.TextColor(s.Palette.TextMuted))
			})
		})
		ui.Row().Style(styleRow).Children(func() {
			ui.Button("").Label(T(a.lang, "overview.openSplatnet", nil)).Style(styleToolbarButton).Disabled(func() bool {
				p, _ := a.profileLive(id)
				return !p.HasGToken
			}).OnClick(func() {
				a.runProfileAction(func() error { return a.svc.OpenSplatnet(id) }, "")
			}).Children(func() {
				ui.Icon(iconExternal).Style(icon15)
				ui.Text(T(a.lang, "overview.openSplatnet", nil))
			})
		})
	})
}

func infoRow(label string, fn func()) {
	ui.Row().Style(
		s.Width(s.Fill), s.Padding(12, 0), s.Direction(s.Horizontal),
		s.Gap(16), s.Align(s.Start),
		s.BorderWidth(0, 0, 1, 0), s.BorderColor(s.Palette.Border),
	).Children(func() {
		ui.Text(label).Style(
			s.Width(104), s.NoShrink(true), s.PaddingTop(2),
			s.FontSize(12), s.TextColor(dimText()), s.Wrap(true),
		)
		ui.Row().Style(s.Direction(s.Horizontal), s.Gap(6), s.Wrap(true), s.Align(s.Center), s.Grow(1)).Children(fn)
	})
}

func (a *AppUI) recentCard(id string) {
	ui.Column().Style(styleCardStyle).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
			ui.Text(T(a.lang, "overview.recentRuns", nil)).Style(styleH3)
			textButton(T(a.lang, "overview.allLogs", nil), func() { a.tab.Set(tabLogs) })
		})
		ui.Show(func() bool { return len(a.logs.Get()) == 0 }, func() {
			ui.Row().Style(styleRow, s.Padding(8, 0)).Children(func() {
				ui.Icon(iconTerminal).Style(icon18, s.TextColor(s.Palette.TextMuted))
				ui.Text(T(a.lang, "overview.noRuns", nil)).Style(styleSmallMuted)
			})
		})
		ui.Column().Style(s.Gap(7), s.MarginTop(14)).Children(func() {
			ui.For(func() []LogEntry {
				ls := a.logs.Get()
				if len(ls) > 7 {
					ls = ls[len(ls)-7:]
				}
				return ls
			}, logKey, func(entry LogEntry) {
				ui.Row().Style(s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Start)).Children(func() {
					ui.Text(fmtClock(a.lang, entry.At)).Style(
						s.Width(38), s.NoShrink(true), s.Font("monospace"), s.FontSize(10), s.TextColor(dimText()),
					)
					ui.Text(TB(a.lang, entry.Text)).Style(recentLogTextStyle(entry), s.Grow(1))
				})
			})
		})
	})
}

func logKey(e LogEntry) string { return e.At + "|" + e.Stream + "|" + e.Text }

func recentLogTextStyle(e LogEntry) s.Attr {
	base := s.Of(s.Font("monospace"), s.FontSize(11), s.NoWrap(true), s.Ellipsis("…"))
	switch e.Stream {
	case "stderr", "err", "error":
		return s.Of(base, s.TextColor(s.Palette.Danger))
	case "run":
		return s.Of(base, s.TextColor(accentInk()))
	default:
		return s.Of(base, s.TextColor(s.Palette.TextMuted))
	}
}

func logTextStyle(e LogEntry) s.Attr {
	base := s.Of(s.Font("monospace"), s.FontSize(11.5), s.Wrap(true), s.LineHeight(1.65), s.TextColor(s.Palette.TextMuted))
	switch e.Stream {
	case "stderr", "err", "error":
		return s.Of(base, s.TextColor(s.Palette.Danger))
	case "run":
		return s.Of(base, s.TextColor(accentInk()))
	default:
		return base
	}
}

// ------------------------------------------------------------------ quick setup

func (a *AppUI) quickSetupCard(id string) {
	key := ui.NewSignal("")
	saving := ui.NewSignal(false)
	ui.DynamicOn(func() string {
		p, _ := a.profileLive(id)
		state := ""
		if p.HasGToken {
			state += "1"
		}
		state += "|" + p.SetupError + "|"
		if p.Running {
			state += "1"
		}
		return state
	}, func(string) {
		ui.Column().Style(
			styleCardStyle, s.Padding(18, 20),
			s.BorderColor(accentSoft()),
			ui.GradientFill(ui.LinearGradient{From: s.RGBA(255, 92, 141, 0.06), To: s.Transparent, Angle: 135}),
		).Children(func() {
			ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start), s.Justify(s.SpaceBetween), s.Gap(12)).Children(func() {
				ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
					ui.Text(T(a.lang, "quickSetup.title", nil)).Style(styleH3)
					ui.Text(T(a.lang, "quickSetup.subtitle", nil)).Style(styleSmallMuted)
				})
				ui.Button(T(a.lang, "quickSetup.skip", nil)).Style(styleSmallGhost).OnClick(func() {
					a.dismissQuickSetup(id)
				})
			})
			quickStep(func() bool {
				p, _ := a.profileLive(id)
				return p.HasGToken
			}, "1", T(a.lang, "quickSetup.step1", nil), func() {
				p, _ := a.profileLive(id)
				if p.HasGToken {
					ui.Text(T(a.lang, "quickSetup.step1Done", nil)).Style(styleSmallMuted)
					return
				}
				ui.Text(T(a.lang, "quickSetup.step1Hint", nil)).Style(styleSmallMuted)
				appPrimary("").Label(T(a.lang, "quickSetup.loginFirst", nil)).Style(s.AlignSelf(s.Start)).OnClick(func() {
					if p, ok := a.profileLive(id); ok {
						a.startLogin(p)
					}
				}).Children(func() {
					ui.Icon(iconLogin).Style(icon15)
					ui.Text(T(a.lang, "quickSetup.loginFirst", nil))
				})
			})
			quickStep(func() bool {
				p, _ := a.profileLive(id)
				return p.SetupError == ""
			}, "2", T(a.lang, "quickSetup.step2", nil), func() {
				p, _ := a.profileLive(id)
				if p.SetupError == "" {
					ui.Text(T(a.lang, "quickSetup.step2Done", nil)).Style(styleSmallMuted)
					return
				}
				ui.Text(T(a.lang, "quickSetup.step2Hint", nil)).Style(styleSmallMuted)
				ui.Row().Style(styleInputRow).Children(func() {
					ui.TextInput(key).Password(true).Placeholder(T(a.lang, "quickSetup.keyPlaceholder", nil)).Label(T(a.lang, "quickSetup.step2", nil)).Style(s.Grow(1))
					appPrimary(T(a.lang, "quickSetup.save", nil)).Disabled(saving).OnClick(func() {
						value := strings.TrimSpace(key.Peek())
						if value == "" {
							a.toast("error", T(a.lang, "quickSetup.keyRequired", nil), "")
							return
						}
						saving.Set(true)
						go func() {
							_, err := a.svc.SaveProfile(quickSetupInput(p, value))
							a.post(func() {
								saving.Set(false)
								if err != nil {
									a.report(err)
									return
								}
								key.Set("")
								a.toast("success", T(a.lang, "quickSetup.keySaved", nil), "")
							})
						}()
					})
					textButton(T(a.lang, "quickSetup.getKey", nil), func() {
						go func() {
							if err := a.svc.OpenURL("https://stat.ink/profile"); err != nil {
								a.post(func() { a.report(err) })
							}
						}()
					})
				})
				ui.Text(TB(a.lang, p.SetupError)).Style(s.FontSize(12), s.TextColor(s.Palette.Warning))
			})
			quickStep(func() bool {
				p, _ := a.profileLive(id)
				return p.HasGToken && p.SetupError == ""
			}, "3", T(a.lang, "quickSetup.step3", nil), func() {
				p, _ := a.profileLive(id)
				ready := p.HasGToken && p.SetupError == ""
				switch {
				case p.Running:
					ui.Text(T(a.lang, "quickSetup.step3Running", nil)).Style(styleSmallMuted)
				case ready:
					ui.Text(T(a.lang, "quickSetup.step3Ready", nil)).Style(styleSmallMuted)
				default:
					ui.Text(T(a.lang, "quickSetup.step3Blocked", nil)).Style(styleSmallMuted)
				}
				appPrimary(T(a.lang, "overview.uploadNow", nil)).Style(s.AlignSelf(s.Start)).Disabled(func() bool { return !ready || p.Running }).OnClick(func() {
					a.runProfileAction(func() error { return a.svc.RunNow(id) }, "")
				})
			})
		})
	})
}

func quickStep(done func() bool, index, title string, body func()) {
	ui.Row().Style(
		s.Direction(s.Horizontal), s.Gap(12), s.Align(s.Start), s.Padding(12, 14),
		s.Radius(12), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		s.Dynamic(func() s.Attr {
			if done() {
				return s.Of(
					s.Background(s.LightDark(s.RGBA(22, 167, 101, 0.05), s.RGBA(57, 201, 138, 0.06))),
					s.BorderColor(s.LightDark(s.RGBA(22, 167, 101, 0.3), s.RGBA(57, 201, 138, 0.3))),
				)
			}
			return s.Background(s.Palette.SurfaceHover)
		}),
	).Children(func() {
		ui.Box().Style(
			s.Width(24), s.Height(24), s.Radius(12), s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true),
			s.Dynamic(func() s.Attr {
				if done() {
					return s.Background(s.Palette.Success)
				}
				return s.Background(s.Palette.SurfacePressed)
			}),
		).Children(func() {
			if done() {
				ui.Icon(iconCheck).Style(icon14, s.TextColor(s.Palette.AccentText))
			} else {
				ui.Text(index).Style(s.FontSize(12), s.FontWeight(s.Bold), s.TextColor(s.Palette.TextMuted))
			}
		})
		ui.Column().Style(s.Gap(4), s.Grow(1)).Children(func() {
			ui.Text(title).Style(s.FontSize(12.5), s.FontWeight(s.Semibold))
			body()
		})
	})
}

func quickSetupInput(p ProfileView, key string) ProfileInput {
	exporters := p.Exporters
	if len(exporters) == 0 {
		exporters = []string{"stat.ink"}
	}
	return ProfileInput{
		ID:              p.ID,
		Name:            p.Name,
		Enabled:         p.Enabled,
		IntervalMinutes: p.IntervalMinutes,
		Exporters:       append([]string(nil), exporters...),
		UserLang:        defaultString(p.UserLang, "zh-CN"),
		NxapiClientId:   p.NxapiClientId,
		StatInkApiKey:   key,
		SplashcatApiKey: p.SplashcatApiKey,
		TokenFile:       p.TokenFile,
		FileExportPath:  p.FileExportPath,
		CacheDir:        p.CacheDir,
	}
}

func defaultString(v, fallback string) string {
	if strings.TrimSpace(v) == "" {
		return fallback
	}
	return v
}

// ------------------------------------------------------------------ settings

func (a *AppUI) profileSettings(p ProfileView) {
	name := ui.NewSignal(p.Name)
	interval := ui.NewSignal(intString(p.IntervalMinutes))
	enabled := ui.NewSignal(p.Enabled)
	langLabel := ui.NewSignal(dataLanguageLabel(defaultString(p.UserLang, "zh-CN")))
	statInk := ui.NewSignal(containsString(p.Exporters, "stat.ink"))
	splashcat := ui.NewSignal(containsString(p.Exporters, "splashcat"))
	fileExport := ui.NewSignal(containsString(p.Exporters, "file"))
	statKey := ui.NewSignal(p.StatInkApiKey)
	splashKey := ui.NewSignal(p.SplashcatApiKey)
	showKeys := ui.NewSignal(false)
	tokenFile := ui.NewSignal(p.TokenFile)
	filePath := ui.NewSignal(p.FileExportPath)
	cacheDir := ui.NewSignal(p.CacheDir)
	nxapiClient := ui.NewSignal(p.NxapiClientId)
	busy := ui.NewSignal(false)
	advanced := ui.NewSignal(false)

	ui.ScrollView().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
		ui.Column().Style(s.Padding(20, 28, 32, 28), s.Gap(16)).Children(func() {
			ui.Show(func() bool {
				cur, _ := a.profileLive(p.ID)
				return cur.Running
			}, func() {
				ui.Row().Style(
					s.Width(s.Fill), s.Padding(11, 14), s.Radius(12), s.Gap(9), s.Align(s.Start),
					s.Background(s.LightDark(s.RGBA(61, 155, 255, 0.07), s.RGBA(61, 155, 255, 0.1))),
					s.BorderWidth(1), s.BorderColor(s.LightDark(s.RGBA(61, 155, 255, 0.32), s.RGBA(61, 155, 255, 0.32))),
				).Children(func() {
					ui.Icon(iconInfo).Style(icon16, s.TextColor(s.LightDark(s.Hex("#3d9bff"), s.Hex("#5aaeff"))))
					ui.Text(T(a.lang, "settings.runningBanner", nil)).Style(
						s.FontSize(12), s.TextColor(s.Palette.TextMuted), s.Wrap(true), s.LineHeight(1.55),
					)
				})
			})

			cardTitled(T(a.lang, "settings.basic", nil), "", func() {
				ui.Row().Style(s.Width(s.Fill), s.Gap(14), s.Wrap(true)).Children(func() {
					formField(T(a.lang, "settings.name", nil), 0, func() {
						ui.TextInput(name).Placeholder(T(a.lang, "settings.namePlaceholder", nil)).MaxLength(60)
					})
					formField(T(a.lang, "settings.uploadInterval", nil), 0, func() {
						ui.Row().Style(styleInputRow).Children(func() {
							ui.TextInput(interval).Style(s.Width(120))
							ui.Text(T(a.lang, "settings.minutesUnit", nil)).Style(styleSmallMuted, s.NoWrap(true))
						})
					})
					formField(T(a.lang, "settings.autoUpload", nil), 0, func() {
						ui.Switch(enabled, "").Label(T(a.lang, "settings.autoUpload", nil))
						ui.Text(func() string {
							if enabled.Get() {
								return T(a.lang, "settings.autoUploadOn", nil)
							}
							return T(a.lang, "settings.autoUploadOff", nil)
						}).Style(styleSmallMuted)
					})
					formField(T(a.lang, "settings.splatnetLanguage", nil), 0, func() {
						labels := make([]string, len(dataLanguages))
						for i, l := range dataLanguages {
							labels[i] = l.label
						}
						ui.Select(langLabel, labels).Disabled(func() bool { return splashcat.Get() })
						if splashcat.Peek() {
							ui.Text(T(a.lang, "settings.splashcatLanguageNote", nil)).Style(styleSmallMuted)
						}
					})
				})
			})

			cardTitled(T(a.lang, "settings.exportTargets", nil), T(a.lang, "settings.exportTargetsHint", nil), func() {
				ui.Row().Style(s.Width(s.Fill), s.Gap(10), s.Wrap(true)).Children(func() {
					a.exporterCard(statInk, "stat.ink", func() {})
					a.exporterCard(splashcat, "splashcat", func() {
						if splashcat.Peek() {
							langLabel.Set("English")
						}
					})
					a.exporterCard(fileExport, "file", func() {})
				})
				ui.Row().Style(s.Width(s.Fill), s.Gap(12), s.Wrap(true)).Children(func() {
					formField(T(a.lang, "exporter.statInk.label", nil)+" API Key", 0, func() {
						ui.Row().Style(styleInputRow).Children(func() {
							ui.TextInput(statKey).Password(func() bool { return !showKeys.Get() }).Placeholder(T(a.lang, "settings.statInkKeyPlaceholder", nil)).Style(s.Grow(1))
							textButton(T(a.lang, "settings.getKey", nil), func() {
								go func() {
									if err := a.svc.OpenURL("https://stat.ink/profile"); err != nil {
										a.post(func() { a.report(err) })
									}
								}()
							})
						})
					})
					formField(T(a.lang, "exporter.splashcat.label", nil)+" API Key", 0, func() {
						ui.Row().Style(styleInputRow).Children(func() {
							ui.TextInput(splashKey).Password(func() bool { return !showKeys.Get() }).Placeholder(T(a.lang, "settings.splashcatKeyPlaceholder", nil)).Style(s.Grow(1))
							textButton(T(a.lang, "settings.getKey", nil), func() {
								go func() {
									if err := a.svc.OpenURL("https://splashcat.ink/users/settings/"); err != nil {
										a.post(func() { a.report(err) })
									}
								}()
							})
						})
					})
				})
				ui.Checkbox(showKeys, T(a.lang, "settings.showKeys", nil))
			})

			ui.Collapsible(T(a.lang, "settings.advanced", nil), advanced, func() {
				ui.Column().Style(styleCardStyle).Children(func() {
					ui.Row().Style(s.Width(s.Fill), s.Gap(12), s.Wrap(true)).Children(func() {
						formField(T(a.lang, "settings.tokenFile", nil), 260, func() {
							ui.TextInput(tokenFile).Placeholder(T(a.lang, "settings.tokenFilePlaceholder", nil))
							ui.Text(T(a.lang, "settings.tokenFileHint", nil)).Style(styleSmallMuted)
						})
						formField(T(a.lang, "settings.fileExportPath", nil), 0, func() {
							ui.TextInput(filePath).Placeholder("./export")
						})
						formField(T(a.lang, "settings.cacheDir", nil), 0, func() {
							ui.TextInput(cacheDir).Placeholder("./cache")
						})
						formField(T(a.lang, "settings.nxapiClientId", nil), 0, func() {
							ui.TextInput(nxapiClient).Placeholder(T(a.lang, "settings.nxapiPlaceholder", nil))
							ui.Text(T(a.lang, "settings.nxapiHint", nil)).Style(styleSmallMuted)
						})
					})
				})
			})

			ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Justify(s.End)).Children(func() {
				appPrimary("").Label(func() string {
					if busy.Get() {
						return T(a.lang, "settings.save", nil)
					}
					return T(a.lang, "settings.save", nil)
				}).Disabled(busy).OnClick(func() {
					if busy.Peek() {
						return
					}
					title := strings.TrimSpace(name.Peek())
					if title == "" {
						a.toast("error", T(a.lang, "validation.nameRequired", nil), "")
						return
					}
					exporters := make([]string, 0, 3)
					if statInk.Peek() {
						exporters = append(exporters, "stat.ink")
					}
					if splashcat.Peek() {
						exporters = append(exporters, "splashcat")
					}
					if fileExport.Peek() {
						exporters = append(exporters, "file")
					}
					if len(exporters) == 0 {
						a.toast("error", T(a.lang, "validation.atLeastOneExporter", nil), "")
						return
					}
					minutes := atoiDefault(strings.TrimSpace(interval.Peek()), p.IntervalMinutes)
					if minutes < 1 {
						minutes = 1
					}
					if minutes > 1440 {
						minutes = 1440
					}
					in := ProfileInput{
						ID:              p.ID,
						Name:            title,
						Enabled:         enabled.Peek(),
						IntervalMinutes: minutes,
						Exporters:       exporters,
						UserLang:        dataLanguageCode(langLabel.Peek()),
						NxapiClientId:   strings.TrimSpace(nxapiClient.Peek()),
						StatInkApiKey:   strings.TrimSpace(statKey.Peek()),
						SplashcatApiKey: strings.TrimSpace(splashKey.Peek()),
						TokenFile:       strings.TrimSpace(tokenFile.Peek()),
						FileExportPath:  strings.TrimSpace(filePath.Peek()),
						CacheDir:        strings.TrimSpace(cacheDir.Peek()),
					}
					busy.Set(true)
					go func() {
						_, err := a.svc.SaveProfile(in)
						a.post(func() {
							busy.Set(false)
							if err != nil {
								a.report(err)
								return
							}
							if cur, ok := a.profileLive(p.ID); ok && cur.Running {
								a.toast("success", T(a.lang, "settings.savedNextRun", nil), "")
							} else {
								a.toast("success", T(a.lang, "settings.saved", nil), "")
							}
						})
					}()
				}).Children(func() {
					ui.Dynamic(func() {
						if busy.Get() {
							spinner(14)
						} else {
							ui.Icon(iconCheck).Style(icon15)
						}
					})
					ui.Text(T(a.lang, "settings.save", nil))
				})
			})
		})
	})
}

func formField(label string, width float32, fn func()) {
	style := s.Of(s.Gap(6), s.Grow(1), s.Basis(300))
	if width > 0 {
		style = s.Of(s.Gap(6), s.Width(width))
	}
	ui.Column().Style(style).Children(func() {
		fieldLabel(label)
		fn()
	})
}

func (a *AppUI) exporterCard(active *ui.Signal[bool], name string, onChange func()) ui.Element {
	meta := exporterMetas[name]
	label := name
	hint := ""
	if meta.labelKey != "" {
		label = T(a.lang, meta.labelKey, nil)
		hint = T(a.lang, meta.hintKey, nil)
	}
	return ui.Row().Style(
		s.Direction(s.Horizontal), s.Gap(9), s.Align(s.Start),
		s.Padding(12), s.Radius(11), s.Cursor(s.CursorPointer),
		s.Grow(1), s.Basis(160),
		s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		s.Background(s.Palette.SurfaceHover),
		s.Hover(s.BorderColor(s.Palette.BorderStrong)),
		s.Dynamic(func() s.Attr {
			if active.Get() {
				return s.Of(
					s.Background(accentSoft()),
					s.BorderColor(s.LightDark(s.RGBA(255, 92, 141, 0.5), s.RGBA(255, 92, 141, 0.5))),
				)
			}
			return s.Attr{}
		}),
	).OnClick(func() {
		active.Set(!active.Peek())
		onChange()
	}).Children(func() {
		ui.Box().Style(
			s.Width(18), s.Height(18), s.Radius(6), s.NoShrink(true),
			s.Align(s.Center), s.Justify(s.Center),
			s.BorderWidth(1.5), s.BorderColor(s.Palette.BorderStrong),
			s.Dynamic(func() s.Attr {
				if active.Get() {
					return s.Of(s.Background(s.Palette.Accent), s.BorderColor(s.Transparent))
				}
				return s.Attr{}
			}),
		).Children(func() {
			ui.Icon(iconCheck).Style(icon14, s.TextColor(s.Palette.AccentText)).
				Hidden(func() bool { return !active.Get() })
		})
		ui.Column().Style(s.Gap(2), s.Grow(1)).Children(func() {
			ui.Text(label).Style(s.FontSize(12.5), s.FontWeight(s.Semibold))
			if hint != "" {
				ui.Text(hint).Style(s.FontSize(10.5), s.TextColor(dimText()), s.Wrap(true), s.LineHeight(1.45))
			}
		})
	})
}

func containsString(list []string, value string) bool {
	for _, v := range list {
		if v == value {
			return true
		}
	}
	return false
}

// ------------------------------------------------------------------ logs

func (a *AppUI) logsPane(id string) {
	ui.Column().Style(s.Padding(20, 28, 32, 28), s.Grow(1)).Children(func() {
		card(func() {
			ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start), s.Justify(s.SpaceBetween)).Children(func() {
				ui.Column().Style(s.Gap(3)).Children(func() {
					ui.Text(T(a.lang, "logs.title", nil)).Style(styleH3)
					ui.Text(T(a.lang, "logs.hint", nil)).Style(styleSmallMuted)
				})
				ui.Row().Style(styleRow).Children(func() {
					ui.Button(T(a.lang, "logs.openFile", nil)).Style(styleSmallGhost).OnClick(func() {
						a.runProfileAction(func() error { return a.svc.OpenLogFile(id) }, "")
					})
					ui.Button(T(a.lang, "logs.clear", nil)).Style(styleSmallGhost).OnClick(func() {
						go func() {
							err := a.svc.ClearLogs(id)
							a.post(func() {
								if err != nil {
									a.report(err)
									return
								}
								if a.logProfile == id {
									a.logs.Set(nil)
								}
								a.toast("success", T(a.lang, "logs.cleared", nil), "")
							})
						}()
					})
				})
			})
			ui.ScrollView().Style(styleLogBox).Children(func() {
				body := ui.Column().Style(s.Width(s.Fill), s.Gap(3)).Children(func() {
					ui.Show(func() bool { return len(a.logs.Get()) == 0 }, func() {
						ui.Column().Style(
							s.Width(s.Fill), s.Height(s.Fill), s.Align(s.Center), s.Justify(s.Center),
						).Children(func() {
							ui.Text(T(a.lang, "logs.empty", nil)).Style(styleSmallMuted)
						})
					})
					ui.For(a.logs, logKey, func(entry LogEntry) {
						ui.Row().Style(s.Direction(s.Horizontal), s.Gap(10), s.Align(s.Start)).Children(func() {
							ui.Text(fmtClock(a.lang, entry.At)).Style(
								s.Width(58), s.NoShrink(true), s.Font("monospace"), s.FontSize(10.5),
								s.TextColor(dimText()), s.PaddingTop(1),
							)
							ui.Text(TB(a.lang, entry.Text)).Style(logTextStyle(entry), s.Grow(1))
						})
					})
				})
				a.logBody = body
			})
		})
	})
}
