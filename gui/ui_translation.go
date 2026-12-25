package main

import (
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

func translationForMode(stored *LiveSettings, kind string) *LiveSettings {
	if stored == nil || kind != "file" {
		return stored
	}
	replay := *stored
	normalizeReplayTranslation(&replay)
	applyReplayTranslation(&replay)
	return &replay
}

func (a *AppUI) translationStatus() string {
	settings := translationForMode(a.liveSettings.Get(), a.liveKind())
	if settings == nil || !settings.LLM {
		return ""
	}
	if _, issue := translationAccess(*settings); issue != "" {
		return issue
	}
	if st := a.selectedLiveStatus(); st != nil && st.Running && st.Health != nil {
		return translationCode(st.Health.Translation)
	}
	return ""
}

func (a *AppUI) translationText(code string) string {
	if code == "" {
		return ""
	}
	key := "live.translation." + translationCode(code)
	return T(a.lang, key, nil)
}

// Use the workflow that opened the controls, even if selection changes.
// Persist permission changes before the dialog or app can close.
func (a *AppUI) editTranslation(kind string, change func(*LiveSettings)) bool {
	stored := a.liveSettings.Peek()
	if stored == nil {
		return false
	}
	next := *stored
	if kind == "file" {
		replay := translationForMode(stored, kind)
		change(replay)
		next.ReplayLLM, next.ReplayLLMUrl, next.ReplayLLMModel, next.ReplayLLMAPIKey = replay.LLM, replay.LLMUrl, replay.LLMModel, replay.LLMAPIKey
		next.ReplayLLMConsent = ""
		if replay.LLMConsent != "" {
			next.ReplayLLMConsent = replayConsentPrefix + replay.LLMConsent
		}
	} else {
		change(&next)
	}
	a.liveSettings.Set(&next)
	return a.flushLiveSettings()
}

// Keep a gateway problem visible outside the dialog. Base OCR and the rest
// of the stream are still running, so this must not replace the Start button.
func (a *AppUI) translationNotice() {
	ui.Show(func() bool {
		code := a.translationStatus()
		return code != "" && code != "ok" && code != "waiting"
	}, func() {
		ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(10), s.Wrap(true),
			s.Padding(10, 14), s.Radius(10), s.Background(toneSoft("warn"))).Children(func() {
			ui.Icon(iconAlert).Style(icon16, s.TextColor(s.Palette.Warning))
			ui.Text(func() string {
				return T(a.lang, "live.translation.fallback", nil) + " " + a.translationText(a.translationStatus())
			}).Style(s.FontSize(12.5), s.Grow(1), s.Basis(230), s.Wrap(true))
			ui.Button(T(a.lang, "live.config.llm", nil)).Style(styleToolbarButton).
				OnClick(func() { a.liveAdvOpen.Set(true) })
			textButton(T(a.lang, "live.translation.guide", nil), func() {
				a.translationGuideOpen.Set(true)
			})
		})
	})
}

func (a *AppUI) translationSettings() {
	ui.DynamicOn(a.liveKind, a.translationPanel)
}

