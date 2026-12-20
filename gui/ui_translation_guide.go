package main

import (
	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// These are the provider paths that the shipped analyzer actually accepts.
// OpenAI and OpenRouter are shown as upstream providers because this build does
// not send an Authorization header. They must therefore be configured behind a
// local OpenAI-compatible gateway such as Magpie.
type translationGuideProvider struct {
	title          string
	steps          string
	note           string
	endpoint       string
	model          string
	directEndpoint string
	docsURL        string
}

func translationGuideProviders(lang string) []translationGuideProvider {
	return []translationGuideProvider{
		{
			title:          T(lang, "live.translation.guide.openai.title", nil),
			steps:          T(lang, "live.translation.guide.openai.steps", nil),
			note:           T(lang, "live.translation.guide.openai.note", nil),
			endpoint:       "http://127.0.0.1:3425/v1/chat/completions",
			model:          T(lang, "live.translation.guide.openai.model", nil),
			directEndpoint: "https://api.openai.com/v1/chat/completions",
			docsURL:        "https://developers.openai.com/api/docs/guides/images-vision",
		},
		{
			title:          T(lang, "live.translation.guide.openrouter.title", nil),
			steps:          T(lang, "live.translation.guide.openrouter.steps", nil),
			note:           T(lang, "live.translation.guide.openrouter.note", nil),
			endpoint:       "http://127.0.0.1:3425/v1/chat/completions",
			model:          T(lang, "live.translation.guide.openrouter.model", nil),
			directEndpoint: "https://openrouter.ai/api/v1/chat/completions",
			docsURL:        "https://openrouter.ai/blog/tutorials/send-image-to-llm/",
		},
		{
			title:          T(lang, "live.translation.guide.ollama.title", nil),
			steps:          T(lang, "live.translation.guide.ollama.steps", nil),
			note:           T(lang, "live.translation.guide.ollama.note", nil),
			endpoint:       "http://127.0.0.1:11434/v1/chat/completions",
			model:          T(lang, "live.translation.guide.ollama.model", nil),
			directEndpoint: "http://127.0.0.1:11434/v1/chat/completions",
			docsURL:        "https://docs.ollama.com/api/openai-chat-completions",
		},
		{
			title:          T(lang, "live.translation.guide.magpie.title", nil),
			steps:          T(lang, "live.translation.guide.magpie.steps", nil),
			note:           T(lang, "live.translation.guide.magpie.note", nil),
			endpoint:       "http://127.0.0.1:3425/v1/chat/completions",
			model:          T(lang, "live.translation.guide.magpie.model", nil),
			directEndpoint: "http://127.0.0.1:3425/v1/chat/completions",
			docsURL:        "https://usemagpie.ai/docs/integrate",
		},
	}
}

func (a *AppUI) translationGuideDialog() {
	ui.Dialog(a.translationGuideOpen, func(panel ui.Element) {
		panel.Label(T(a.lang, "live.translation.guideTitle", nil))
		panel.Style(style.Width(780), style.MaxWidth(780), style.MaxHeight(760), style.Radius(20))
		ui.ScrollView().Style(style.Width(style.Fill), style.MaxHeight(660)).Children(func() {
			ui.Column().Style(style.Width(style.Fill), style.Gap(14)).Children(func() {
				ui.Row().Style(
					style.Width(style.Fill), style.Direction(style.Horizontal), style.Align(style.Start),
					style.Justify(style.SpaceBetween), style.Gap(10),
				).Children(func() {
					ui.Column().Style(style.Gap(3), style.Grow(1)).Children(func() {
						ui.Text(T(a.lang, "live.translation.guideTitle", nil)).Style(styleH2)
						ui.Text(T(a.lang, "live.translation.guideIntro", nil)).Style(styleSmallMuted, style.Wrap(true))
					})
					iconButton(T(a.lang, "common.close", nil), iconX, func() {
						a.translationGuideOpen.Set(false)
					})
				})

				ui.Row().Style(
					style.Width(style.Fill), style.Gap(10), style.Align(style.Start),
					style.Padding(12, 14), style.Radius(10), style.Background(toneSoft("warn")),
				).Children(func() {
					ui.Icon(iconAlert).Style(icon16, style.TextColor(style.Palette.Warning))
					ui.Text(T(a.lang, "live.translation.guideAuth", nil)).Style(style.FontSize(12.5), style.Grow(1), style.Wrap(true))
				})

				for _, provider := range translationGuideProviders(a.lang) {
					a.translationGuideProviderCard(provider)
				}

				ui.Text(T(a.lang, "live.translation.guideFinish", nil)).Style(styleSmallMuted, style.Wrap(true))
				dialogActions(func() {
					appPrimary(T(a.lang, "common.close", nil)).OnClick(func() {
						a.translationGuideOpen.Set(false)
					})
				})
			})
		})
	})
}

func (a *AppUI) translationGuideProviderCard(provider translationGuideProvider) ui.Element {
	return ui.Column().Style(styleCardStyle, style.Gap(10)).Children(func() {
		ui.Row().Style(style.Width(style.Fill), style.Justify(style.SpaceBetween), style.Gap(10), style.Wrap(true)).Children(func() {
			ui.Text(provider.title).Style(styleH3)
			textButton(T(a.lang, "live.translation.guideDocs", nil), func() {
				go func() {
					if err := a.svc.OpenURL(provider.docsURL); err != nil {
						a.post(func() { a.report(err) })
					}
				}()
			})
		})
		ui.Text(provider.steps).Style(style.FontSize(12.5), style.Wrap(true))
		translationGuideValue(T(a.lang, "live.translation.guideEndpoint", nil), provider.endpoint, a)
		translationGuideValue(T(a.lang, "live.translation.guideModel", nil), provider.model, a)
		ui.Text(provider.note).Style(styleSmallMuted, style.Wrap(true))
		if provider.directEndpoint != provider.endpoint {
			ui.Text(T(a.lang, "live.translation.guide.direct", map[string]any{"url": provider.directEndpoint})).Style(styleTiny, style.Wrap(true))
		}
	})
}

func translationGuideValue(label, value string, a *AppUI) {
	ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center), style.Wrap(true)).Children(func() {
		ui.Text(label).Style(styleSmallMuted, style.Width(110))
		ui.Text(value).Style(style.Font("monospace"), style.FontSize(11.5), style.Grow(1), style.Wrap(true))
		ui.Button(T(a.lang, "live.translation.guideCopy", nil)).Style(styleSmallGhost).OnClick(func() {
			go func() {
				if err := a.svc.CopyText(value); err != nil {
					a.post(func() { a.report(err) })
					return
				}
				a.post(func() { a.toast("success", T(a.lang, "live.translation.guideCopied", nil), "") })
			}()
		}).Children(func() {
			ui.Text(T(a.lang, "live.translation.guideCopy", nil))
		})
	})
}
