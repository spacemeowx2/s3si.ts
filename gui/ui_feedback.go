package main

import (
	"fmt"
	"strings"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

var feedbackReasonKeys = []struct {
	id  string
	key string
}{
	{"missed_kill", "live.feedback.reason.missedKill"},
	{"extra_kill", "live.feedback.reason.extraKill"},
	{"assist_wrong", "live.feedback.reason.assistWrong"},
	{"death_wrong", "live.feedback.reason.deathWrong"},
	{"map_context_wrong", "live.feedback.reason.mapContextWrong"},
	{"other", "live.feedback.reason.other"},
}

func (a *AppUI) loadRecentMatches() {
	go func() {
		list := a.svc.LiveMatches()
		a.post(func() {
			a.matches.Set(list)
			a.matchesLoading.Set(false)
		})
	}()
}

// applyMatchData stores the Settings slice and, only on the explicit first-run
// load, asks once when no choice was saved yet. Opening Settings later must
// never re-trigger the consent alert.
func (a *AppUI) applyMatchData(settings MatchDataSettings, prompt bool) {
	a.matchData.Set(settings)
	if settings.ExperienceProgramConsent == experienceConsentUnset {
		if prompt && !a.experiencePrompted {
			a.experiencePrompted = true
			a.experienceOpen.Set(true)
		}
		return
	}
	a.experiencePrompted = true
}

func (a *AppUI) loadMatchData(prompt bool) {
	settings := a.svc.MatchDataSettings()
	a.post(func() {
		a.applyMatchData(settings, prompt)
	})
}

func (a *AppUI) recentMatchesCard() {
	ui.Column().Style(styleCardStyle).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start), s.Justify(s.SpaceBetween), s.Wrap(true)).Children(func() {
			ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
				ui.Text(T(a.lang, "live.recent.title", nil)).Style(styleH3)
				ui.Text(T(a.lang, "live.recent.hint", nil)).Style(styleSmallMuted)
			})
			ui.Button("").Label(T(a.lang, "live.refresh", nil)).Style(styleToolbarButton).OnClick(a.loadRecentMatches).Children(func() {
				ui.Icon(iconRefresh).Style(icon15)
				ui.Text(T(a.lang, "live.refresh", nil))
			})
		})
		ui.Show(func() bool { return a.matchesLoading.Get() }, func() {
			ui.Row().Style(s.Padding(14), s.Align(s.Center), s.Justify(s.Center)).Children(func() {
				spinner(20)
			})
		})
		ui.Show(func() bool {
			return !a.matchesLoading.Get() && len(a.matches.Get()) == 0
		}, func() {
			ui.Row().Style(
				s.Padding(14, 16), s.Gap(12), s.Radius(10),
				s.Background(s.LightDark(s.Hex("#f7f8fb"), s.Hex("#151a23"))),
				s.BorderWidth(1), s.BorderColor(s.Palette.Border), s.BorderStyle(s.Dashed),
			).Children(func() {
				ui.Icon(iconBroadcast).Style(icon18, s.TextColor(dimText()))
				ui.Column().Style(s.Gap(2), s.Grow(1)).Children(func() {
					ui.Text(T(a.lang, "live.recent.emptyTitle", nil)).Style(s.FontWeight(s.Semibold))
					ui.Text(T(a.lang, "live.recent.emptyHint", nil)).Style(styleTiny)
				})
			})
		})
		ui.Show(func() bool { return len(a.matches.Get()) > 0 }, func() {
			ui.Column().Style(s.Width(s.Fill), s.Gap(0)).Children(func() {
				ui.For(a.matches, func(m RecentMatch) string { return m.SampleID }, func(m RecentMatch) {
					a.recentMatchRow(m)
				})
			})
		})
		ui.Row().Style(
			s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center),
			s.Justify(s.SpaceBetween), s.Gap(8), s.Wrap(true), s.Padding(10, 0, 0, 0),
			s.BorderWidth(1, 0, 0, 0), s.BorderColor(s.Palette.Border),
		).Children(func() {
			ui.Text(T(a.lang, "live.recent.privacy", nil)).Style(styleTiny, s.Grow(1))
			textButton(T(a.lang, "live.recent.manage", nil), func() { a.openUpdate() })
		})
	})
}

