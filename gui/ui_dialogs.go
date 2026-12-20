package main

import (
	"strings"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

func (a *AppUI) dialogs() {
	a.createDialog()
	a.consentDialog()
	a.loginDialog()
	a.deleteDialog()
	a.updateDialog()
	a.feedbackDialog()
	a.experienceDialog()
	a.diagnosticsDialog()
	a.supportDialog()
	a.battleDetailDialog()
	a.shortcutsDialog()
	a.liveAdvancedDialog()
	a.translationGuideDialog()
	a.liveLogsDialog()
}

func dialogColumn(fn func()) {
	ui.Column().Style(s.Width(s.Fill), s.Gap(14)).Children(fn)
}

func dialogActions(fn func()) {
	ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Gap(8), s.Justify(s.End), s.Wrap(true)).Children(fn)
}

// ------------------------------------------------------------------ create

func (a *AppUI) createDialog() {
	ui.Dialog(a.createOpen, func(panel ui.Element) {
		panel.Label(T(a.lang, "modal.newProfileTitle", nil))
		panel.Style(s.Width(480), s.Radius(20))
		dialogColumn(func() {
			ui.Text(T(a.lang, "modal.newProfileTitle", nil)).Style(styleH2)
			ui.Text(T(a.lang, "modal.newProfileSubtitle", nil)).Style(styleSmallMuted)
			ui.TextInput(a.newName).
				Placeholder(T(a.lang, "settings.namePlaceholder", nil)).
				MaxLength(60).
				OnSubmit(a.createProfile).
				Label(T(a.lang, "modal.name", nil)).
				Focus()
			ui.Text(T(a.lang, "modal.createHint", nil)).Style(styleSmallMuted)
			dialogActions(func() {
				appGhost(T(a.lang, "common.cancel", nil)).Disabled(a.createBusy).OnClick(func() {
					a.createOpen.Set(false)
					a.newName.Set("")
				})
				appPrimary("").Label(T(a.lang, "common.create", nil)).Disabled(a.createBusy).OnClick(a.createProfile).Children(func() {
					ui.Dynamic(func() {
						if a.createBusy.Get() {
							spinner(14)
						} else {
							ui.Icon(iconPlus).Style(icon15)
						}
					})
					ui.Text(T(a.lang, "common.create", nil))
				})
			})
		})
	})
}

func (a *AppUI) createProfile() {
	if a.createBusy.Peek() {
		return
	}
	name := strings.TrimSpace(a.newName.Peek())
	if name == "" {
		name = T(a.lang, "profile.defaultName", nil)
	}
	a.createBusy.Set(true)
	go func() {
		profile, err := a.svc.CreateProfile(name)
		a.post(func() {
			a.createBusy.Set(false)
			if err != nil {
				a.report(err)
				return
			}
			a.newName.Set("")
			a.createOpen.Set(false)
			a.selectProfile(profile.ID)
			a.selectTab(tabSettings)
			a.toast("success", T(a.lang, "nav.created", nil), "")
		})
	}()
}

// ------------------------------------------------------------------ consent

