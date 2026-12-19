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
			case tabBattles:
				a.historyTab(p)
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
				ui.Text(func() string { return a.currentName(id) }).Style(styleH2)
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
			ui.Button("").Label(func() string {
				p, _ := a.profileLive(id)
				if p.Running {
					return T(a.lang, "profile.cancelUpload", nil)
				}
				return T(a.lang, "profile.uploadNow", nil)
			}).Style(styleButton).Disabled(func() bool {
				p, _ := a.profileLive(id)
				return !p.Running && profileUploadError(p) != ""
			}).Tooltip(func() string {
				p, _ := a.profileLive(id)
				if p.Running {
					return ""
				}
				return TB(a.lang, profileUploadError(p))
			}).Style(s.Dynamic(func() s.Attr {
				p, _ := a.profileLive(id)
				if p.Running {
					return s.Of(
						s.Background(s.Palette.Danger), s.TextColor(s.Palette.AccentText),
						s.Hover(s.Background(s.Palette.Danger), s.TextColor(s.Palette.AccentText)),
						s.Pressed(s.Background(dangerPressed()), s.TextColor(s.Palette.AccentText)),
					)
				}
				return s.Of(
					s.Background(s.Palette.Accent), s.TextColor(s.Palette.AccentText),
					s.Hover(s.Background(s.Palette.AccentHover), s.TextColor(s.Palette.AccentText)),
					s.Pressed(s.Background(s.Palette.AccentPressed), s.TextColor(s.Palette.AccentText)),
				)
			})).OnClick(func() {
				p, _ := a.profileLive(id)
				if p.Running {
					a.runProfileAction(func() error { return a.svc.CancelRun(id) }, T(a.lang, "profile.canceledToast", nil))
				} else {
					a.runProfileAction(func() error { return a.svc.RunNow(id) }, "")
				}
			}).Children(func() {
				ui.Dynamic(func() {
					p, _ := a.profileLive(id)
					ic := iconUpload
					if p.Running {
						ic = iconX
					}
					ui.Icon(ic).Style(icon15)
				})
				ui.Text(func() string {
					p, _ := a.profileLive(id)
					if p.Running {
						return T(a.lang, "profile.cancelUpload", nil)
					}
					return T(a.lang, "profile.uploadNow", nil)
				})
			})
			more := ui.Button("").Label(T(a.lang, "common.more", nil)).Style(
				s.Width(30), s.Height(30), s.Padding(0), s.Radius(9),
				s.Background(s.Transparent), s.Cursor(s.CursorPointer),
				s.TextColor(s.Palette.TextMuted),
				s.Hover(s.Background(s.Palette.SurfacePressed), s.TextColor(s.Palette.Text)),
			).Children(func() {
				ui.Icon(iconMore).Style(icon18)
			})
			more.Menu(func(m *ui.Menu) {
				p, _ := a.profileLive(id)
				m.Item(T(a.lang, "diagnostics.open", nil)).OnClick(func() { a.openDiagnostics(id) })
				m.Item(T(a.lang, "profile.splatnet", nil)).Disabled(!p.HasGToken).OnClick(func() {
					a.runProfileAction(func() error { return a.svc.OpenSplatnet(id) }, "")
				})
				m.Item(T(a.lang, "profile.openFolder", nil)).OnClick(func() {
					a.runProfileAction(func() error { return a.svc.OpenProfileDir(id) }, "")
				})
				m.Separator()
				m.Item(T(a.lang, "profile.deleteTitle", nil)).Danger().Disabled(p.Running).OnClick(func() {
					if p, ok := a.profileLive(id); ok {
						a.deleteFor = &p
						a.deleteOpen.Set(true)
					}
				})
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
	pageTabBar(func() {
		pageTab(T(a.lang, "tabs.overview", nil), func() bool { return a.tab.Get() == tabOverview }, nil, func() {
			a.selectTab(tabOverview)
		})
		pageTab(T(a.lang, "tabs.battles", nil), func() bool { return a.tab.Get() == tabBattles }, func() int {
			if view := a.history.Get(); view != nil {
				return view.Total
			}
			return 0
		}, func() {
			a.selectTab(tabBattles)
		})
		pageTab(T(a.lang, "tabs.settings", nil), func() bool { return a.tab.Get() == tabSettings }, nil, func() {
			a.selectTab(tabSettings)
		})
	})
}

// ------------------------------------------------------------------ overview

func (a *AppUI) overview(id string) {
	ui.ScrollView().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
		ui.Column().Style(s.Padding(20, 28, 32, 28), s.Gap(16)).Children(func() {
			ui.Show(func() bool {
				p, ok := a.profileLive(id)
				return ok && !a.quickSetupVisible(p)
			}, func() { a.statusConsole(id) })
			ui.Show(func() bool {
				p, ok := a.profileLive(id)
				return ok && a.quickSetupVisible(p)
			}, func() { a.quickSetupCard(id) })
			ui.Show(func() bool {
				p, _ := a.profileLive(id)
				return p.LastError != ""
			}, func() { a.errorCard(id) })
			a.overviewGrid(id)
		})
	})
}