func (a *AppUI) recentMatchRow(m RecentMatch) {
	truth := m.Truth
	diffs := m.Diffs
	hasDiff := false
	for _, diff := range diffs {
		if !diff.Match {
			hasDiff = true
			break
		}
	}
	autoReported := truth != nil && hasDiff && m.Telemetry == "sent"

	resultText := T(a.lang, "live.recent.pending", nil)
	tone := "idle"
	if truth != nil {
		switch truth.Result {
		case "WIN":
			resultText = T(a.lang, "live.recent.win", nil)
			tone = "ok"
		case "LOSE":
			resultText = T(a.lang, "live.recent.lose", nil)
			tone = "error"
		default:
			resultText = defaultString(truth.Result, T(a.lang, "live.recent.unknown", nil))
			tone = "warn"
		}
	}
	statusText := T(a.lang, "live.recent.pending", nil)
	statusTone := "idle"
	if autoReported {
		statusText = T(a.lang, "live.recent.autoReported", nil)
		statusTone = "ok"
	} else if truth != nil {
		statusText = T(a.lang, "live.recent.aligned", nil)
		statusTone = "warn"
	}

	title := T(a.lang, "live.recent.recognizedMatch", nil)
	if truth != nil {
		parts := []string{}
		if truth.Stage != "" {
			parts = append(parts, TB(a.lang, truth.Stage))
		}
		if truth.Rule != "" {
			parts = append(parts, TB(a.lang, truth.Rule))
		}
		if len(parts) > 0 {
			title = strings.Join(parts, " · ")
		}
	}

	ui.Row().Style(
		s.Width(s.Fill), s.Padding(10, 0), s.Gap(12),
		s.Direction(s.Horizontal), s.Align(s.Center),
		s.BorderWidth(1, 0, 0, 0), s.BorderColor(s.Palette.Border),
	).Children(func() {
		ui.Row().Style(
			s.Width(62), s.Height(26), s.Radius(8), s.NoShrink(true),
			s.Background(toneSoft(tone)), s.TextColor(toneColor(tone)),
			s.Align(s.Center), s.Justify(s.Center),
		).Children(func() {
			ui.Text(resultText).Style(s.FontSize(11), s.FontWeight(s.Bold))
		})
		ui.Column().Style(s.Gap(2), s.Grow(1), s.MinWidth(140)).Children(func() {
			ui.Row().Style(styleRow).Children(func() {
				ui.Text(title).Style(s.FontSize(12.5), s.FontWeight(s.Semibold), s.NoWrap(true), s.Ellipsis("…"))
				if truth != nil && truth.Weapon != "" {
					ui.Text(TB(a.lang, truth.Weapon)).Style(styleTiny, s.TextColor(dimText()))
				}
			})
			ui.Text(fmtDateTime(a.lang, m.StartedAt) + " · " + T(a.lang, "live.recent.team", map[string]any{
				"kills": m.TeamKills, "deaths": m.TeamDeaths,
			})).Style(styleTiny)
		})
		ui.Column().Style(s.Gap(2), s.Width(120), s.NoShrink(true)).Children(func() {
			ui.Text(fmt.Sprintf("%d / %d / %d", m.Recognized.Kills, m.Recognized.Deaths, m.Recognized.Assists)).
				Style(s.FontSize(12.5), s.FontWeight(s.Semibold), s.NoWrap(true))
			switch {
			case truth == nil:
				ui.Text(T(a.lang, "live.recent.waitingAlign", nil)).Style(styleTiny)
			case !hasDiff:
				ui.Row().Style(styleRow).Children(func() {
					ui.Icon(iconCheck).Style(icon14, s.TextColor(s.Palette.Success))
					ui.Text(T(a.lang, "live.recent.exact", nil)).Style(styleTiny)
				})
			default:
				ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
					ui.Text(T(a.lang, "live.recent.truth", nil)).Style(styleTiny)
					for _, diff := range diffs {
						if diff.Match {
							continue
						}
						label := "K"
						if diff.Field == "deaths" {
							label = "D"
						} else if diff.Field == "assists" {
							label = "A"
						}
						sign := ""
						if diff.Delta > 0 {
							sign = "+"
						}
						ui.Text(label+" "+sign+fmt.Sprint(diff.Delta)).Style(
							s.FontSize(10.5), s.FontWeight(s.Semibold),
							s.TextColor(s.Palette.Warning),
						)
					}
				})
			}
		})
		ui.Column().Style(s.Gap(4), s.Width(98), s.NoShrink(true)).Children(func() {
			ui.Row().Style(styleRow).Children(func() {
				statusDot(statusTone)
				ui.Text(statusText).Style(s.FontSize(10.5), s.TextColor(dimText()), s.NoWrap(true))
			})
			textButton(func() string {
				if autoReported {
					return T(a.lang, "live.recent.details", nil)
				}
				return T(a.lang, "live.recent.feedback", nil)
			}(), func() { a.feedbackMatch.Set(&m) })
		})
	})
}