func (a *AppUI) consentDialog() {
	ui.Dialog(a.consentOpen, func(panel ui.Element) {
		panel.Label(T(a.lang, "consent.title", nil))
		panel.Style(s.Width(480), s.Radius(20))
		dialogColumn(func() {
			ui.Row().Style(styleRow).Children(func() {
				ui.Box().Style(
					s.Width(44), s.Height(44), s.Radius(22), s.Align(s.Center), s.Justify(s.Center),
					s.Background(s.RGBA(79, 110, 247, 0.14)),
				).Children(func() {
					ui.Icon(iconShield).Style(s.Width(24), s.Height(24), s.TextColor(s.Palette.Accent))
				})
				ui.Column().Style(s.Gap(2), s.Grow(1)).Children(func() {
					ui.Text(T(a.lang, "consent.title", nil)).Style(styleH2)
					ui.Text(T(a.lang, "consent.subtitle", nil)).Style(styleSmallMuted)
				})
			})
			ui.Text(T(a.lang, "consent.introPrefix", nil) + " nxapi-znca-api" + T(a.lang, "consent.introSuffix", nil)).
				Style(s.Wrap(true))
			textButton("nxapi-znca-api", func() {
				go func() {
					if err := a.svc.OpenURL("https://github.com/samuelthomas2774/nxapi-znca-api"); err != nil {
						a.post(func() { a.report(err) })
					}
				}()
			})
			ui.Text("• " + T(a.lang, "consent.sent", nil)).Style(s.FontSize(13))
			ui.Text("• " + T(a.lang, "consent.notSent", nil)).Style(s.FontSize(13))
			ui.Text(func() string {
				mode := a.runtime.Get().LoginMode
				if mode == LoginModeEmbedded {
					return T(a.lang, "consent.currentMode", nil) + T(a.lang, "loginMode.embedded.label", nil) + T(a.lang, "consent.switchHint", nil)
				}
				return T(a.lang, "consent.currentMode", nil) + T(a.lang, "loginMode.external.label", nil) + T(a.lang, "consent.switchHint", nil)
			}).Style(styleSmallMuted)
			ui.Text(T(a.lang, "consent.remember", nil)).Style(styleSmallMuted)
			dialogActions(func() {
				appGhost(T(a.lang, "common.cancel", nil)).OnClick(func() { a.consentOpen.Set(false) })
				appPrimary("").Label(T(a.lang, "consent.agree", nil)).OnClick(a.acceptConsent).Children(func() {
					ui.Icon(iconCheck).Style(icon15)
					ui.Text(T(a.lang, "consent.agree", nil))
				})
			})
		})
	})
}

func (a *AppUI) acceptConsent() {
	if a.consentFor == nil {
		return
	}
	profile := *a.consentFor
	a.consentOpen.Set(false)
	go func() {
		err := a.svc.AcceptNxapiConsent(profile.ID)
		a.post(func() {
			if err != nil {
				a.report(err)
				return
			}
			a.beginLogin(profile)
		})
	}()
}

func (a *AppUI) startLogin(profile ProfileView) {
	if !profile.NxapiConsent {
		p := profile
		a.consentFor = &p
		a.consentOpen.Set(true)
		return
	}
	a.beginLogin(profile)
}

func (a *AppUI) beginLogin(profile ProfileView) {
	a.loginFor = profile.ID
	a.manualURL.Set("")
	a.loginState.Set(&LoginUpdate{
		ProfileID: profile.ID,
		State:     "waiting",
		Message:   T(a.lang, "backend.loginPreparing", nil),
		Mode:      a.runtime.Peek().LoginMode,
	})
	a.loginOpen.Set(true)
	go func() {
		err := a.svc.Login(profile.ID)
		if err == nil {
			return
		}
		a.post(func() {
			a.loginOpen.Set(false)
			a.report(err)
		})
	}()
}

// ------------------------------------------------------------------ login