// statusConsole answers "is it healthy, when will it run, what did it do" in
// one card: the status line, one pause/resume action and four metrics.
func (a *AppUI) statusConsole(id string) {
	ui.Column().Style(
		s.Width(s.Fill), s.Radius(16), s.Overflow(s.Clip),
		s.Background(s.Palette.Surface), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		cardShadow,
	).Children(func() {
		ui.Row().Style(
			s.Width(s.Fill), s.Padding(18, 22, 16, 22), s.Gap(18),
			s.Direction(s.Horizontal), s.Align(s.Start), s.Justify(s.SpaceBetween), s.Wrap(true),
		).Children(func() {
			ui.Column().Style(s.Gap(0), s.Grow(1), s.MaxWidth(640)).Children(func() {
				ui.Row().Style(s.Direction(s.Horizontal), s.Gap(7), s.Align(s.Center)).Children(func() {
					statusDotFunc(func() string { return a.profileStatusOf(id).Tone })
					ui.Text(func() string { return a.profileStatusOf(id).Label }).Style(
						s.FontSize(11), s.FontWeight(s.Semibold), s.LetterSpacing(0.8),
						s.Dynamic(func() s.Attr { return s.TextColor(toneColor(a.profileStatusOf(id).Tone)) }),
					)
					ui.Show(func() bool {
						progress := a.uploadFor(id)
						return progress != nil && a.uploadTargetLabel(*progress) != ""
					}, func() {
						ui.Row().Style(
							s.Padding(2, 7), s.Radius(999), s.Background(s.Palette.SurfacePressed),
							s.Align(s.Center), s.Justify(s.Center),
						).Children(func() {
							ui.Text(func() string {
								if progress := a.uploadFor(id); progress != nil {
									return a.uploadTargetLabel(*progress)
								}
								return ""
							}).Style(s.FontSize(10.5), s.FontWeight(s.Semibold), s.TextColor(dimText()))
						})
					})
				})
				ui.Text(func() string {
					if progress := a.uploadFor(id); progress != nil {
						return a.uploadHeadline(*progress)
					}
					return a.profileStatusOf(id).Detail
				}).Style(
					s.FontSize(19), s.FontWeight(s.Semibold), s.LineHeight(1.45),
					s.LetterSpacing(-0.15), s.Wrap(true), s.MarginTop(7),
				)
			})
			ui.Row().Style(s.Direction(s.Horizontal), s.Gap(8), s.Wrap(true)).Children(func() {
				ui.Button("").Label(func() string {
					p, _ := a.profileLive(id)
					if p.Enabled {
						return T(a.lang, "overview.pauseAuto", nil)
					}
					return T(a.lang, "overview.resumeAuto", nil)
				}).Style(styleGhostButton).OnClick(func() {
					a.toggleProfileEnabled(id)
				}).Children(func() {
					ui.Dynamic(func() {
						p, _ := a.profileLive(id)
						if p.Enabled {
							ui.Icon(iconPause).Style(icon15)
						} else {
							ui.Icon(iconPlay).Style(icon15)
						}
					})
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
		ui.Show(func() bool { return a.uploadFor(id) != nil }, func() {
			ui.Column().Style(s.Width(s.Fill), s.Padding(0, 22, 14, 22), s.Gap(6)).Children(func() {
				ui.ProgressBar(func() float64 {
					progress := a.uploadFor(id)
					if progress == nil {
						return 0
					}
					if progress.Total <= 0 {
						return -1
					}
					return float64(progress.Percent) / 100
				}).Label(func() string {
					if progress := a.uploadFor(id); progress != nil {
						return a.uploadPhaseLabel(*progress)
					}
					return ""
				}).Style(
					s.Width(s.Fill), s.Height(6), s.Radius(3),
					s.Background(s.Palette.SurfacePressed),
				)
				ui.Row().Style(
					s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center),
					s.Justify(s.SpaceBetween), s.Gap(8),
				).Children(func() {
					ui.Text(func() string {
						if progress := a.uploadFor(id); progress != nil {
							return a.uploadDetail(*progress)
						}
						return ""
					}).Style(s.FontSize(11), s.TextColor(dimText()), s.Grow(1), s.NoWrap(true), s.Ellipsis("…"))
					textButton(T(a.lang, "diagnostics.open", nil), func() { a.openDiagnostics(id) })
				})
			})
		})
		ui.Row().Style(
			s.Width(s.Fill), s.Direction(s.Horizontal), s.Wrap(true),
			s.BorderWidth(1, 0, 0, 0), s.BorderColor(s.Palette.Border),
			s.Background(s.LightDark(s.Hex("#f9fafc"), s.Hex("#171c26"))),
		).Children(func() {
			consoleMetric(T(a.lang, "overview.stat.lastSuccess", nil),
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
				}, true)
			consoleMetric(T(a.lang, "overview.stat.nextRun", nil),
				func() string { return a.nextRunText(id) },
				func() string {
					p, _ := a.profileLive(id)
					if reason := profileUploadError(p); reason != "" {
						return TB(a.lang, reason)
					}
					if !p.Enabled {
						return T(a.lang, "overview.stat.nextResume", nil)
					}
					return T(a.lang, "overview.stat.nextScheduler", nil)
				}, false)
			consoleMetric(T(a.lang, "overview.stat.lastUploaded", nil),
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
				}, false)
			consoleMetric(T(a.lang, "overview.stat.interval", nil),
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
				}, false)
		})
	})
}

func consoleMetric(label string, value, hint func() string, first bool) {
	style := s.Of(
		s.Grow(1), s.Basis(140), s.MinWidth(0), s.Padding(12, 18),
	)
	if !first {
		style = s.Of(style, s.BorderWidth(0, 0, 0, 1), s.BorderColor(s.Palette.Border))
	}
	ui.Column().Style(style).Children(func() {
		ui.Text(label).Style(
			s.FontSize(11), s.FontWeight(s.Semibold), s.LetterSpacing(0.35), s.TextColor(dimText()),
		)
		ui.Text(value).Style(s.FontSize(15), s.FontWeight(s.Bold), s.NoWrap(true), s.MarginTop(4))
		ui.Text(hint).Style(s.FontSize(11), s.TextColor(dimText()), s.NoWrap(true), s.Ellipsis("…"), s.MarginTop(2))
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
	case profileUploadError(p) != "":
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
		ui.Button(T(a.lang, "diagnostics.open", nil)).Style(styleToolbarButton).OnClick(func() {
			a.openDiagnostics(id)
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
		ui.Text(T(a.lang, "overview.accountExport", nil)).Style(styleH3)
		infoRow(T(a.lang, "overview.nintendoLogin", nil), func() {
			p, _ := a.profileLive(id)
			if p.TokenFile != "" {
				chipMuted(T(a.lang, "overview.externalTokenFile", nil))
				return
			}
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
		ui.Dynamic(fn)
	})
}

func (a *AppUI) recentCard(id string) {
	ui.Column().Style(styleCardStyle).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
			ui.Text(T(a.lang, "battles.recentTitle", nil)).Style(styleH3)
			textButton(T(a.lang, "battles.viewAll", nil), func() { a.selectTab(tabBattles) })
		})
		ui.Dynamic(func() { a.recentBattlesBody(id) })
	})
}

func (a *AppUI) recentBattlesBody(id string) {
	history := a.history.Get()
	localExport := false
	if p, ok := a.profileLive(id); ok {
		localExport = containsString(p.Exporters, "file")
	}
	if a.historyLoading.Get() && history == nil {
		ui.Column().Style(s.Gap(8), s.MarginTop(14)).Children(func() {
			for i := 0; i < 3; i++ {
				ui.Row().Style(s.Gap(12), s.Align(s.Center), s.Padding(6, 0)).Children(func() {
					ui.Box().Style(s.Width(46), s.Height(22), s.Radius(999), s.Background(s.Palette.SurfacePressed))
					ui.Box().Style(s.Height(12), s.Grow(1), s.MaxWidth(240), s.Radius(8), s.Background(s.Palette.SurfacePressed))
				})
			}
		})
		return
	}
	items := []BattleRecord{}
	if history != nil {
		items = history.Items
		if len(items) > 3 {
			items = items[:3]
		}
	}
	if len(items) == 0 {
		ui.Column().Style(s.Align(s.Center), s.Gap(8), s.Padding(30, 10)).Children(func() {
			ui.Icon(iconTerminal).Style(s.Width(22), s.Height(22), s.TextColor(dimText()))
			emptyKey := "battles.emptyTitle"
			actionKey := "battles.viewAll"
			if !localExport {
				emptyKey = "battles.exportOffTitle"
				actionKey = "battles.exportEnable"
			}
			ui.Text(T(a.lang, emptyKey, nil)).Style(s.FontSize(12), s.TextColor(dimText()))
			textButton(T(a.lang, actionKey, nil), func() {
				if localExport {
					a.selectTab(tabBattles)
					return
				}
				if p, ok := a.profileLive(id); ok {
					a.enableLocalExport(p)
				}
			})
		})
		return
	}
	ui.Column().Style(s.Gap(0), s.MarginTop(14)).Children(func() {
		for i := range items {
			record := items[i]
			a.battleRow(record, true, func() {
				rec := record
				a.detail.Set(&rec)
			})
		}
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
		if profileHasCredentials(p) {
			state += "1"
		}
		if p.TokenFile != "" {
			state += "file"
		} else if p.HasGToken {
			state += "verified"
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
				return profileHasCredentials(p)
			}, "1", T(a.lang, "quickSetup.step1", nil), func() {
				p, _ := a.profilePeek(id)
				if p.TokenFile != "" {
					ui.Text(T(a.lang, "overview.externalTokenFile", nil)).Style(styleSmallMuted)
					return
				}
				if p.HasGToken {
					ui.Text(T(a.lang, "quickSetup.step1Done", nil)).Style(styleSmallMuted)
					return
				}
				if p.HasSessionToken && p.NxapiConsent {
					ui.Text(T(a.lang, "overview.sessionSaved", nil)).Style(styleSmallMuted)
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
				done, _ := quickSetupKeyState(p)
				return done
			}, "2", T(a.lang, "quickSetup.step2", nil), func() {
				p, _ := a.profilePeek(id)
				done, needsKey := quickSetupKeyState(p)
				if done {
					key := "quickSetup.step2Done"
					if !needsKey {
						key = "quickSetup.step2NotNeeded"
					}
					ui.Text(T(a.lang, key, nil)).Style(styleSmallMuted)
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
				return profileUploadError(p) == ""
			}, "3", T(a.lang, "quickSetup.step3", nil), func() {
				p, _ := a.profilePeek(id)
				ready := profileUploadError(p) == ""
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

// quickSetupKeyState reports whether step 2 is complete and whether the
// profile's exporters actually require an API key. A file-only profile has
// nothing to fill in, so it must not claim an API key was entered.
func quickSetupKeyState(p ProfileView) (done bool, needsKey bool) {
	if p.SetupError != "" || len(p.Exporters) == 0 {
		return false, false
	}
	for _, exporter := range p.Exporters {
		switch exporter {
		case "stat.ink":
			needsKey = true
			if strings.TrimSpace(p.StatInkApiKey) == "" {
				return false, true
			}
		case "splashcat":
			needsKey = true
			if strings.TrimSpace(p.SplashcatApiKey) == "" {
				return false, true
			}
		}
	}
	return true, needsKey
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
			ui.Dynamic(func() {
				if done() {
					ui.Icon(iconCheck).Style(icon14, s.TextColor(s.Palette.AccentText))
				} else {
					ui.Text(index).Style(s.FontSize(12), s.FontWeight(s.Bold), s.TextColor(s.Palette.TextMuted))
				}
			})
		})
		ui.Column().Style(s.Gap(4), s.Grow(1)).Children(func() {
			ui.Text(title).Style(s.FontSize(12.5), s.FontWeight(s.Semibold))
			ui.Dynamic(body)
		})
	})
}

func profileInputFromView(p ProfileView) ProfileInput {
	exporters := append([]string(nil), p.Exporters...)
	if len(exporters) == 0 {
		exporters = []string{"stat.ink", "file"}
	}
	return ProfileInput{
		ID:              p.ID,
		Name:            p.Name,
		Enabled:         p.Enabled,
		IntervalMinutes: p.IntervalMinutes,
		Exporters:       exporters,
		UserLang:        defaultString(p.UserLang, "zh-CN"),
		NxapiClientId:   p.NxapiClientId,
		StatInkApiKey:   p.StatInkApiKey,
		SplashcatApiKey: p.SplashcatApiKey,
		TokenFile:       p.TokenFile,
		FileExportPath:  p.FileExportPath,
		CacheDir:        p.CacheDir,
	}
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
	showStatKey := ui.NewSignal(false)
	showSplashKey := ui.NewSignal(false)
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
				// Two balanced rows keep every field at a readable width instead
				// of wrapping four mismatched inputs together.
				ui.Row().Style(
					s.Width(s.Fill), s.Direction(s.Horizontal), s.Gap(16), s.Align(s.Start),
				).Children(func() {
					formFieldFill(T(a.lang, "settings.name", nil), func() {
						ui.TextInput(name).Placeholder(T(a.lang, "settings.namePlaceholder", nil)).MaxLength(60)
					})
					formFieldFill(T(a.lang, "settings.splatnetLanguage", nil), func() {
						labels := make([]string, len(dataLanguages))
						for i, l := range dataLanguages {
							labels[i] = l.label
						}
						ui.Select(langLabel, labels).Disabled(func() bool { return splashcat.Get() })
						ui.Show(splashcat, func() {
							ui.Text(T(a.lang, "settings.splashcatLanguageNote", nil)).Style(
								styleSmallMuted, s.Wrap(true), s.LineHeight(1.45),
							)
						})
					})
				})
				ui.Row().Style(
					s.Width(s.Fill), s.Direction(s.Horizontal), s.Gap(16), s.Align(s.Start),
				).Children(func() {
					formFieldFill(T(a.lang, "settings.autoUpload", nil), func() {
						ui.Row().Style(
							s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Center), s.Height(34),
						).Children(func() {
							ui.Switch(enabled, "")
							ui.Text(func() string {
								if enabled.Get() {
									return T(a.lang, "settings.autoUploadOn", nil)
								}
								return T(a.lang, "settings.autoUploadOff", nil)
							}).Style(
								s.FontSize(12), s.TextColor(dimText()), s.Wrap(true),
								s.LineHeight(1.4), s.Grow(1),
							)
						})
					})
					formFieldFill(T(a.lang, "settings.uploadInterval", nil), func() {
						ui.Row().Style(styleInputRow).Children(func() {
							ui.TextInput(interval).Style(s.Width(120))
							ui.Text(T(a.lang, "settings.minutesUnit", nil)).Style(styleSmallMuted, s.NoWrap(true))
						})
					})
				})
			})

			cardTitled(T(a.lang, "settings.exportTargets", nil), T(a.lang, "settings.exportTargetsHint", nil), func() {
				// One clean vertical list inside the card: no nested bordered
				// cards and no API key clutter until a target is switched on.
				a.exportTargetRow(statInk, T(a.lang, "exporter.statInk.label", nil), "exporter.statInk.hint", nil, func() {
					textButton(T(a.lang, "settings.getApiKey", nil), func() {
						go func() {
							if err := a.svc.OpenURL("https://stat.ink/profile"); err != nil {
								a.post(func() { a.report(err) })
							}
						}()
					}).Tooltip(T(a.lang, "settings.statInkKeyTitle", nil))
				}, func() {
					ui.Column().Style(s.Width(s.Fill), s.PaddingLeft(46)).Children(func() {
						a.apiKeyInput("API Key", T(a.lang, "settings.statInkKeyPlaceholder", nil), statKey, showStatKey)
					})
				})
				divider()
				a.exportTargetRow(splashcat, T(a.lang, "exporter.splashcat.label", nil), "exporter.splashcat.hint", func() {
					if splashcat.Peek() {
						langLabel.Set("English")
					}
				}, func() {
					textButton(T(a.lang, "settings.getApiKey", nil), func() {
						go func() {
							if err := a.svc.OpenURL("https://splashcat.ink/users/settings/"); err != nil {
								a.post(func() { a.report(err) })
							}
						}()
					}).Tooltip(T(a.lang, "settings.splashcatKeyTitle", nil))
				}, func() {
					ui.Column().Style(s.Width(s.Fill), s.PaddingLeft(46), s.Gap(6)).Children(func() {
						a.apiKeyInput("API Key", T(a.lang, "settings.splashcatKeyPlaceholder", nil), splashKey, showSplashKey)
						ui.Text(T(a.lang, "settings.splashcatLanguageNote", nil)).Style(
							styleSmallMuted, s.Wrap(true), s.LineHeight(1.45),
						)
					})
				})
				divider()
				a.exportTargetRow(fileExport, T(a.lang, "exporter.file.label", nil), "exporter.file.hint", nil, nil, nil)
			})

			ui.Collapsible(T(a.lang, "settings.advanced", nil), advanced, func() {
				ui.Column().Style(styleCardStyle).Children(func() {
					ui.Row().Style(
						s.Width(s.Fill), s.Direction(s.Horizontal), s.Gap(16), s.Align(s.Start),
					).Children(func() {
						formFieldFill(T(a.lang, "settings.tokenFile", nil), func() {
							ui.TextInput(tokenFile).Placeholder(T(a.lang, "settings.tokenFilePlaceholder", nil))
							ui.Text(T(a.lang, "settings.tokenFileHint", nil)).Style(styleSmallMuted)
						})
						formFieldFill(T(a.lang, "settings.fileExportPath", nil), func() {
							ui.TextInput(filePath).Placeholder("./export")
						})
					})
					ui.Row().Style(
						s.Width(s.Fill), s.Direction(s.Horizontal), s.Gap(16), s.Align(s.Start),
					).Children(func() {
						formFieldFill(T(a.lang, "settings.cacheDir", nil), func() {
							ui.TextInput(cacheDir).Placeholder("./cache")
						})
						formFieldFill(T(a.lang, "settings.nxapiClientId", nil), func() {
							ui.TextInput(nxapiClient).Placeholder(T(a.lang, "settings.nxapiPlaceholder", nil))
							ui.Text(T(a.lang, "settings.nxapiHint", nil)).Style(styleSmallMuted)
						})
					})
					ui.Row().Style(
						s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center),
						s.Justify(s.SpaceBetween), s.Gap(16),
						s.Padding(12, 14), s.Radius(10),
						s.BorderWidth(1), s.BorderStyle(s.Dashed), s.BorderColor(s.Palette.BorderStrong),
					).Children(func() {
						ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
							ui.Text(T(a.lang, "diagnostics.title", nil)).Style(s.FontSize(12.5), s.FontWeight(s.Semibold))
							ui.Text(T(a.lang, "diagnostics.subtitle", nil)).Style(s.FontSize(11.5), s.TextColor(dimText()))
						})
						ui.Button("").Label(T(a.lang, "diagnostics.open", nil)).Style(styleSmallGhost).OnClick(func() {
							a.openDiagnostics(p.ID)
						}).Children(func() {
							ui.Icon(iconTerminal).Style(icon15)
							ui.Text(T(a.lang, "diagnostics.open", nil))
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

// formFieldFill is a flexible half-width column: two of them in a Row split
// the card evenly (Gap(16)) without wrapping on the settings page.
func formFieldFill(label string, fn func()) {
	ui.Column().Style(s.Gap(6), s.Grow(1), s.Basis(0), s.MinWidth(0)).Children(func() {
		fieldLabel(label)
		fn()
	})
}

// exportTargetRow is one full-width export target inside the single card:
// a switch + title + hint on the left, an optional subtle action on the
// right, and a progressively disclosed key field when the target is on.
func (a *AppUI) exportTargetRow(
	active *ui.Signal[bool],
	title, hintKey string,
	onChange func(),
	action func(),
	reveal func(),
) {
	ui.Column().Style(s.Width(s.Fill), s.Gap(10)).Children(func() {
		ui.Row().Style(
			s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center),
			s.Justify(s.SpaceBetween), s.Gap(12),
		).Children(func() {
			ui.Row().Style(
				s.Direction(s.Horizontal), s.Gap(10), s.Align(s.Center),
				s.Grow(1), s.Basis(0), s.MinWidth(0),
			).Children(func() {
				control := ui.Switch(active, "").Label(title)
				if onChange != nil {
					control.OnChange(onChange)
				}
				ui.Column().Style(s.Gap(2), s.Grow(1), s.Basis(0)).Children(func() {
					ui.Text(title).Style(s.FontSize(13), s.FontWeight(s.Semibold))
					ui.Text(T(a.lang, hintKey, nil)).Style(
						s.FontSize(11.5), s.TextColor(dimText()), s.Wrap(true), s.LineHeight(1.45),
					)
				})
			})
			if action != nil {
				ui.Show(active, action)
			}
		})
		if reveal != nil {
			ui.Show(active, reveal)
		}
	})
}

// apiKeyInput is a full-width password field with an inline show/hide
// toggle, revealed only after the owning export target is switched on.
func (a *AppUI) apiKeyInput(
	label, placeholder string,
	value *ui.Signal[string],
	visible *ui.Signal[bool],
) {
	ui.Column().Style(s.Width(s.Fill), s.Gap(6)).Children(func() {
		fieldLabel(label)
		ui.Row().Style(styleInputRow).Children(func() {
			ui.TextInput(value).
				Password(func() bool { return !visible.Get() }).
				Placeholder(placeholder).
				Label(label).
				Style(s.Grow(1), s.MinWidth(0))
			ui.Button("").Style(styleSmallGhost, s.NoShrink(true)).OnClick(func() {
				visible.Set(!visible.Peek())
			}).Children(func() {
				ui.Text(func() string {
					if visible.Get() {
						return T(a.lang, "settings.hideKey", nil)
					}
					return T(a.lang, "settings.showKey", nil)
				})
			})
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