func feedbackReasonsFromDiffs(diffs []MatchFieldDiff) map[string]bool {
	out := map[string]bool{}
	for _, diff := range diffs {
		if diff.Match {
			continue
		}
		switch diff.Field {
		case "kills":
			if diff.Delta < 0 {
				out["missed_kill"] = true
			} else {
				out["extra_kill"] = true
			}
		case "assists":
			out["assist_wrong"] = true
		case "deaths":
			out["death_wrong"] = true
		}
	}
	return out
}

func (a *AppUI) feedbackDialog() {
	ui.DialogFor(a.feedbackMatch, func(match *RecentMatch, panel ui.Element) {
		autoReported := match.Telemetry == "sent" && func() bool {
			for _, diff := range match.Diffs {
				if !diff.Match {
					return true
				}
			}
			return false
		}()
		panel.Label(T(a.lang, "live.feedback.title", nil))
		panel.Style(s.Width(540), s.MaxWidth(540), s.Radius(20))
		reasons := feedbackReasonsFromDiffs(match.Diffs)
		reasonSignals := map[string]*ui.Signal[bool]{}
		for _, reason := range feedbackReasonKeys {
			reasonSignals[reason.id] = ui.NewSignal(reasons[reason.id])
		}
		note := ui.NewSignal("")
		vodURL := ui.NewSignal("")
		vodTime := ui.NewSignal("")
		busy := ui.NewSignal(false)
		ui.Column().Style(s.Width(s.Fill), s.Gap(12)).Children(func() {
			ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start), s.Justify(s.SpaceBetween), s.Gap(10)).Children(func() {
				ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
					ui.Text(func() string {
						if autoReported {
							return T(a.lang, "live.feedback.titleDetails", nil)
						}
						return T(a.lang, "live.feedback.title", nil)
					}).Style(styleH2)
					ui.Text(func() string {
						if autoReported {
							return T(a.lang, "live.feedback.subtitleDetails", nil)
						}
						return T(a.lang, "live.feedback.subtitle", nil)
					}).Style(styleSmallMuted)
				})
				iconButton(T(a.lang, "common.close", nil), iconX, func() { a.feedbackMatch.Set(nil) })
			})
			ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
				ui.Column().Style(s.Gap(2), s.Grow(1)).Children(func() {
					ui.Text(T(a.lang, "live.feedback.recognized", nil)).Style(styleTiny)
					ui.Text(fmt.Sprintf("K %d / D %d / A %d", match.Recognized.Kills, match.Recognized.Deaths, match.Recognized.Assists)).
						Style(s.FontWeight(s.Semibold))
				})
				if match.Truth != nil {
					ui.Column().Style(s.Gap(2), s.Grow(1)).Children(func() {
						ui.Text(T(a.lang, "live.feedback.truth", nil)).Style(styleTiny)
						ui.Text(fmt.Sprintf("K %d / D %d / A %d", match.Truth.Kills, match.Truth.Deaths, match.Truth.Assists)).
							Style(s.FontWeight(s.Semibold))
					})
				}
			})
			ui.Show(func() bool { return autoReported }, func() {
				ui.Row().Style(s.Gap(7), s.Align(s.Start)).Children(func() {
					ui.Icon(iconCheck).Style(icon15, s.TextColor(s.Palette.Success), s.MarginTop(1))
					ui.Text(T(a.lang, "live.feedback.autoNote", nil)).Style(s.FontSize(11.5), s.TextColor(s.Palette.Success), s.Grow(1), s.Wrap(true))
				})
			})
			ui.Text(T(a.lang, "live.feedback.reasons", nil)).Style(styleFieldLabel)
			ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Wrap(true)).Children(func() {
				for _, reason := range feedbackReasonKeys {
					sig := reasonSignals[reason.id]
					ui.Checkbox(sig, T(a.lang, reason.key, nil)).OnChange(func() {})
				}
			})
			ui.Row().Style(s.Width(s.Fill)).Children(func() {
				formField(T(a.lang, "live.feedback.note", nil), 0, func() {
					ui.TextArea(note).Placeholder(T(a.lang, "live.feedback.notePlaceholder", nil)).Style(s.Height(76))
				})
			})
			ui.Row().Style(s.Width(s.Fill), s.Gap(10), s.Wrap(true)).Children(func() {
				formField(T(a.lang, "live.feedback.vodUrl", nil), 300, func() {
					ui.TextInput(vodURL).Placeholder("https://www.bilibili.com/video/…")
				})
				formField(T(a.lang, "live.feedback.vodTime", nil), 120, func() {
					ui.TextInput(vodTime).Placeholder("12:34")
				})
			})
			ui.Text(T(a.lang, "live.feedback.vodHint", nil)).Style(styleTiny)
			dialogActions(func() {
				appGhost(T(a.lang, "common.cancel", nil)).Disabled(busy).OnClick(func() {
					a.feedbackMatch.Set(nil)
				})
				appPrimary("").Disabled(busy).OnClick(func() {
					if busy.Peek() {
						return
					}
					busy.Set(true)
					selected := []string{}
					for _, reason := range feedbackReasonKeys {
						if reasonSignals[reason.id].Peek() {
							selected = append(selected, reason.id)
						}
					}
					input := MatchFeedbackInput{
						SampleID: match.SampleID, Reasons: selected,
						Note: note.Peek(), VodURL: vodURL.Peek(), VodTimestamp: vodTime.Peek(),
					}
					go func() {
						result, err := a.svc.SubmitMatchFeedback(input)
						a.post(func() {
							busy.Set(false)
							if err != nil {
								a.report(err)
								return
							}
							a.feedbackMatch.Set(nil)
							a.loadRecentMatches()
							key := "live.feedback.submitted"
							if result.Status == "duplicate" {
								key = "live.feedback.duplicate"
							}
							a.toast("success", T(a.lang, key, nil), "")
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
					ui.Text(func() string {
						if busy.Get() {
							return T(a.lang, "live.feedback.sending", nil)
						}
						if autoReported {
							return T(a.lang, "live.feedback.submitDetails", nil)
						}
						return T(a.lang, "live.feedback.submit", nil)
					})
				})
			})
		})
	})
}

