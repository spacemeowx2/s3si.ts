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
	a.paletteDialog()
	a.shortcutsDialog()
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
					case "waiting":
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
				ui.Button("").Label(T(a.lang, "common.delete", nil)).Style(
					s.Background(s.Palette.Danger), s.TextColor(s.Palette.AccentText),
				).Disabled(a.deleteBusy).OnClick(func() {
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
		panel.Style(s.Width(760), s.MaxWidth(760), s.MaxHeight(680), s.Radius(20))
		runtime := a.runtime.Peek()
		repo := ui.NewSignal(runtime.Repo)
		auto := ui.NewSignal(runtime.AutoCheckUpdate)
		ui.ScrollView().Style(s.Width(s.Fill), s.MaxHeight(600)).Children(func() {
			ui.Column().Style(s.Width(s.Fill), s.Gap(12)).Children(func() {
				ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start), s.Justify(s.SpaceBetween), s.Gap(10)).Children(func() {
					ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
						ui.Text(T(a.lang, "update.title", nil)).Style(styleH2)
						ui.Text(T(a.lang, "update.subtitle", nil)).Style(styleSmallMuted)
					})
					iconButton(T(a.lang, "common.close", nil), iconX, func() { a.updateOpen.Set(false) })
				})

				a.matchDataSection()

				card(func() {
					ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start), s.Justify(s.SpaceBetween)).Children(func() {
						ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
							ui.Text(T(a.lang, "update.runtimeTitle", nil)).Style(styleFieldLabel)
							ui.Text(func() string {
								v := a.runtime.Get().S3siVersion
								if v == "" {
									return "s3si " + T(a.lang, "update.notInstalled", nil)
								}
								return "s3si " + v
							}).Style(styleH3)
							ui.Text(func() string {
								source := a.runtime.Get().S3siSource
								if source == "" {
									return T(a.lang, "update.waitingInit", nil)
								}
								return TB(a.lang, source)
							}).Style(styleSmallMuted)
						})
						ui.Row().Style(styleBadge, s.Align(s.Center), s.Justify(s.Center)).Children(func() {
							ui.Text(func() string {
								if a.runtime.Get().UpdateAvailable {
									return T(a.lang, "update.hasUpdate", nil)
								}
								return T(a.lang, "update.ready", nil)
							}).Style(s.FontSize(11), s.FontWeight(s.Semibold))
						})
					})
					kvRow("Deno", func() string { return defaultString(a.runtime.Get().DenoVersion, T(a.lang, "common.unknown", nil)) })
					kvRow("GUI", func() string { return "v" + defaultString(a.runtime.Get().ShellVersion, "0.0.0") })
					kvRow(T(a.lang, "update.denoPath", nil), func() string { return defaultString(a.runtime.Get().DenoPath, "—") })
					kvRow(T(a.lang, "update.s3siPath", nil), func() string { return defaultString(a.runtime.Get().S3siPath, "—") })
					kvRow(T(a.lang, "update.dataDir", nil), func() string { return defaultString(a.runtime.Get().DataDir, "—") })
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

				cardTitled(T(a.lang, "update.loginSection", nil), "", func() {
					external := T(a.lang, "loginMode.external.label", nil)
					embedded := T(a.lang, "loginMode.embedded.label", nil)
					initial := external
					if runtime.LoginMode == LoginModeEmbedded {
						initial = embedded
					}
					mode := ui.NewSignal(initial)
					ui.Select(mode, []string{external, embedded}).OnChange(func() {
						if mode.Peek() == embedded {
							a.changeLoginMode(LoginModeEmbedded)
						} else {
							a.changeLoginMode(LoginModeExternal)
						}
					})
					ui.Text(func() string {
						if mode.Get() == embedded {
							return T(a.lang, "loginMode.embedded.hint", nil)
						}
						return T(a.lang, "loginMode.external.hint", nil)
					}).Style(styleSmallMuted)
					ui.Text(T(a.lang, "update.loginSharedHint", nil)).Style(styleSmallMuted)
				})

				cardTitled(T(a.lang, "update.languageSection", nil), "", func() {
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
					ui.Select(labelSig, labels).OnChange(func() {
						for i, label := range labels {
							if label == labelSig.Peek() {
								a.changeLanguage(prefs[i])
								return
							}
						}
					})
					ui.Text(T(a.lang, "update.languageHint", nil)).Style(styleSmallMuted)
				})

				cardTitled(T(a.lang, "update.s3siSection", nil), T(a.lang, "update.s3siHint", nil), func() {
					ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Justify(s.SpaceBetween), s.Align(s.Center)).Children(func() {
						ui.Text(func() string {
							if info := a.updateInfo.Get(); info != nil && info.Available {
								return T(a.lang, "update.newVersion", map[string]any{"version": info.Latest})
							}
							return T(a.lang, "update.s3siCheckHint", nil)
						}).Style(styleSmallMuted)
						ui.Button("").Label(T(a.lang, "update.check", nil)).Style(styleToolbarButton).
							Disabled(func() bool { return a.updateBusy.Get() != "" }).
							OnClick(a.checkS3si).Children(func() {
							ui.Dynamic(func() {
								if a.updateBusy.Get() == "check" {
									spinner(14)
								} else {
									ui.Icon(iconRefresh).Style(icon15)
								}
							})
							ui.Text(T(a.lang, "update.check", nil))
						})
					})
					ui.Dynamic(func() {
						info := a.updateInfo.Get()
						if info == nil {
							return
						}
						if info.Available {
							ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
								ui.Column().Style(s.Gap(3)).Children(func() {
									ui.Text(T(a.lang, "update.currentVersion", map[string]any{
										"version": defaultString(info.Current, T(a.lang, "common.unknown", nil)),
									})).Style(styleSmallMuted)
								})
								appPrimary(func() string {
									if a.updateBusy.Get() == "install" {
										return T(a.lang, "update.updating", nil)
									}
									return T(a.lang, "update.updateNow", nil)
								}).Disabled(func() bool { return a.updateBusy.Get() != "" }).OnClick(a.installS3si)
							})
						} else {
							ui.Row().Style(styleRow).Children(func() {
								ui.Icon(iconCheck).Style(icon16, s.TextColor(s.Palette.Success))
								ui.Text(T(a.lang, "update.upToDate", nil)).Style(s.FontSize(13))
							})
						}
						if info.Notes != "" {
							ui.Text(info.Notes).Style(styleMono, s.MaxHeight(180), s.Wrap(true))
						}
					})
				})

				cardTitled(T(a.lang, "update.shellSection", nil), T(a.lang, "update.shellHint", nil), func() {
					ui.Button("").Label(T(a.lang, "update.checkShell", nil)).Style(styleToolbarButton).OnClick(func() {
						a.svc.CheckGUIUpdate()
						a.updateOpen.Set(false)
					}).Children(func() {
						ui.Icon(iconRefresh).Style(icon15)
						ui.Text(T(a.lang, "update.checkShell", nil))
					})
				})

				cardTitled(T(a.lang, "update.sourceSection", nil), "", func() {
					ui.Row().Style(s.Width(s.Fill), s.Gap(12), s.Wrap(true)).Children(func() {
						formField(T(a.lang, "update.githubRepo", nil), 300, func() {
							ui.TextInput(repo).Placeholder("owner/repo")
						})
						formField(T(a.lang, "update.autoCheck", nil), 240, func() {
							ui.Switch(auto, T(a.lang, "update.autoCheckLabel", nil))
							ui.Text(T(a.lang, "update.autoCheckHint", nil)).Style(styleSmallMuted)
						})
					})
					ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Justify(s.End)).Children(func() {
						appPrimary("").Label(T(a.lang, "common.save", nil)).
							Disabled(func() bool { return a.updateBusy.Get() != "" }).
							OnClick(func() {
								r := strings.TrimSpace(repo.Peek())
								autoCheck := auto.Peek()
								a.updateBusy.Set("save")
								go func() {
									err := a.svc.SetUpdateRepo(r)
									if err == nil {
										err = a.svc.SetAutoCheckUpdate(autoCheck)
									}
									a.post(func() {
										a.updateBusy.Set("")
										if err != nil {
											a.report(err)
											return
										}
										a.toast("success", T(a.lang, "update.settingsSaved", nil), "")
									})
								}()
							}).Children(func() {
							ui.Dynamic(func() {
								if a.updateBusy.Get() == "save" {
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
		})
	})
}

func kvRow(label string, value func() string) {
	ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Gap(12), s.Align(s.Start)).Children(func() {
		ui.Text(label).Style(s.Width(110), styleFieldLabel)
		ui.Text(value).Style(styleMono, s.TextColor(s.Palette.TextMuted), s.Grow(1))
	})
}

func (a *AppUI) checkS3si() {
	if a.updateBusy.Peek() != "" {
		return
	}
	a.updateBusy.Set("check")
	go func() {
		info, err := a.svc.CheckS3siUpdate()
		a.post(func() {
			a.updateBusy.Set("")
			if err != nil {
				a.report(err)
				return
			}
			a.updateInfo.Set(&info)
			if info.Available {
				a.toast("info", T(a.lang, "update.s3siAvailableToast", map[string]any{"version": info.Latest}), "")
			} else {
				a.toast("success", T(a.lang, "update.s3siLatestToast", nil), "")
			}
		})
	}()
}

func (a *AppUI) installS3si() {
	if a.updateBusy.Peek() != "" {
		return
	}
	a.updateBusy.Set("install")
	go func() {
		info, err := a.svc.InstallS3siUpdate()
		a.post(func() {
			a.updateBusy.Set("")
			if err != nil {
				a.report(err)
				return
			}
			a.updateInfo.Set(&info)
			a.toast("success", T(a.lang, "update.s3siUpdatedToast", nil), "")
		})
	}()
}