func (a *AppUI) loginDialog() {
	ui.Dialog(a.loginOpen, func(panel ui.Element) {
		panel.Label(T(a.lang, "login.title", nil))
		panel.Style(s.Width(480), s.Radius(20))
		ui.Dynamic(func() {
			state := a.loginState.Get()
			if state == nil {
				return
			}
			dialogColumn(func() {
				name := ""
				if p, ok := a.profileLive(state.ProfileID); ok {
					name = p.Name
				}
				ui.Text(T(a.lang, "login.title", nil)).Style(styleH2)
				if name != "" {
					ui.Text(T(a.lang, "login.subtitle", map[string]any{"name": name})).Style(styleSmallMuted)
				}
				ui.Row().Style(
					s.Width(s.Fill), s.Padding(12), s.Radius(10), s.Gap(10), s.Align(s.Start),
					s.Background(s.Palette.Background),
					s.BorderWidth(1), s.BorderColor(s.Palette.Border),
				).Children(func() {
					switch state.State {
					case "waiting", "verifying":
						spinner(20)
					case "success":
						ui.Icon(iconCheck).Style(icon18, s.TextColor(s.Palette.Success))
					case "error":
						ui.Icon(iconAlert).Style(icon18, s.TextColor(s.Palette.Danger))
					default:
						ui.Icon(iconX).Style(icon18, s.TextColor(s.Palette.TextMuted))
					}
					ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
						ui.Text(TB(a.lang, state.Message)).Style(styleBold, s.Wrap(true))
						detail := ""
						switch state.State {
						case "waiting":
							if state.Mode == LoginModeExternal {
								detail = T(a.lang, "login.waitingExternal", nil)
							} else {
								detail = T(a.lang, "login.waitingEmbedded", nil)
							}
						case "success":
							detail = T(a.lang, "login.successDetail", nil)
						}
						if detail != "" {
							ui.Text(detail).Style(styleSmallMuted)
						}
					})
				})

				if state.State == "waiting" {
					if state.URL != "" {
						ui.Button("").Label(func() string {
							if state.Mode == LoginModeExternal {
								return T(a.lang, "login.reopenBrowser", nil)
							}
							return T(a.lang, "login.reopenPage", nil)
						}).Style(styleToolbarButton).OnClick(func() {
							go func() {
								_ = a.svc.OpenURL(state.URL)
							}()
						}).Children(func() {
							ui.Icon(iconExternal).Style(icon15)
							ui.Text(func() string {
								if state.Mode == LoginModeExternal {
									return T(a.lang, "login.reopenBrowser", nil)
								}
								return T(a.lang, "login.reopenPage", nil)
							})
						})
					}
					manual := func() {
						ui.Row().Style(styleInputRow).Children(func() {
							ui.TextInput(a.manualURL).
								Placeholder("npf71b963c1b7b6d119://auth#session_token_code=…").
								OnSubmit(a.submitManualURL).
								Label(T(a.lang, "login.manualHint", nil)).
								Style(s.Grow(1))
							ui.Button(T(a.lang, "common.submit", nil)).Style(styleToolbarButton).
								Disabled(func() bool {
									return a.manualBusy.Get() || strings.TrimSpace(a.manualURL.Get()) == ""
								}).OnClick(a.submitManualURL)
						})
					}
					if state.Mode == LoginModeExternal {
						ui.Column().Style(s.Gap(5)).Children(func() {
							ui.Text(T(a.lang, "login.manualHint", nil)).Style(styleSmallMuted)
							manual()
						})
					} else {
						ui.Collapsible(T(a.lang, "login.manualSummary", nil), ui.NewSignal(false), manual)
					}
				}

				dialogActions(func() {
					if state.State == "waiting" {
						appGhost(T(a.lang, "login.cancel", nil)).OnClick(func() {
							if a.loginFor != "" {
								a.svc.CancelLogin(a.loginFor)
							}
							a.loginOpen.Set(false)
						})
					} else {
						appButton(T(a.lang, "login.close", nil)).OnClick(func() { a.loginOpen.Set(false) })
					}
					if state.State == "error" {
						appPrimary("").Label(T(a.lang, "login.retry", nil)).OnClick(func() {
							if p, ok := a.profileLive(a.loginFor); ok {
								a.beginLogin(p)
							}
						}).Children(func() {
							ui.Icon(iconRefresh).Style(icon15)
							ui.Text(T(a.lang, "login.retry", nil))
						})
					}
				})
			})
		})
	})
}

func (a *AppUI) submitManualURL() {
	state := a.loginState.Peek()
	if state == nil || a.manualBusy.Peek() {
		return
	}
	raw := strings.TrimSpace(a.manualURL.Peek())
	if raw == "" {
		return
	}
	a.manualBusy.Set(true)
	go func() {
		err := a.svc.SubmitLoginURL(state.ProfileID, raw)
		a.post(func() {
			a.manualBusy.Set(false)
			if err != nil {
				a.report(err)
				return
			}
			a.manualURL.Set("")
		})
	}()
}

// ------------------------------------------------------------------ delete

