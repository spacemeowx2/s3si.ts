package main

import (
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// openSupport shows the "send logs" dialog. profileID is empty when the report
// is started from the Live page; diagnostics pass the profile it was opened
// for so the uploader log rides along with the live log.
func (a *AppUI) openSupport(profileID string) {
	a.supportProfile = profileID
	a.supportOpen.Set(true)
}

func (a *AppUI) supportDialog() {
	ui.Dialog(a.supportOpen, func(panel ui.Element) {
		panel.Label(T(a.lang, "support.title", nil))
		panel.Style(s.Width(520), s.MaxWidth(520), s.Radius(20))
		note := ui.NewSignal("")
		busy := ui.NewSignal(false)
		reportID := ui.NewSignal("")
		logLines := ui.NewSignal(0)
		ui.Column().Style(s.Width(s.Fill), s.Gap(12)).Children(func() {
			ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start), s.Justify(s.SpaceBetween), s.Gap(10)).Children(func() {
				ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
					ui.Text(T(a.lang, "support.title", nil)).Style(styleH2)
					ui.Text(T(a.lang, "support.subtitle", nil)).Style(styleSmallMuted)
				})
				iconButton(T(a.lang, "common.close", nil), iconX, func() { a.supportOpen.Set(false) })
			})
			ui.Show(func() bool { return reportID.Get() == "" }, func() {
				ui.Row().Style(styleRow).Children(func() {
					ui.Icon(iconUpload).Style(icon15, s.TextColor(dimText()))
					ui.Text(T(a.lang, "support.privacy", nil)).Style(styleTiny, s.Grow(1), s.Wrap(true))
				})
				ui.Row().Style(s.Width(s.Fill)).Children(func() {
					formField(T(a.lang, "support.note", nil), 0, func() {
						ui.TextArea(note).Placeholder(T(a.lang, "support.notePlaceholder", nil)).Style(s.Height(84))
					})
				})
				dialogActions(func() {
					appGhost(T(a.lang, "common.cancel", nil)).Disabled(busy).OnClick(func() {
						a.supportOpen.Set(false)
					})
					appPrimary("").Disabled(busy).OnClick(func() {
						if busy.Peek() {
							return
						}
						busy.Set(true)
						input := SupportReportInput{Note: note.Peek(), ProfileID: a.supportProfile}
						go func() {
							result, err := a.svc.SubmitSupportReport(input)
							a.post(func() {
								busy.Set(false)
								if err != nil {
									a.report(err)
									return
								}
								logLines.Set(result.LogLines)
								reportID.Set(result.ReportID)
							})
						}()
					}).Children(func() {
						ui.Dynamic(func() {
							if busy.Get() {
								spinner(14)
							} else {
								ui.Icon(iconUpload).Style(icon15)
							}
						})
						ui.Text(func() string {
							if busy.Get() {
								return T(a.lang, "support.sending", nil)
							}
							return T(a.lang, "support.submit", nil)
						})
					})
				})
			})
			ui.Show(func() bool { return reportID.Get() != "" }, func() {
				ui.Row().Style(
					s.Width(s.Fill), s.Gap(10), s.Align(s.Center), s.Padding(12, 14), s.Radius(10),
					s.Background(toneSoft("ok")),
				).Children(func() {
					ui.Icon(iconCheck).Style(icon16, s.TextColor(s.Palette.Success))
					ui.Text(T(a.lang, "support.sent", nil)).Style(s.FontSize(12.5), s.Grow(1), s.Wrap(true))
				})
				ui.Column().Style(s.Gap(4)).Children(func() {
					ui.Text(T(a.lang, "support.reportIdLabel", nil)).Style(styleFieldLabel)
					ui.Row().Style(s.Gap(8), s.Align(s.Center)).Children(func() {
						ui.Text(reportID.Peek()).Style(
							s.Font("monospace"), s.FontSize(12.5), s.Grow(1),
							s.Padding(8, 10), s.Radius(8),
							s.Background(s.LightDark(s.Hex("#f2f4f8"), s.Hex("#151a23"))),
						)
						ui.Button(T(a.lang, "support.copyId", nil)).Style(styleToolbarButton).OnClick(func() {
							id := reportID.Peek()
							go func() {
								err := a.svc.CopyText(id)
								a.post(func() {
									if err != nil {
										a.report(err)
										return
									}
									a.toast("success", T(a.lang, "support.copied", nil), "")
								})
							}()
						}).Children(func() {
							ui.Icon(iconCopy).Style(icon15)
							ui.Text(T(a.lang, "support.copyId", nil))
						})
					})
				})
				ui.Text(T(a.lang, "support.hintAfter", map[string]any{"lines": logLines.Peek()})).Style(styleTiny)
				dialogActions(func() {
					appPrimary(T(a.lang, "common.close", nil)).OnClick(func() {
						a.supportOpen.Set(false)
					})
				})
			})
		})
	})
}