func (a *AppUI) experienceDialog() {
	message := T(a.lang, "experience.intro", nil) + "\n\n• " +
		T(a.lang, "experience.pointAccuracy", nil) + "\n• " +
		T(a.lang, "experience.pointStats", nil) + "\n• " +
		T(a.lang, "experience.pointPrivacy", nil) + "\n• " +
		T(a.lang, "experience.pointLeave", nil)
	ui.AlertDialog(a.experienceOpen,
		T(a.lang, "experience.title", nil), message,
		ui.AlertButton{Label: T(a.lang, "experience.decline", nil), OnClick: func() {
			a.saveExperienceConsent("declined")
		}},
		ui.AlertButton{Label: T(a.lang, "experience.accept", nil), OnClick: func() {
			a.saveExperienceConsent("accepted")
		}},
	)
}

func (a *AppUI) saveExperienceConsent(consent string) {
	a.experiencePrompted = true
	go func() {
		settings, err := a.svc.SetExperienceProgramConsent(consent)
		a.post(func() {
			if err != nil {
				a.report(err)
				return
			}
			a.experiencePrompted = true
			a.applyMatchData(settings, false)
			// Keep the Live settings snapshot in sync so a later debounced
			// save cannot write the old "unset" consent back to live.json.
			if cur := a.liveSettings.Peek(); cur != nil {
				next := *cur
				next.ExperienceProgramConsent = settings.ExperienceProgramConsent
				a.liveSettings.Set(&next)
			}
		})
	}()
}