func (a *AppUI) deleteDialog() {
	ui.Dialog(a.deleteOpen, func(panel ui.Element) {
		if a.deleteFor == nil {
			return
		}
		profile := *a.deleteFor
		panel.Label(T(a.lang, "delete.title", map[string]any{"name": profile.Name}))
		panel.Style(s.Width(480), s.Radius(20))
		dialogColumn(func() {
			ui.Text(T(a.lang, "delete.title", map[string]any{"name": profile.Name})).Style(styleH2)
			ui.Text(T(a.lang, "delete.subtitle", nil)).Style(styleSmallMuted)
			ui.Row().Style(
				s.Width(s.Fill), s.Padding(12), s.Radius(10), s.Gap(10), s.Align(s.Start),
				s.Background(s.RGBA(214, 69, 69, 0.08)),
				s.BorderWidth(1), s.BorderColor(s.RGBA(214, 69, 69, 0.28)),
			).Children(func() {
				ui.Icon(iconAlert).Style(icon18, s.TextColor(s.Palette.Danger))
				ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
					ui.Text(T(a.lang, "delete.cannotUndo", nil)).Style(styleBold)
					ui.Text(T(a.lang, "delete.backupHint", nil)).Style(styleSmallMuted)
				})
			})
			dialogActions(func() {
				appGhost(T(a.lang, "common.cancel", nil)).Disabled(a.deleteBusy).OnClick(func() {
					a.deleteOpen.Set(false)
				})
				ui.Button("").Label(T(a.lang, "common.delete", nil)).Style(styleDangerButton).
					Disabled(a.deleteBusy).OnClick(func() {
					if a.deleteBusy.Peek() {
						return
					}
					a.deleteBusy.Set(true)
					id := profile.ID
					go func() {
						err := a.svc.DeleteProfile(id)
						a.post(func() {
							a.deleteBusy.Set(false)
							if err != nil {
								a.report(err)
								return
							}
							a.deleteOpen.Set(false)
							a.toast("info", T(a.lang, "nav.deletedToast", nil), "")
						})
					}()
				}).Children(func() {
					ui.Dynamic(func() {
						if a.deleteBusy.Get() {
							spinner(14)
						} else {
							ui.Icon(iconTrash).Style(icon15)
						}
					})
					ui.Text(T(a.lang, "common.delete", nil))
				})
			})
		})
	})
}

// ------------------------------------------------------------------ update

