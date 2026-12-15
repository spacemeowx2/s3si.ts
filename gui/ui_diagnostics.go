package main

import (
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

func (a *AppUI) openDiagnostics(id string) {
	if id == "" {
		return
	}
	a.diagnosticsFor = id
	a.diagnosticsOpen.Set(true)
}

func (a *AppUI) diagnosticsDialog() {
	ui.Dialog(a.diagnosticsOpen, func(panel ui.Element) {
		p, ok := a.profileLive(a.diagnosticsFor)
		if !ok {
			return
		}
		panel.Label(T(a.lang, "diagnostics.title", nil))
		panel.Style(s.Width(760), s.MaxWidth(760), s.MaxHeight(680), s.Radius(20))
		issuesOnly := ui.NewSignal(false)
		ui.ScrollView().Style(s.Width(s.Fill), s.MaxHeight(600)).Children(func() {
			ui.Dynamic(func() {
				issueCount := func() int {
					count := 0
					for _, entry := range a.logs.Get() {
						if logSeverity(entry) != "info" {
							count++
						}
					}
					return count
				}
				ui.Column().Style(s.Width(s.Fill), s.Gap(0)).Children(func() {
					ui.Text(T(a.lang, "diagnostics.title", nil)).Style(styleH2)
					ui.Text(T(a.lang, "diagnostics.subtitle", nil)).Style(styleSmallMuted, s.MarginBottom(16))

					ui.Row().Style(
						s.Width(s.Fill), s.Gap(20), s.Wrap(true), s.PaddingBottom(16),
						s.BorderWidth(0, 0, 1, 0), s.BorderColor(s.Palette.Border),
					).Children(func() {
						diagMeta(T(a.lang, "diagnostics.account", nil), func() {
							ui.Text(p.Name).Style(s.FontSize(12.5))
						})
						diagMeta(T(a.lang, "diagnostics.state", nil), func() {
							status := a.profileStatusOf(p.ID)
							statusDot(status.Tone)
							ui.Text(status.Label).Style(s.FontSize(12.5))
						})
						diagMeta(T(a.lang, "diagnostics.lastSuccess", nil), func() {
							if p.LastSuccessAt == "" {
								ui.Text(T(a.lang, "diagnostics.none", nil)).Style(s.FontSize(12.5), s.TextColor(dimText()))
								return
							}
							ui.Text(fmtRelative(a.lang, p.LastSuccessAt, time.UnixMilli(a.now.Get()))).Style(s.FontSize(12.5))
							ui.Text(fmtDateTime(a.lang, p.LastSuccessAt)).Style(s.FontSize(11), s.TextColor(dimText()))
						})
						diagMeta(T(a.lang, "diagnostics.lastIssue", nil), func() {
							if p.LastError == "" {
								ui.Text(T(a.lang, "diagnostics.none", nil)).Style(s.FontSize(12.5), s.TextColor(dimText()))
								return
							}
							ui.Text(TB(a.lang, p.LastError)).Style(s.FontSize(12.5), s.Wrap(true))
						})
					})

					ui.Row().Style(
						s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center),
						s.Justify(s.SpaceBetween), s.Wrap(true), s.Gap(12), s.Padding(14, 0, 10, 0),
					).Children(func() {
						ui.Row().Style(s.Direction(s.Horizontal), s.Gap(6), s.Wrap(true)).Children(func() {
							filterChip(T(a.lang, "diagnostics.all", nil), func() int { return len(a.logs.Get()) }, func() bool { return !issuesOnly.Get() }, func() {
								issuesOnly.Set(false)
							})
							filterChip(T(a.lang, "diagnostics.issuesOnly", nil), issueCount, func() bool { return issuesOnly.Get() }, func() {
								issuesOnly.Set(true)
							})
						})
						ui.Row().Style(s.Direction(s.Horizontal), s.Gap(6), s.Wrap(true)).Children(func() {
							ui.Button("").Label(T(a.lang, "logs.openFile", nil)).Style(styleSmallGhost).OnClick(func() {
								a.runProfileAction(func() error { return a.svc.OpenLogFile(p.ID) }, "")
							}).Children(func() {
								ui.Icon(iconExternal).Style(icon15)
								ui.Text(T(a.lang, "logs.openFile", nil))
							})
							ui.Button("").Label(T(a.lang, "logs.clear", nil)).Style(styleSmallGhost).OnClick(func() {
								a.clearProfileLogsDeferred(p.ID)
							}).Children(func() {
								ui.Icon(iconTrash).Style(icon15)
								ui.Text(T(a.lang, "logs.clear", nil))
							})
							ui.Button("").Label(T(a.lang, "support.button", nil)).Style(styleSmallGhost).OnClick(func() {
								a.openSupport(p.ID)
							}).Children(func() {
								ui.Icon(iconUpload).Style(icon15)
								ui.Text(T(a.lang, "support.button", nil))
							})
						})
					})

					ui.ScrollView().Style(
						s.Width(s.Fill), s.Height(300), s.Padding(8, 10), s.Gap(0),
						s.Radius(10), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
						s.Background(s.LightDark(s.Hex("#f6f7fa"), s.Hex("#10131a"))),
					).Children(func() {
						ui.Column().Style(s.Width(s.Fill), s.Gap(0)).Children(func() {
							ui.Show(func() bool { return len(a.filteredLogs(issuesOnly.Get())) == 0 }, func() {
								ui.Column().Style(
									s.Width(s.Fill), s.Height(s.Fill), s.Align(s.Center), s.Justify(s.Center),
									s.Padding(24),
								).Children(func() {
									emptyKey := "diagnostics.empty"
									if issuesOnly.Peek() {
										emptyKey = "diagnostics.emptyIssues"
									}
									ui.Text(T(a.lang, emptyKey, nil)).Style(
										s.FontSize(12), s.TextColor(dimText()), s.TextAlign(s.Center),
									)
								})
							})
							ui.For(func() []LogEntry { return a.filteredLogs(issuesOnly.Get()) }, logKey, func(entry LogEntry) {
								severity := logSeverity(entry)
								ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Start), s.Padding(1, 0)).Children(func() {
									ui.Text(fmtClock(a.lang, entry.At)).Style(
										s.Width(54), s.NoShrink(true), s.Font("monospace"), s.FontSize(10.5),
										s.TextColor(dimText()), s.PaddingTop(1),
									)
									ui.Text(TB(a.lang, entry.Text)).Style(
										s.Font("monospace"), s.FontSize(11.5), s.Wrap(true), s.LineHeight(1.65),
										s.TextColor(func() s.Color {
											switch severity {
											case "error":
												return s.Palette.Danger
											case "warn":
												return s.Palette.Warning
											default:
												return s.Palette.TextMuted
											}
										}()),
									)
								})
							})
						})
					})

					ui.Row().Style(
						s.Width(s.Fill), s.Direction(s.Horizontal), s.Gap(12),
						s.Align(s.Start), s.Justify(s.SpaceBetween), s.MarginTop(10),
					).Children(func() {
						ui.Text(T(a.lang, "diagnostics.hint", nil)).Style(
							s.FontSize(11), s.TextColor(dimText()), s.Wrap(true), s.LineHeight(1.6), s.Grow(1),
						)
						textButton(T(a.lang, "diagnostics.copy", nil), func() {
							a.copyDiagnostics(p)
						})
					})
				})
			})
		})
	})
}