func (a *AppUI) matchDataSection() {
	ui.Dynamic(func() {
		settings := a.matchData.Get()
		consent := ui.NewSignal(settings.ExperienceProgramConsent)
		accepted := ui.NewSignal(settings.ExperienceProgramConsent == "accepted")
		recordingDir := ui.NewSignal(settings.RecordingDir)
		busy := ui.NewSignal(false)
		cardTitled(T(a.lang, "settings.matchData.title", nil), T(a.lang, "settings.matchData.hint", nil), func() {
			ui.Switch(accepted, T(a.lang, "settings.matchData.telemetry", nil)).OnChange(func() {
				if accepted.Peek() {
					consent.Set("accepted")
				} else {
					consent.Set("declined")
				}
			})
			ui.Text(func() string {
				if accepted.Get() {
					return T(a.lang, "settings.matchData.telemetryOn", nil)
				}
				return T(a.lang, "settings.matchData.telemetryOff", nil)
			}).Style(styleSmallMuted)
			ui.Row().Style(s.Width(s.Fill)).Children(func() {
				formField(T(a.lang, "settings.matchData.recordingDir", nil), 0, func() {
					ui.Row().Style(styleInputRow).Children(func() {
						ui.TextInput(recordingDir).Placeholder("~/Videos/Splatoon").Style(s.Grow(1), s.MinWidth(240))
						ui.Button("").Label(T(a.lang, "settings.matchData.pickDir", nil)).Style(styleToolbarButton).OnClick(func() {
							go func() {
								dir, err := a.svc.PickRecordingDir()
								a.post(func() {
									if err != nil {
										if !isCancelError(err) {
											a.report(err)
										}
										return
									}
									if dir != "" {
										recordingDir.Set(dir)
									}
								})
							}()
						}).Children(func() {
							ui.Icon(iconFolder).Style(icon15)
							ui.Text(T(a.lang, "settings.matchData.pickDir", nil))
						})
					})
				})
			})
			ui.Text(T(a.lang, "settings.matchData.recordingDirHint", nil)).Style(styleTiny)
			ui.Text(T(a.lang, "settings.matchData.privacy", nil)).Style(styleSmallMuted)
			ui.Row().Style(styleRow).Children(func() {
				appSmall("").Disabled(busy).OnClick(func() {
					if busy.Peek() {
						return
					}
					busy.Set(true)
					go func() {
						saved, err := a.svc.SaveMatchDataSettings(MatchDataSettings{
							ExperienceProgramConsent: consent.Peek(),
							RecordingDir:             strings.TrimSpace(recordingDir.Peek()),
						})
						a.post(func() {
							busy.Set(false)
							if err != nil {
								a.report(err)
								return
							}
							a.syncMatchPreferences(saved)
							a.toast("success", T(a.lang, "update.settingsSaved", nil), "")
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
					ui.Text(T(a.lang, "common.save", nil))
				})
			})
		})
	})
}

func (a *AppUI) syncMatchPreferences(saved MatchDataSettings) {
	a.matchData.Set(saved)
	if current := a.liveSettings.Peek(); current != nil {
		next := *current
		next.ExperienceProgramConsent = saved.ExperienceProgramConsent
		next.RecordingDir = saved.RecordingDir
		a.liveSettings.Set(&next)
	}
}