func (a *AppUI) updateDialog() {
	ui.Dialog(a.updateOpen, func(panel ui.Element) {
		panel.Label(T(a.lang, "update.title", nil))
		windowSize := ui.Current().Size()
		dialogHeight := func() float32 {
			room := windowSize.Get().Height - 48
			if room > 800 {
				room = 800
			}
			if room < 320 {
				room = 320
			}
			return room
		}
		panel.Style(
			s.Width(680), s.MaxWidth(680), s.Radius(20),
			s.Dynamic(func() s.Attr { return s.MaxHeight(dialogHeight()) }),
		)
		runtime := a.runtime.Peek()
		settings := a.matchData.Peek()
		consent := ui.NewSignal(settings.ExperienceProgramConsent)
		accepted := ui.NewSignal(settings.ExperienceProgramConsent == "accepted")
		recordingDir := ui.NewSignal(settings.RecordingDir)
		repairBusy := ui.NewSignal(false)
		saveMatchData := func() {
			// Serialize these small local writes in click order, including
			// blur of the directory field followed immediately by a toggle.
			saved, err := a.svc.SaveMatchDataSettings(MatchDataSettings{
				ExperienceProgramConsent: consent.Peek(),
				RecordingDir:             strings.TrimSpace(recordingDir.Peek()),
			})
			if err != nil {
				prev := a.svc.MatchDataSettings()
				accepted.Set(prev.ExperienceProgramConsent == experienceConsentAccepted)
				consent.Set(prev.ExperienceProgramConsent)
				recordingDir.Set(prev.RecordingDir)
				a.report(err)
				return
			}
			a.syncMatchPreferences(saved)
			a.toast("success", T(a.lang, "update.settingsSaved", nil), "")
		}
		commitRecordingDir := func() {
			if a.matchData.Peek().RecordingDir == strings.TrimSpace(recordingDir.Peek()) {
				return
			}
			saveMatchData()
		}
		ui.ScrollView().Style(
			s.Width(s.Fill),
			s.Dynamic(func() s.Attr { return s.MaxHeight(dialogHeight() - 60) }),
		).Children(func() {
			ui.Column().Style(s.Width(s.Fill), s.Gap(12)).Children(func() {
				ui.Row().Style(
					s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start),
					s.Justify(s.SpaceBetween), s.Gap(10),
				).Children(func() {
					ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
						ui.Text(T(a.lang, "update.title", nil)).Style(styleH2)
						ui.Text(T(a.lang, "update.subtitle", nil)).Style(styleSmallMuted)
					})
					iconButton(T(a.lang, "common.close", nil), iconX, func() { a.updateOpen.Set(false) })
				})

				// 1. General preferences: language, close action, then recording folder.
				ui.Column().Style(s.Gap(14)).Children(func() {
					sectionHeading(T(a.lang, "update.generalSection", nil), "")
					ui.Row().Style(
						s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center),
						s.Justify(s.SpaceBetween), s.Gap(16), s.Wrap(true),
					).Children(func() {
						ui.Column().Style(s.Gap(2), s.Grow(1), s.Basis(220)).Children(func() {
							ui.Text(T(a.lang, "update.languageSection", nil)).Style(s.FontSize(12.5), s.FontWeight(s.Semibold))
							ui.Text(T(a.lang, "update.languageHint", nil)).Style(styleSmallMuted, s.Wrap(true))
						})
						prefs := []string{"system", LanguageZhCN, LanguageJa, LanguageEn}
						selected := runtime.LanguagePreference
						if !isLanguagePreference(selected) {
							selected = "system"
						}
						labels := []string{
							T(a.lang, "update.languageSystem", nil),
							"简体中文", "日本語", "English",
						}
						initial := labels[0]
						if selected != "system" {
							initial = languageLabel[selected]
						}
						labelSig := ui.NewSignal(initial)
						ui.Select(labelSig, labels).Label(T(a.lang, "update.languageSection", nil)).OnChange(func() {
							for i, label := range labels {
								if label == labelSig.Peek() {
									a.changeLanguage(prefs[i])
									return
								}
							}
						}).Style(s.Width(190))
					})
					ui.Row().Style(
						s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center),
						s.Justify(s.SpaceBetween), s.Gap(16), s.Wrap(true),
					).Children(func() {
						ui.Column().Style(s.Gap(2), s.Grow(1), s.Basis(220)).Children(func() {
							ui.Text(T(a.lang, "update.closeActionSection", nil)).Style(s.FontSize(12.5), s.FontWeight(s.Semibold))
							ui.Text(T(a.lang, "update.closeActionHint", nil)).Style(styleSmallMuted, s.Wrap(true))
						})
						closeLabels := []string{
							T(a.lang, "update.closeActionTray", nil),
							T(a.lang, "update.closeActionQuit", nil),
						}
						initialClose := closeLabels[0]
						if normalizeCloseAction(runtime.CloseAction) == closeActionQuit {
							initialClose = closeLabels[1]
						}
						closeSig := ui.NewSignal(initialClose)
						ui.Select(closeSig, closeLabels).Label(T(a.lang, "update.closeActionSection", nil)).OnChange(func() {
							action := closeActionTray
							if closeSig.Peek() == closeLabels[1] {
								action = closeActionQuit
							}
							a.changeCloseAction(action)
						}).Style(s.Width(190))
					})
					ui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
						ui.Column().Style(s.Gap(2)).Children(func() {
							ui.Text(T(a.lang, "settings.matchData.recordingDir", nil)).Style(s.FontSize(12.5), s.FontWeight(s.Semibold))
							ui.Text(T(a.lang, "settings.matchData.recordingDirHint", nil)).Style(styleSmallMuted, s.Wrap(true))
						})
						ui.Row().Style(styleInputRow).Children(func() {
							ui.TextInput(recordingDir).Placeholder("~/Videos/Splatoon").
								OnSubmit(commitRecordingDir).
								OnFocus(func(focused bool) {
									if !focused {
										commitRecordingDir()
									}
								}).
								Label(T(a.lang, "settings.matchData.recordingDir", nil)).
								Style(s.Grow(1), s.MinWidth(220))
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
											commitRecordingDir()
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

				divider()

				// 2. Experience program: one clean toggle, no nested cards.
				ui.Column().Style(s.Gap(10)).Children(func() {
					sectionHeading(T(a.lang, "settings.matchData.title", nil), "")
					ui.Row().Style(
						s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center),
						s.Justify(s.SpaceBetween), s.Gap(12), s.Wrap(true),
					).Children(func() {
						ui.Column().Style(s.Gap(4), s.Grow(1), s.Basis(260)).Children(func() {
							ui.Switch(accepted, T(a.lang, "settings.matchData.telemetry", nil)).OnChange(func() {
								if accepted.Peek() {
									consent.Set("accepted")
								} else {
									consent.Set("declined")
								}
								saveMatchData()
							})
							ui.Text(func() string {
								if accepted.Get() {
									return T(a.lang, "settings.matchData.telemetryOn", nil)
								}
								return T(a.lang, "settings.matchData.telemetryOff", nil)
							}).Style(styleSmallMuted)
						})
						ui.Row().Style(styleRow).Children(func() {

							ui.Text(T(a.lang, "settings.matchData.autoSave", nil)).Style(styleTiny)
						})
					})
					ui.Text(T(a.lang, "settings.matchData.privacy", nil)).Style(styleSmallMuted)
				})

				divider()

				// 3. About & updates; raw runtime details stay tucked away.
				ui.Column().Style(s.Gap(8)).Children(func() {
					sectionHeading(T(a.lang, "update.aboutSection", nil), "")
					ui.Row().Style(
						s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start),
						s.Justify(s.SpaceBetween), s.Gap(12), s.Wrap(true),
					).Children(func() {
						ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
							ui.Text(T(a.lang, "update.guiVersion", nil)).Style(styleFieldLabel)
							ui.Text("v" + defaultString(runtime.ShellVersion, "0.0.0")).Style(styleH3)
							ui.Text(T(a.lang, "update.guiVersionHint", nil)).Style(styleSmallMuted)
						})
						ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
							ui.Button("").Label(T(a.lang, "update.checkShell", nil)).Style(styleToolbarButton).OnClick(func() {
								a.svc.CheckGUIUpdate()
								a.updateOpen.Set(false)
							}).Children(func() {
								ui.Icon(iconRefresh).Style(icon15)
								ui.Text(T(a.lang, "update.checkShell", nil))
							})
							ui.Button("").Label(T(a.lang, "update.openDataDir", nil)).Style(styleToolbarButton).OnClick(func() {
								go func() {
									if err := a.svc.OpenDataDir(); err != nil {
										a.post(func() { a.report(err) })
									}
								}()
							}).Children(func() {
								ui.Icon(iconFolder).Style(icon15)
								ui.Text(T(a.lang, "update.openDataDir", nil))
							})
						})
					})
					divider()
					ui.Row().Style(
						s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center),
						s.Justify(s.SpaceBetween), s.Gap(16), s.Wrap(true),
					).Children(func() {
						ui.Column().Style(s.Gap(2), s.Grow(1), s.Basis(260)).Children(func() {
							ui.Text(T(a.lang, "update.repairTitle", nil)).Style(s.FontSize(12.5), s.FontWeight(s.Semibold))
							ui.Text(func() string {
								if a.liveRunning() {
									return T(a.lang, "update.repairActive", nil)
								}
								return T(a.lang, "update.repairHint", nil)
							}).Style(styleSmallMuted, s.Wrap(true))
						})
						appGhost("").Label(T(a.lang, "update.repairButton", nil)).Disabled(func() bool { return repairBusy.Get() || a.liveRunning() }).OnClick(func() {
							if repairBusy.Peek() {
								return
							}
							repairBusy.Set(true)
							go func() {
								_, err := a.svc.RepairDataDir()
								a.post(func() {
									repairBusy.Set(false)
									if err != nil {
										a.report(err)
										return
									}
									a.notify("success", T(a.lang, "update.repairDone", nil))
								})
							}()
						}).Children(func() {
							ui.Dynamic(func() {
								if repairBusy.Get() {
									spinner(14)
								} else {
									ui.Icon(iconShield).Style(icon15)
								}
							})
							ui.Text(T(a.lang, "update.repairButton", nil))
						})
					})
					ui.Collapsible(T(a.lang, "settings.techDetails", nil), ui.NewSignal(false), func() {
						ui.Column().Style(s.Gap(4)).Children(func() {
							kvRow("Deno", func() string {
								return defaultString(runtime.DenoVersion, T(a.lang, "common.unknown", nil))
							})
							kvRow(T(a.lang, "update.dataDir", nil), func() string {
								return defaultString(runtime.DataDir, "—")
							})
						})
					})
				})
			})
		})
	})
}

func kvRow(label string, value func() string) {
	ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Gap(12), s.Align(s.Start)).Children(func() {
		ui.Text(label).Style(s.Width(110), styleFieldLabel)
		ui.Text(value).Style(styleMono, s.TextColor(s.Palette.TextMuted), s.Grow(1))
	})
}