func diagMeta(label string, value func()) {
	ui.Column().Style(s.Grow(1), s.Basis(280), s.Gap(4)).Children(func() {
		ui.Text(label).Style(
			s.FontSize(10.5), s.FontWeight(s.Semibold), s.LetterSpacing(0.5), s.TextColor(dimText()),
		)
		ui.Row().Style(s.Direction(s.Horizontal), s.Gap(7), s.Align(s.Center), s.Wrap(true)).Children(func() {
			ui.Dynamic(value)
		})
	})
}

func filterChip(label string, count func() int, active func() bool, fn func()) ui.Element {
	return ui.Button("").Label(label).Style(
		s.Height(28), s.Padding(0, 11), s.Radius(999), s.FontSize(11.5),
		s.FontWeight(s.Medium), s.Direction(s.Horizontal), s.Gap(6), s.Align(s.Center),
		s.BorderWidth(1), s.BorderColor(s.Palette.Border), s.Background(s.Transparent),
		s.TextColor(s.Palette.TextMuted), s.Cursor(s.CursorPointer),
		s.Dynamic(func() s.Attr {
			if active() {
				return s.Of(
					s.Background(accentSoft()),
					s.BorderColor(s.LightDark(s.RGBA(255, 92, 141, 0.4), s.RGBA(255, 92, 141, 0.4))),
					s.TextColor(accentInk()),
				)
			}
			return s.Attr{}
		}),
	).OnClick(fn).Children(func() {
		ui.Text(label).Style(s.FontSize(11.5))
		ui.Text(func() string { return intString(count()) }).Style(s.FontSize(11.5), s.TextColor(dimText()))
	})
}

