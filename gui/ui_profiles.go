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
		ui.Column().Style(
			s.Width(s.Fill), s.Padding(16, 22, 10, 22), s.Gap(12), s.NoShrink(true),
		).Children(func() {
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
		s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center), s.Gap(14),
		s.Justify(s.SpaceBetween), s.Wrap(true),
	).Children(func() {
		ui.Row().Style(s.Direction(s.Horizontal), s.Align(s.Center), s.Gap(12)).Children(func() {
			ui.Avatar(p.Name, nil).Style(s.Width(46), s.Height(46))
			ui.Column().Style(s.Gap(3)).Children(func() {
				ui.Row().Style(styleRow).Children(func() {
					ui.Text(func() string { return a.currentName(id) }).Style(styleH2)
					a.statusBadge(id)
				})
				ui.Text(func() string { return a.profileSummary(id) }).Style(styleSmallMuted)
			})
		})

		ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
			ui.Button("").Label(func() string {
				p, _ := a.profileLive(id)
				if p.HasGToken {
					return T(a.lang, "profile.relogin", nil)
				}
				return T(a.lang, "profile.loginNintendo", nil)
			}).Disabled(func() bool {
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
			ui.Button("").Label(func() string { return T(a.lang, "profile.splatnet", nil) }).Disabled(func() bool {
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
			}).Disabled(func() bool {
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
		switch a.profileStatusOf(id).Tone {
		case "ok":
			return s.Of(s.Background(s.RGBA(31, 157, 97, 0.12)), s.BorderColor(s.RGBA(31, 157, 97, 0.3)))
		case "run":
			return s.Of(s.Background(s.RGBA(79, 110, 247, 0.12)), s.BorderColor(s.RGBA(79, 110, 247, 0.3)))
		case "warn":
			return s.Of(s.Background(s.RGBA(201, 138, 18, 0.13)), s.BorderColor(s.RGBA(201, 138, 18, 0.32)))
		case "error":
			return s.Of(s.Background(s.RGBA(214, 69, 69, 0.12)), s.BorderColor(s.RGBA(214, 69, 69, 0.3)))
		default:
			return s.Of(s.Background(s.Palette.SurfaceHover), s.BorderColor(s.Palette.Border))
		}
	})).Children(func() {
		statusDotFunc(func() string { return a.profileStatusOf(id).Tone })
		ui.Text(func() string { return a.profileStatusOf(id).Label }).Style(s.FontSize(12))
	})
}

func (a *AppUI) profileTabs(id string) {
	ui.Row().Style(
		s.Width(s.Fill), s.Direction(s.Horizontal), s.Gap(2),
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
		s.Padding(8, 4), s.Background(s.Transparent), s.Cursor(s.CursorPointer),
		s.BorderWidth(0, 0, 2, 0), s.BorderColor(s.Transparent),
		s.Dynamic(func() s.Attr {
			if a.tab.Get() == tab {
				return s.Of(s.BorderColor(s.Palette.Accent), s.TextColor(s.Palette.Accent))
			}
			return s.Of(s.TextColor(s.Palette.TextMuted))
		}),
		s.Hover(s.TextColor(s.Palette.Text)),
	).OnClick(func() {
		a.tab.Set(tab)
	}).Children(func() {
		ui.Text(label).Style(s.FontSize(14), s.Padding(0, 8))
		if count != nil {
			ui.Text(func() string {
				n := count()
				if n == 0 {
					return ""
				}
				return intString(n)
			}).Style(
				s.FontSize(11), s.Padding(0, 6), s.Radius(999),
				s.Background(s.Palette.SurfaceHover), s.TextColor(s.Palette.TextMuted),
			)
		}
	})
}

// ------------------------------------------------------------------ overview

func (a *AppUI) overview(id string) {
	ui.ScrollView().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
		ui.Column().Style(s.Padding(0, 22, 24, 22), s.Gap(12)).Children(func() {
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

func heroTint(tone string) s.Color {
	switch tone {
	case "ok":
		return s.LightDark(s.Hex("#e9f8f0"), s.Hex("#10231a"))
	case "run":
		return s.LightDark(s.Hex("#eef1ff"), s.Hex("#151a30"))
	case "warn":
		return s.LightDark(s.Hex("#fff7e6"), s.Hex("#261f0d"))
	case "error":
		return s.LightDark(s.Hex("#fdeeee"), s.Hex("#2a1414"))
	default:
		return s.LightDark(s.Hex("#f7f8fb"), s.Hex("#141821"))
	}
}

func (a *AppUI) statusHero(id string) {
	ui.Row().Style(
		styleHero,
		s.Dynamic(func() s.Attr { return s.Background(heroTint(a.profileStatusOf(id).Tone)) }),
	).Children(func() {
		ui.Column().Style(s.Gap(6), s.Grow(1)).Children(func() {
			ui.Row().Style(styleRow).Children(func() {
				statusDotFunc(func() string { return a.profileStatusOf(id).Tone })
				ui.Text(func() string { return a.profileStatusOf(id).Label }).
					Style(s.FontSize(12), s.FontWeight(s.Medium))
			})
			ui.Text(func() string { return a.profileStatusOf(id).Detail }).
				Style(s.FontSize(19), s.FontWeight(s.Bold), s.Wrap(true))
			ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
				ui.Button("").Label(func() string {
					if a.profileStatusOf(id).Tone == "run" {
						return T(a.lang, "profile.cancelUpload", nil)
					}
					return T(a.lang, "overview.uploadNow", nil)
				}).Style(s.Dynamic(func() s.Attr {
					if a.profileStatusOf(id).Tone == "run" {
						return s.Of(s.Background(s.Palette.Danger), s.TextColor(s.Palette.AccentText))
					}
					return s.Of(s.Background(s.Palette.Accent), s.TextColor(s.Palette.AccentText))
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
				}).Style(styleToolbarButton).OnClick(func() {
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
		ui.Box().Style(
			s.Width(120), s.Height(120), s.Radius(60),
			s.Background(s.RGBA(255, 255, 255, 0.32)),
			s.BorderWidth(1), s.BorderColor(s.RGBA(255, 255, 255, 0.5)),
		).Children(func() {
			ui.Box().Style(
				s.Width(64), s.Height(64), s.Radius(32), s.AlignSelf(s.Center),
				s.Background(s.RGBA(79, 110, 247, 0.16)),
			)
		})
	})
}

func (a *AppUI) statGrid(id string) {
	ui.Row().Style(s.Width(s.Fill), s.Gap(10), s.Wrap(true)).Children(func() {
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
	ui.Box().Style(s.Grow(1), s.Basis(150)).Children(fn)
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
	ui.Row().Style(s.Width(s.Fill), s.Gap(12), s.Align(s.Start), s.Wrap(true)).Children(func() {
		ui.Box().Style(s.Grow(1), s.Basis(320)).Children(func() { a.infoCard(id) })
		ui.Box().Style(s.Grow(1), s.Basis(320)).Children(func() { a.recentCard(id) })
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
				chip(T(a.lang, "overview.sessionSaved", nil), true)
			} else {
				chip(T(a.lang, "overview.notLoggedIn", nil), false)
			}
			if p.HasGToken {
				chip(T(a.lang, "overview.splatnetOnline", nil), true)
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
					chip(T(a.lang, "overview.nxapiConsent", nil), false)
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
	ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
		ui.Text(label).Style(styleFieldLabel)
		ui.Row().Style(s.Direction(s.Horizontal), s.Gap(6), s.Wrap(true), s.Align(s.Center)).Children(fn)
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
		ui.Column().Style(s.Gap(3)).Children(func() {
			ui.For(func() []LogEntry {
				ls := a.logs.Get()
				if len(ls) > 7 {
					ls = ls[len(ls)-7:]
				}
				return ls
			}, logKey, func(entry LogEntry) {
				ui.Row().Style(s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Start)).Children(func() {
					ui.Text(fmtClock(a.lang, entry.At)).Style(styleTiny, s.NoShrink(true))
					ui.Text(TB(a.lang, entry.Text)).Style(logTextStyle(entry))
				})
			})
		})
	})
}

func logKey(e LogEntry) string { return e.At + "|" + e.Stream + "|" + e.Text }

func logTextStyle(e LogEntry) s.Attr {
	base := s.Of(s.FontSize(12), s.Wrap(true))
	switch e.Stream {
	case "stderr", "err", "error":
		return s.Of(base, s.TextColor(s.Palette.Danger))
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
		ui.Column().Style(styleCardStyle).Children(func() {
			ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start), s.Justify(s.SpaceBetween)).Children(func() {
				ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
					ui.Text(T(a.lang, "quickSetup.title", nil)).Style(styleH3)
					ui.Text(T(a.lang, "quickSetup.subtitle", nil)).Style(styleSmallMuted)
				})
				ui.Button(T(a.lang, "quickSetup.skip", nil)).Style(styleToolbarButton).OnClick(func() {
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
				ui.PrimaryButton("").Label(T(a.lang, "quickSetup.loginFirst", nil)).Style(s.AlignSelf(s.Start)).OnClick(func() {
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
					ui.PrimaryButton(T(a.lang, "quickSetup.save", nil)).Disabled(saving).OnClick(func() {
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
				ui.PrimaryButton(T(a.lang, "overview.uploadNow", nil)).Style(s.AlignSelf(s.Start)).Disabled(func() bool { return !ready || p.Running }).OnClick(func() {
					a.runProfileAction(func() error { return a.svc.RunNow(id) }, "")
				})
			})
		})
	})
}

func quickStep(done func() bool, index, title string, body func()) {
	ui.Row().Style(s.Direction(s.Horizontal), s.Gap(12), s.Align(s.Start)).Children(func() {
		ui.Box().Style(
			s.Width(26), s.Height(26), s.Radius(13), s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true),
			s.Dynamic(func() s.Attr {
				if done() {
					return s.Background(s.Palette.Success)
				}
				return s.Background(s.Palette.SurfaceHover)
			}),
		).Children(func() {
			if done() {
				ui.Icon(iconCheck).Style(icon14, s.TextColor(s.Palette.AccentText))
			} else {
				ui.Text(index).Style(s.FontSize(12), s.FontWeight(s.Bold))
			}
		})
		ui.Column().Style(s.Gap(5), s.Grow(1)).Children(func() {
			ui.Text(title).Style(styleBold)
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
	interval := ui.NewSignal(float64(p.IntervalMinutes))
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
		ui.Column().Style(s.Padding(0, 22, 24, 22), s.Gap(12)).Children(func() {
			ui.Show(func() bool {
				cur, _ := a.profileLive(p.ID)
				return cur.Running
			}, func() {
				ui.Row().Style(
					s.Width(s.Fill), s.Padding(10, 12), s.Radius(8), s.Gap(8), s.Align(s.Center),
					s.Background(s.RGBA(79, 110, 247, 0.1)),
					s.BorderWidth(1), s.BorderColor(s.RGBA(79, 110, 247, 0.3)),
				).Children(func() {
					ui.Icon(iconInfo).Style(icon16, s.TextColor(s.Palette.Accent))
					ui.Text(T(a.lang, "settings.runningBanner", nil)).Style(s.FontSize(12))
				})
			})

			cardTitled(T(a.lang, "settings.basic", nil), "", func() {
				ui.Row().Style(s.Width(s.Fill), s.Gap(12), s.Wrap(true)).Children(func() {
					formField(T(a.lang, "settings.name", nil), 220, func() {
						ui.TextInput(name).Placeholder(T(a.lang, "settings.namePlaceholder", nil)).MaxLength(60)
					})
					formField(T(a.lang, "settings.uploadInterval", nil), 230, func() {
						ui.Row().Style(styleInputRow).Children(func() {
							ui.NumberInput(interval, 1, 1440, 1).Style(s.Width(110))
							ui.Text(T(a.lang, "settings.minutesUnit", nil)).Style(styleSmallMuted, s.NoWrap(true))
						})
					})
					formField(T(a.lang, "settings.autoUpload", nil), 200, func() {
						ui.Switch(enabled, "").Label(T(a.lang, "settings.autoUpload", nil))
						ui.Text(func() string {
							if enabled.Get() {
								return T(a.lang, "settings.autoUploadOn", nil)
							}
							return T(a.lang, "settings.autoUploadOff", nil)
						}).Style(styleSmallMuted)
					})
					formField(T(a.lang, "settings.splatnetLanguage", nil), 200, func() {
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
				ui.Row().Style(s.Width(s.Fill), s.Gap(16), s.Wrap(true)).Children(func() {
					ui.Checkbox(statInk, T(a.lang, "exporter.statInk.label", nil)).OnChange(func() {})
					ui.Checkbox(splashcat, T(a.lang, "exporter.splashcat.label", nil)).OnChange(func() {
						if splashcat.Peek() {
							langLabel.Set("English")
						}
					})
					ui.Checkbox(fileExport, T(a.lang, "exporter.file.label", nil)).OnChange(func() {})
				})
				ui.Row().Style(s.Width(s.Fill), s.Gap(12), s.Wrap(true)).Children(func() {
					formField(T(a.lang, "exporter.statInk.label", nil)+" API Key", 260, func() {
						ui.Row().Style(styleInputRow).Children(func() {
							ui.TextInput(statKey).Password(func() bool { return !showKeys.Get() }).Placeholder(T(a.lang, "settings.statInkKeyPlaceholder", nil))
							textButton(T(a.lang, "settings.getKey", nil), func() {
								go func() {
									if err := a.svc.OpenURL("https://stat.ink/profile"); err != nil {
										a.post(func() { a.report(err) })
									}
								}()
							})
						})
					})
					formField(T(a.lang, "exporter.splashcat.label", nil)+" API Key", 260, func() {
						ui.Row().Style(styleInputRow).Children(func() {
							ui.TextInput(splashKey).Password(func() bool { return !showKeys.Get() }).Placeholder(T(a.lang, "settings.splashcatKeyPlaceholder", nil))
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
						formField(T(a.lang, "settings.fileExportPath", nil), 220, func() {
							ui.TextInput(filePath).Placeholder("./export")
						})
						formField(T(a.lang, "settings.cacheDir", nil), 220, func() {
							ui.TextInput(cacheDir).Placeholder("./cache")
						})
						formField(T(a.lang, "settings.nxapiClientId", nil), 260, func() {
							ui.TextInput(nxapiClient).Placeholder(T(a.lang, "settings.nxapiPlaceholder", nil))
							ui.Text(T(a.lang, "settings.nxapiHint", nil)).Style(styleSmallMuted)
						})
					})
				})
			})

			ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Justify(s.End)).Children(func() {
				ui.PrimaryButton("").Label(func() string {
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
					minutes := int(interval.Peek() + 0.5)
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
	ui.Column().Style(s.Width(width), s.Gap(5)).Children(func() {
		fieldLabel(label)
		fn()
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
	ui.Column().Style(s.Padding(0, 22, 20, 22), s.Grow(1)).Children(func() {
		card(func() {
			ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start), s.Justify(s.SpaceBetween)).Children(func() {
				ui.Column().Style(s.Gap(3)).Children(func() {
					ui.Text(T(a.lang, "logs.title", nil)).Style(styleH3)
					ui.Text(T(a.lang, "logs.hint", nil)).Style(styleSmallMuted)
				})
				ui.Row().Style(styleRow).Children(func() {
					ui.Button(T(a.lang, "logs.openFile", nil)).Style(styleToolbarButton).OnClick(func() {
						a.runProfileAction(func() error { return a.svc.OpenLogFile(id) }, "")
					})
					ui.Button(T(a.lang, "logs.clear", nil)).Style(styleToolbarButton).OnClick(func() {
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
						ui.Text(T(a.lang, "logs.empty", nil)).Style(styleSmallMuted)
					})
					ui.For(a.logs, logKey, func(entry LogEntry) {
						ui.Row().Style(s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Start)).Children(func() {
							ui.Text(fmtClock(a.lang, entry.At)).Style(styleTiny, s.NoShrink(true))
							ui.Text(TB(a.lang, entry.Text)).Style(logTextStyle(entry))
						})
					})
				})
				a.logBody = body
			})
		})
	})
}