func (a *AppUI) translationPanel(kind string) {
	current := translationForMode(a.liveSettings.Peek(), kind)
	if current == nil {
		return
	}
	enabled := ui.NewSignal(current.LLM)
	endpoint := ui.NewSignal(current.LLMUrl)
	model := ui.NewSignal(current.LLMModel)
	apiKey := ui.NewSignal(current.LLMAPIKey)
	remote, issue := translationAccess(*current)
	approved := ui.NewSignal(remote && issue == "")
	testing := ui.NewSignal(false)
	result := ui.NewSignal("")
	// These preferences become subprocess options at launch. Don't let the
	// switch claim uploads have stopped while the old process still runs.
	scope := T(a.lang, "live.translation.liveScope", nil)
	stop := T(a.lang, "live.translation.stop", nil)
	manager := a.core.live
	if kind == "file" {
		scope = T(a.lang, "live.translation.replayScope", nil)
		stop = T(a.lang, "live.translation.stopReplay", nil)
		manager = a.core.replay
	}
	running := func() bool {
		if kind == "file" {
			return a.replayRunning() || a.replayBusy.Get() != ""
		}
		return a.liveCaptureRunning() || a.liveBusy.Get() != ""
	}
	locked := func() bool { return running() || testing.Get() }
	save := func(edit func(*LiveSettings)) {
		if a.editTranslation(kind, edit) {
			return
		}
		// The form owns draft signals. A failed grant or revocation must
		// show the persisted decision in the open dialog as well.
		saved := translationForMode(a.liveSettings.Peek(), kind)
		if saved != nil {
			enabled.Set(saved.LLM)
			endpoint.Set(saved.LLMUrl)
			model.Set(saved.LLMModel)
			apiKey.Set(saved.LLMAPIKey)
			remote, issue := translationAccess(*saved)
			approved.Set(remote && issue == "")
		}
	}
	change := func() {
		approved.Set(false)
		result.Set("")
		save(func(next *LiveSettings) {
			next.LLM = enabled.Peek()
			next.LLMUrl = endpoint.Peek()
			next.LLMModel = model.Peek()
			next.LLMAPIKey = apiKey.Peek()
			next.LLMConsent = ""
		})
	}
	ui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
		ui.Text(scope).Style(styleFieldLabel, s.Wrap(true))
		ui.Switch(enabled, T(a.lang, "live.config.llm", nil)).Disabled(locked).OnChange(change)
		ui.Text(T(a.lang, "live.config.llmHint", nil)).Style(styleSmallMuted, s.Wrap(true))
		textButton(T(a.lang, "live.translation.guide", nil), func() {
			a.translationGuideOpen.Set(true)
		})
		ui.Show(running, func() {
			ui.Text(stop).Style(styleTiny, s.Wrap(true))
		})
		ui.Show(func() bool { return enabled.Get() }, func() {
			ui.Row().Style(s.Width(s.Fill), s.Gap(12), s.Wrap(true)).Children(func() {
				formField(T(a.lang, "live.config.llmUrl", nil), 365, func() {
					ui.TextInput(endpoint).Disabled(locked).OnChange(change)
				})
				formField(T(a.lang, "live.config.llmModel", nil), 245, func() {
					ui.TextInput(model).Disabled(locked).OnChange(change)
				})
			})
			formField(T(a.lang, "live.config.llmApiKey", nil), 0, func() {
				ui.TextInput(apiKey).Password(true).Disabled(locked).OnChange(change)
			})
			ui.Text(T(a.lang, "live.config.llmApiKeyHint", nil)).Style(styleSmallMuted, s.Wrap(true))
			ui.Text(T(a.lang, "live.translation.privacy", nil)).Style(styleSmallMuted, s.Wrap(true))
			ui.Show(func() bool {
				settings := translationForMode(a.liveSettings.Get(), kind)
				if settings == nil {
					return false
				}
				remote, _ := translationAccess(*settings)
				return remote
			}, func() {
				ui.Checkbox(approved, T(a.lang, "live.translation.consentLabel", nil)).Disabled(locked).
					OnChange(func() {
						result.Set("")
						save(func(next *LiveSettings) {
							next.LLMConsent = ""
							if approved.Peek() {
								next.LLMConsent = translationConsent(*next)
							}
						})
					})
			})
			ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(10), s.Wrap(true)).Children(func() {
				ui.Button(T(a.lang, "live.translation.test", nil)).Style(styleToolbarButton).
					Disabled(func() bool {
						settings := translationForMode(a.liveSettings.Get(), kind)
						if settings == nil || !settings.LLM || testing.Get() || manager == nil {
							return true
						}
						_, issue := translationAccess(*settings)
						return issue != ""
					}).OnClick(func() {
					settings := translationForMode(a.liveSettings.Peek(), kind)
					if settings == nil || testing.Peek() || manager == nil {
						return
					}
					testing.Set(true)
					result.Set("")
					snapshot := *settings
					go func() {
						code := manager.probeTranslation(snapshot)
						a.post(func() {
							testing.Set(false)
							result.Set(code)
						})
					}()
				})
				ui.Text(func() string {
					if testing.Get() {
						settings := translationForMode(a.liveSettings.Get(), kind)
						if settings != nil {
							if remote, issue := translationAccess(*settings); !remote && issue == "" {
								return T(a.lang, "live.translation.testingLocal", nil)
							}
						}
						return T(a.lang, "live.translation.testing", nil)
					}
					if code := result.Get(); code != "" {
						return a.translationText(code)
					}
					return T(a.lang, "live.translation.testHint", nil)
				}).Style(styleSmallMuted, s.Grow(1), s.Basis(230), s.Wrap(true))
			})
			ui.Show(func() bool { return a.translationStatus() != "" }, func() {
				ui.Text(func() string { return a.translationText(a.translationStatus()) }).
					Style(s.FontSize(13), s.Wrap(true))
			})
		})
	})
}