var diagIssueWords = []string{"失败", "错误", "无法", "异常", "超时", "denied", "timeout", "panic", "exception", "unauthorized", "not found"}
var diagWarnWords = []string{"警告", "重试", "warning", "retry", "rate limit", "429", "502", "503"}

func logSeverity(entry LogEntry) string {
	text := strings.ToLower(entry.Text)
	for _, word := range diagIssueWords {
		if strings.Contains(text, word) {
			return "error"
		}
	}
	for _, word := range diagWarnWords {
		if strings.Contains(text, word) {
			return "warn"
		}
	}
	return "info"
}

func (a *AppUI) filteredLogs(issuesOnly bool) []LogEntry {
	logs := a.logs.Get()
	if !issuesOnly {
		return logs
	}
	out := make([]LogEntry, 0, len(logs))
	for _, entry := range logs {
		if logSeverity(entry) != "info" {
			out = append(out, entry)
		}
	}
	return out
}

func (a *AppUI) copyDiagnostics(p ProfileView) {
	logs := a.filteredLogs(false)
	if len(logs) > 120 {
		logs = logs[len(logs)-120:]
	}
	status := a.profileStatus(p)
	lines := []string{
		"s3si diagnostics",
		"s3si: " + defaultString(a.appInfo.Version, "—") + " · shell: " + defaultString(a.runtime.Peek().ShellVersion, "—") + " · deno: " + defaultString(a.runtime.Peek().DenoVersion, "—"),
		"platform: " + defaultString(a.appInfo.Platform, "—"),
		"profile: " + p.Name + " (" + p.ID + ")",
		"state: " + status.Label,
		"lastSuccess: " + defaultString(p.LastSuccessAt, "—"),
		"lastError: " + defaultString(p.LastError, "—"),
		"",
	}
	for _, entry := range logs {
		lines = append(lines, fmtClock(a.lang, entry.At)+" ["+entry.Stream+"] "+entry.Text)
	}
	go func() {
		err := a.svc.CopyText(strings.Join(lines, "\n"))
		a.post(func() {
			if err != nil {
				a.report(err)
				return
			}
			a.toast("success", T(a.lang, "diagnostics.copied", nil), "")
		})
	}()
}

func (a *AppUI) clearProfileLogsDeferred(id string) {
	snapshot := a.logs.Peek()
	a.logs.Set(nil)
	cancelled := false
	a.after(6*time.Second, func() {
		if cancelled {
			return
		}
		go func() {
			err := a.svc.ClearLogs(id)
			a.post(func() {
				if err != nil {
					a.logs.Set(snapshot)
					a.report(err)
				}
			})
		}()
	})
	a.toastAction("info", T(a.lang, "logs.cleared", nil), T(a.lang, "common.undo", nil), func() {
		cancelled = true
		a.logs.Set(snapshot)
	})
}
