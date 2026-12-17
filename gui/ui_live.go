package main

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

var layoutEditPreload = `
window.__S3SI_LAYOUT_EDIT__ = true;
(function () {
  var pending = null;
  var timer = null;
  function flush() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pending) return;
    var layout = pending;
    pending = null;
    try {
      if (window.mygo && window.mygo.call) {
        window.mygo.call("LiveLayoutBridge.Save", layout);
      }
    } catch (err) {}
  }
  window.addEventListener("message", function (event) {
    var data = event.data;
    if (!data || data.type !== "s3si-overlay-layout" || !data.layout) return;
    pending = data.layout;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, 120);
  });
  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", flush);
})();
`

// LiveLayoutBridge is the one bound service left: the overlay editor's page
// reports drags and scales through it, while all other UI is native Go.
type LiveLayoutBridge struct {
	core *Core
}

// Save persists a layout the overlay editor changed.
func (b *LiveLayoutBridge) Save(layout OverlayLayout) error {
	saved, err := b.core.live.SaveLayout(layout)
	if err != nil {
		if ui := b.core.ui; ui != nil {
			ui.post(func() { ui.report(err) })
		}
		return err
	}
	if ui := b.core.ui; ui != nil {
		ui.post(func() {
			ui.layout.Set(normalizeLayout(saved))
			ui.pushLayout()
		})
	}
	return nil
}

// ------------------------------------------------------------------ helpers

func normalizeLayout(in OverlayLayout) OverlayLayout {
	if in.Version == 0 {
		in.Version = 1
	}
	one := func(m *OverlayModuleLayout) {
		if m.Scale <= 0 {
			m.Scale = 1
		}
	}
	one(&in.Modules.Score)
	one(&in.Modules.Team)
	one(&in.Modules.Victims)
	one(&in.Modules.Chart)
	one(&in.Modules.Multi)
	in.ChartStyle = normalizeOverlayChartStyle(in.ChartStyle)
	return in
}

func (a *AppUI) liveStatusValue() LiveStatus {
	if st := a.liveStatus.Get(); st != nil {
		return *st
	}
	return LiveStatus{State: liveStopped}
}

func (a *AppUI) liveRunning() bool {
	st := a.liveStatus.Get()
	return st != nil && st.Running
}

// liveCaptureRunning reports a running live-capture session (camera / capture
// card / OBS Virtual Camera). File replay is a separate domain.
func (a *AppUI) liveCaptureRunning() bool {
	st := a.liveStatus.Get()
	return st != nil && st.Running && st.SourceKind != "file"
}

// replayRunning reports a running file-replay session.
func (a *AppUI) replayRunning() bool {
	st := a.liveStatus.Get()
	return st != nil && st.Running && st.SourceKind == "file"
}

// replayPreparing reports a file-replay session that is still preparing or
// starting its analyzer process.
func (a *AppUI) replayPreparing() bool {
	st := a.liveStatus.Get()
	return st != nil && st.Running && st.SourceKind == "file" &&
		(st.State == livePreparing || st.State == liveStarting)
}

// liveCaptureSourceValue always resolves the live capture device: the running
// capture session when active, otherwise the saved capture source. It never
// returns a replay recording path.
func (a *AppUI) liveCaptureSourceValue() string {
	st := a.liveStatus.Get()
	if st != nil && st.Running && st.SourceKind != "file" && st.Source != "" {
		return a.liveSourceLabel(st.Source)
	}
	settings := a.liveSettings.Get()
	if settings == nil {
		return ""
	}
	return a.liveSourceLabel(settings.Source)
}

// replayFileValue always resolves the replay recording basename: the running
// replay file when active, otherwise the saved recording path.
func (a *AppUI) replayFileValue() string {
	st := a.liveStatus.Get()
	if st != nil && st.Running && st.SourceKind == "file" {
		return baseName(st.Source)
	}
	settings := a.liveSettings.Get()
	if settings == nil {
		return ""
	}
	return baseName(settings.File)
}

// liveCaptureState is the live-capture view of the shared status. Replay
// sessions (running, errored or stopped) never leak their state into the live
// capture dashboard.
func (a *AppUI) liveCaptureState() string {
	st := a.liveStatus.Get()
	if st == nil || st.SourceKind == "file" {
		return liveStopped
	}
	return st.State
}

// liveStartBusy reports whether starting the given mode is in flight or its
// analyzer is still preparing/starting. The two modes stay independent so a
// preparing replay never spins the live capture button.
func (a *AppUI) liveStartBusy(kind string) bool {
	if kind == "file" {
		return a.liveBusy.Get() == "start-replay" || a.replayPreparing()
	}
	return a.liveBusy.Get() == "start-live" ||
		a.liveCaptureState() == livePreparing ||
		a.liveCaptureState() == liveStarting
}

func (a *AppUI) liveKind() string {
	if st := a.liveStatus.Get(); st != nil && st.Running && st.SourceKind != "" {
		return st.SourceKind
	}
	// While idle the visible live tab owns the mode. A persisted SourceKind
	// from the last session must not make 直播面板 behave like 录像回放.
	if a.liveTab.Get() == liveTabReplay {
		return "file"
	}
	return "live"
}

func (a *AppUI) refreshLiveInfo() {
	info := a.svc.LiveInfo()
	a.post(func() { a.liveInfo.Set(&info) })
}

func (a *AppUI) refreshLiveSettings() {
	settings := a.svc.LiveSettings()
	a.post(func() {
		a.liveSettings.Set(&settings)
		a.portDraft.Set(intString(settings.Port))
		a.offsetXDraft.Set(intString(settings.OffsetX))
		a.offsetYDraft.Set(intString(settings.OffsetY))
	})
}

func (a *AppUI) updateLiveSetting(mut func(*LiveSettings)) {
	cur := a.liveSettings.Peek()
	if cur == nil {
		return
	}
	next := *cur
	mut(&next)
	a.liveSettings.Set(&next)
	a.scheduleLiveSave()
}

func (a *AppUI) scheduleLiveSave() {
	a.saveGen++
	gen := a.saveGen
	a.after(350*time.Millisecond, func() {
		if gen != a.saveGen {
			return
		}
		cur := a.liveSettings.Peek()
		if cur == nil {
			return
		}
		saved, err := a.svc.SaveLiveSettings(*cur)
		if err == nil {
			a.liveSettings.Set(&saved)
		}
	})
}

func (a *AppUI) loadLiveSources(force bool) {
	if a.sourcesBusy.Peek() {
		return
	}
	a.sourcesBusy.Set(true)
	go func() {
		list, err := a.svc.LiveSources(force)
		a.post(func() {
			a.sourcesBusy.Set(false)
			if err != nil {
				if force {
					a.report(err)
				}
				return
			}
			a.liveSources.Set(list)
		})
	}()
}

// syncReplayWeb keeps the replay player, which is a page on purpose.
//
// The recording alone could play in ui.Video, MyGo's native player. The
// analyzer also paints its HUD over it, though, and that HUD is the OBS
// browser source itself: HTML, CSS and a WebSocket feed that has to keep
// matching what OBS shows. A native element cannot sit under an HTML layer
// (a web view is a hole in the native surface, not a layer over it), so the
// video and the HUD live in one page and stay pixel-aligned. Keep it to the
// one surface that needs it.
func (a *AppUI) syncReplayWeb() {
	st := a.liveStatus.Peek()
	if st == nil || st.ReplayURL == "" {
		return
	}
	if a.replayWeb != nil && !a.replayWeb.IsDestroyed() {
		if a.replayURL != st.ReplayURL {
			a.replayWeb.Page().LoadURL(st.ReplayURL)
			a.replayURL = st.ReplayURL
		}
		return
	}
	a.mu.Lock()
	win := a.win
	a.mu.Unlock()
	if win == nil {
		return
	}
	web, err := win.NewWebView(mygo.WebViewOptions{URL: st.ReplayURL})
	if err != nil {
		return
	}
	a.replayWeb = web
	a.replayURL = st.ReplayURL
}

func (a *AppUI) destroyReplayWeb() {
	if a.replayWeb != nil {
		a.replayWeb.Destroy()
		a.replayWeb = nil
		a.replayURL = ""
	}
}

func (a *AppUI) destroyLayoutWeb() {
	if a.layoutWeb != nil {
		a.layoutWeb.Destroy()
		a.layoutWeb = nil
	}
}

func (a *AppUI) ensureLayoutWeb() *mygo.WebView {
	if a.layoutWeb != nil && !a.layoutWeb.IsDestroyed() {
		return a.layoutWeb
	}
	if a.overlayHTML == "" {
		// The live scripts are extracted after the first frame, so a user
		// can press 编辑布局 before they exist. Try again here; the card
		// retries while it shows a spinner.
		a.overlayHTML, _ = a.svc.LiveOverlayHTML()
	}
	if a.overlayHTML == "" {
		return nil
	}
	a.mu.Lock()
	win := a.win
	a.mu.Unlock()
	if win == nil {
		return nil
	}
	web, err := win.NewWebView(mygo.WebViewOptions{
		Page: mygo.PageOptions{PreloadScript: layoutEditPreload},
	})
	if err != nil {
		return nil
	}
	web.Page().OnDidFinishLoad(func() { a.pushLayout() })
	web.Page().LoadHTML(a.overlayHTML, "about:blank")
	web.Page().SetZoomFactor(0.33)
	a.layoutWeb = web
	a.layoutTries = 0
	return web
}

func (a *AppUI) pushLayout() {
	web := a.layoutWeb
	if web == nil || web.IsDestroyed() {
		return
	}
	layout := normalizeLayout(a.layout.Peek())
	data, err := json.Marshal(layout)
	if err != nil {
		return
	}
	code := "window.postMessage({type:'s3si-layout-set', layout: " + string(data) + "}, '*')"
	// Page.Eval waits on a channel fulfilled by WebView's UI-thread callback.
	// Running it synchronously inside a UI handler deadlocks Windows WebView2.
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if web.IsDestroyed() {
			return
		}
		_, _ = web.Page().EvalContext(ctx, code)
	}()
}

// ------------------------------------------------------------------ page

func (a *AppUI) livePage() {
	// The replay player and the layout editor are the only pages the app
	// embeds. Leaving this view drops them: an off-screen WebKit process has
	// nothing to show and no reason to keep decoding.
	ui.OnCleanup(func() {
		a.destroyLayoutWeb()
		a.destroyReplayWeb()
	})
	ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill)).Children(func() {
		ui.Column().Style(s.Width(s.Fill), s.NoShrink(true)).Children(func() {
			a.liveHead()
			a.liveTabs()
		})
		ui.Dynamic(func() {
			switch a.liveTab.Get() {
			case liveTabMatches:
				a.liveMatchesTab()
			case liveTabLayout:
				a.liveLayoutTab()
			case liveTabReplay:
				a.liveReplayTab()
			default:
				a.liveDashboardTab()
			}
		})
	})
}

func (a *AppUI) liveTabs() {
	pageTabBar(func() {
		pageTab(T(a.lang, "live.tabs.dashboard", nil),
			func() bool { return a.liveTab.Get() == liveTabDashboard }, nil,
			func() { a.selectLiveTab(liveTabDashboard) })
		pageTab(T(a.lang, "live.tabs.matches", nil),
			func() bool { return a.liveTab.Get() == liveTabMatches },
			func() int { return len(a.matches.Get()) },
			func() { a.selectLiveTab(liveTabMatches) })
		pageTab(T(a.lang, "live.tabs.layout", nil),
			func() bool { return a.liveTab.Get() == liveTabLayout }, nil,
			func() { a.selectLiveTab(liveTabLayout) })
		pageTab(T(a.lang, "live.tabs.replay", nil),
			func() bool { return a.liveTab.Get() == liveTabReplay }, nil,
			func() { a.selectLiveTab(liveTabReplay) })
	})
}

func (a *AppUI) selectLiveTab(tab string) {
	// Tab selection is pure navigation: it must never mutate the persisted
	// SourceKind, otherwise opening 录像回放 and returning to 直播面板 would
	// clobber the saved mode and couple the two domains.
	a.liveTab.Set(tab)
}

func (a *AppUI) liveHead() {
	ui.Row().Style(
		s.Width(s.Fill), s.Padding(22, 28, 14, 28),
		s.Direction(s.Horizontal), s.Align(s.Start), s.Gap(18),
		s.Justify(s.SpaceBetween), s.Wrap(true),
	).Children(func() {
		ui.Row().Style(s.Direction(s.Horizontal), s.Align(s.Center), s.Gap(14)).Children(func() {
			ui.Box().Style(
				s.Width(40), s.Height(40), s.Radius(12), s.Align(s.Center), s.Justify(s.Center),
				s.NoShrink(true), s.Background(accentSoft()),
				s.BorderWidth(1), s.BorderColor(s.LightDark(s.RGBA(255, 92, 141, 0.22), s.RGBA(255, 92, 141, 0.28))),
			).Children(func() {
				ui.Icon(iconBroadcast).Style(icon18, s.TextColor(accentInk()))
			})
			ui.Column().Style(s.Gap(3)).Children(func() {
				ui.Text(T(a.lang, "live.navTitle", nil)).Style(styleH2)
				ui.Text(func() string { return a.liveHeadSubtitle() }).Style(
					s.FontSize(12.5), s.TextColor(s.Palette.TextMuted),
				)
			})
		})
		ui.Row().Style(s.Direction(s.Horizontal), s.Gap(7), s.Wrap(true), s.Align(s.Center)).Children(func() {
			ui.Dynamic(func() {
				switch a.liveTab.Get() {
				case liveTabReplay:
					if a.replayRunning() {
						a.liveStopButton("live.stopReplay")
					}
				default:
					if a.liveCaptureRunning() {
						a.liveStopButton("live.stopLive")
					} else if a.replayRunning() {
						// Matches/Layout show which session is running; the
						// dashboard keeps its own disabled start CTA below.
						if a.liveTab.Get() == liveTabDashboard {
							a.liveStartButton()
						} else {
							a.liveStopButton("live.stopReplay")
						}
					} else {
						a.liveStartButton()
					}
				}
			})
			a.liveMoreButton()
		})
	})
}

func (a *AppUI) liveCaptureSubtitleLine() string {
	st := a.liveStatusValue()
	label := a.liveStateLabel(st.State)
	source := a.liveCaptureSourceValue()
	if source == "" {
		source = "—"
	}
	port := st.Port
	if port == 0 {
		if settings := a.liveSettings.Get(); settings != nil {
			port = settings.Port
		}
	}
	return label + " · " + T(a.lang, "live.sourceLine", map[string]any{"source": source, "port": port})
}

func (a *AppUI) liveReplaySubtitleLine() string {
	st := a.liveStatusValue()
	label := a.liveStateLabel(st.State)
	source := a.replayFileValue()
	if source == "" {
		source = "—"
	}
	return label + " · " + source
}

func (a *AppUI) liveHeadSubtitle() string {
	switch a.liveTab.Get() {
	case liveTabReplay:
		if a.replayRunning() {
			return a.liveReplaySubtitleLine()
		}
		return T(a.lang, "live.head.subtitleFileIdle", nil)
	case liveTabDashboard:
		if a.liveCaptureRunning() {
			return a.liveCaptureSubtitleLine()
		}
		return T(a.lang, "live.head.subtitleLiveIdle", nil)
	default:
		if a.liveCaptureRunning() {
			st := a.liveStatusValue()
			source := a.liveCaptureSourceValue()
			if source == "" {
				source = "—"
			}
			return T(a.lang, "live.mode.live", nil) + " · " + a.liveStateLabel(st.State) + " · " + source
		}
		if a.replayRunning() {
			st := a.liveStatusValue()
			source := a.replayFileValue()
			if source == "" {
				source = "—"
			}
			return T(a.lang, "live.mode.file", nil) + " · " + a.liveStateLabel(st.State) + " · " + source
		}
		return T(a.lang, "live.head.subtitleLiveIdle", nil)
	}
}

func (a *AppUI) liveStartButton() ui.Element {
	busy := func() bool {
		return a.liveStartBusy("live")
	}
	return ui.Button("").Label(T(a.lang, "live.startLive", nil)).Style(stylePrimaryButton).
		Disabled(func() bool {
			if a.liveBusy.Get() != "" || busy() {
				return true
			}
			if a.replayRunning() {
				return true
			}
			info := a.liveInfo.Get()
			if info != nil && !info.Supported {
				return true
			}
			return a.liveNeedsSetup()
		}).Tooltip(func() string {
		if a.replayRunning() {
			return T(a.lang, "live.start.tooltipReplayRunning", nil)
		}
		info := a.liveInfo.Get()
		if info != nil && !info.Supported {
			return T(a.lang, "live.config.unsupported", nil)
		}
		if missing := a.envMissing(); len(missing) > 0 {
			return T(a.lang, "live.guide.envMissing", map[string]any{
				"items": strings.Join(missing, T(a.lang, "live.guide.listSeparator", nil)),
			})
		}
		if strings.TrimSpace(a.liveCaptureSourceValue()) == "" {
			return T(a.lang, "live.start.tooltipSource", nil)
		}
		return ""
	}).OnClick(a.startLiveCapture).Children(func() {
		ui.Dynamic(func() {
			if busy() {
				spinner(16)
			} else {
				ui.Icon(iconPlay).Style(icon16)
			}
		})
		ui.Text(func() string {
			if busy() {
				return T(a.lang, "live.starting", nil)
			}
			return T(a.lang, "live.startLive", nil)
		})
	})
}

func (a *AppUI) liveStopButton(labelKey string) ui.Element {
	return ui.Button("").Label(T(a.lang, labelKey, nil)).Style(styleDangerButton).
		Disabled(func() bool { return a.liveBusy.Get() != "" }).
		OnClick(a.stopLive).Children(func() {
		ui.Dynamic(func() {
			if a.liveBusy.Get() == "stop" {
				spinner(16)
			} else {
				ui.Icon(iconPause).Style(icon16)
			}
		})
		ui.Text(func() string {
			if a.liveBusy.Get() == "stop" {
				return T(a.lang, "live.stopping", nil)
			}
			return T(a.lang, labelKey, nil)
		})
	})
}

func (a *AppUI) liveMoreButton() ui.Element {
	more := ui.Button("").Label(T(a.lang, "common.more", nil)).Style(
		s.Width(30), s.Height(30), s.Padding(0), s.Radius(9),
		s.Background(s.Transparent), s.Cursor(s.CursorPointer),
		s.TextColor(s.Palette.TextMuted),
		s.Hover(s.Background(s.Palette.SurfacePressed), s.TextColor(s.Palette.Text)),
	).Children(func() {
		ui.Icon(iconMore).Style(icon18)
	})
	more.Menu(func(m *ui.Menu) {
		m.Item(T(a.lang, "live.refresh", nil)).OnClick(func() {
			go a.refreshLiveInfo()
			a.loadLiveSources(false)
		})
		m.Item(T(a.lang, "live.menu.advanced", nil)).OnClick(func() {
			a.liveAdvOpen.Set(true)
		})
		m.Item(T(a.lang, "live.logs.title", nil)).OnClick(func() {
			a.liveLogsOpen.Set(true)
		})
	})
	return more
}

func (a *AppUI) liveNeedsSetup() bool {
	if a.liveCaptureRunning() {
		return false
	}
	if a.liveSettings.Get() == nil {
		return true
	}
	if len(a.envMissing()) > 0 {
		return true
	}
	return strings.TrimSpace(a.liveCaptureSourceValue()) == ""
}

// liveReplayRunningNotice explains that a file replay owns the analyzer and
// live capture cannot start until it stops.
func (a *AppUI) liveReplayRunningNotice() {
	ui.Row().Style(
		styleCardStyle,
		s.Direction(s.Horizontal), s.Align(s.Start), s.Gap(12), s.Wrap(true),
		s.Background(s.LightDark(s.Hex("#fff7e6"), s.Hex("#261f0d"))),
		s.BorderColor(s.LightDark(s.Hex("#f0d9a8"), s.Hex("#4a3b17"))),
	).Children(func() {
		ui.Icon(iconAlert).Style(icon18, s.TextColor(s.Palette.Warning), s.NoShrink(true))
		ui.Column().Style(s.Gap(4), s.Grow(1), s.Basis(240)).Children(func() {
			ui.Text(T(a.lang, "live.notice.replayRunningTitle", nil)).Style(styleBold)
			ui.Text(T(a.lang, "live.notice.replayRunningBody", nil)).Style(styleSmallMuted, s.Wrap(true))
		})
		ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
			a.liveStopButton("live.stopReplay")
			ui.Button("").Label(T(a.lang, "live.notice.replayRunningGo", nil)).Style(styleToolbarButton).
				OnClick(func() { a.selectLiveTab(liveTabReplay) }).Children(func() {
				ui.Text(T(a.lang, "live.notice.replayRunningGo", nil))
			})
		})
	})
}

// liveCaptureRunningNotice explains that live capture owns the analyzer and
// file replay cannot start until it stops.
func (a *AppUI) liveCaptureRunningNotice() {
	ui.Row().Style(
		styleCardStyle,
		s.Direction(s.Horizontal), s.Align(s.Start), s.Gap(12), s.Wrap(true),
		s.Background(s.LightDark(s.Hex("#fff7e6"), s.Hex("#261f0d"))),
		s.BorderColor(s.LightDark(s.Hex("#f0d9a8"), s.Hex("#4a3b17"))),
	).Children(func() {
		ui.Icon(iconAlert).Style(icon18, s.TextColor(s.Palette.Warning), s.NoShrink(true))
		ui.Column().Style(s.Gap(4), s.Grow(1), s.Basis(240)).Children(func() {
			ui.Text(T(a.lang, "live.notice.liveRunningTitle", nil)).Style(styleBold)
			ui.Text(T(a.lang, "live.notice.liveRunningBody", nil)).Style(styleSmallMuted, s.Wrap(true))
		})
		ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
			a.liveStopButton("live.stopLive")
			ui.Button("").Label(T(a.lang, "live.notice.liveRunningGo", nil)).Style(styleToolbarButton).
				OnClick(func() { a.selectLiveTab(liveTabDashboard) }).Children(func() {
				ui.Text(T(a.lang, "live.notice.liveRunningGo", nil))
			})
		})
	})
}

// ------------------------------------------------------------------ tabs

func (a *AppUI) liveDashboardTab() {
	ui.ScrollView().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
		ui.Column().Style(s.Padding(20, 28, 32, 28), s.Gap(16)).Children(func() {
			a.liveProgressCard()
			ui.Show(func() bool { return a.replayRunning() }, func() { a.liveReplayRunningNotice() })
			ui.Dynamic(func() {
				if a.liveNeedsSetup() {
					a.liveSetupWizard()
					return
				}
				a.liveReadyBar()
				if a.editLiveConf.Get() {
					a.liveConfigEditor()
				}
			})
			ui.Show(func() bool { return a.liveCaptureRunning() }, func() { a.liveRunningConsole() })
			ui.Show(func() bool { return !a.liveCaptureRunning() && !a.liveNeedsSetup() }, func() { a.liveStoppedCard() })
			a.liveLanCard()
		})
	})
}

func (a *AppUI) liveMatchesTab() {
	ui.ScrollView().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
		ui.Column().Style(s.Padding(20, 28, 32, 28), s.Gap(16)).Children(func() {
			a.recentMatchesCard()
		})
	})
}

func (a *AppUI) liveLayoutTab() {
	ui.ScrollView().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
		ui.Column().Style(s.Padding(20, 28, 32, 28), s.Gap(16)).Children(func() {
			a.liveLayoutCard()
		})
	})
}

// ------------------------------------------------------------------ setup / ready

func (a *AppUI) liveSetupWizard() {
	ui.Column().Style(styleCardStyle, s.Padding(18, 20)).Children(func() {
		ui.Column().Style(s.Gap(3)).Children(func() {
			ui.Text(T(a.lang, "live.setup.title", nil)).Style(styleH3)
			ui.Text(T(a.lang, "live.setup.hint", nil)).Style(styleSmallMuted)
		})
		a.liveGuide()
	})
}

func (a *AppUI) liveReadyBar() {
	ui.Row().Style(
		s.Width(s.Fill), s.Padding(10, 14), s.Radius(12), s.Gap(12),
		s.Direction(s.Horizontal), s.Align(s.Center), s.Wrap(true),
		s.Background(s.Palette.Surface),
		s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		cardShadow,
	).Children(func() {
		ui.Box().Style(
			s.Width(26), s.Height(26), s.Radius(13),
			s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true),
			s.Background(okSoft()),
		).Children(func() {
			ui.Icon(iconCheck).Style(icon15, s.TextColor(s.Palette.Success))
		})
		ui.Text(func() string {
			source := a.liveCaptureSourceValue()
			if source == "" {
				source = "—"
			}
			return T(a.lang, "live.ready.text", nil) + " · " + source
		}).Style(
			s.FontSize(12.5), s.FontWeight(s.Semibold), s.TextColor(s.Palette.Text),
			s.Grow(1), s.Wrap(true),
		)
		ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
			ui.Show(func() bool { return !a.editLiveConf.Get() }, func() {
				ui.Button("").Label(T(a.lang, "live.ready.copy", nil)).Style(styleToolbarButton).OnClick(a.copyLiveURL).Children(func() {
					ui.Icon(iconCopy).Style(icon15)
					ui.Text(T(a.lang, "live.ready.copy", nil))
				})
				ui.Button("").Label(T(a.lang, "live.openPreview", nil)).Style(styleToolbarButton).
					Disabled(func() bool { return !a.liveCaptureRunning() }).
					OnClick(func() { a.runProfileAction(func() error { return a.svc.OpenLiveURL() }, "") }).Children(func() {
					ui.Icon(iconExternal).Style(icon15)
					ui.Text(T(a.lang, "live.openPreview", nil))
				})
			})
			ui.Button("").Label(func() string {
				if a.editLiveConf.Get() {
					return T(a.lang, "live.ready.done", nil)
				}
				return T(a.lang, "live.ready.edit", nil)
			}).Style(styleToolbarButton).OnClick(func() {
				a.editLiveConf.Set(!a.editLiveConf.Get())
			}).Children(func() {
				ui.Icon(func() *ui.SVG {
					if a.editLiveConf.Peek() {
						return iconCheck
					}
					return iconSettings
				}).Style(icon15)
				ui.Text(func() string {
					if a.editLiveConf.Peek() {
						return T(a.lang, "live.ready.done", nil)
					}
					return T(a.lang, "live.ready.edit", nil)
				})
			})
		})
	})
}

func (a *AppUI) liveConfigEditor() {
	settings := a.liveSettings.Peek()
	if settings == nil {
		return
	}
	card(func() {
		sectionHeading(T(a.lang, "live.config.title", nil), T(a.lang, "live.config.saveHint", nil))
		source := ui.NewSignal(a.liveSourceLabel(settings.Source))
		ui.Row().Style(styleInputRow).Children(func() {
			ui.Combobox(source, func() []string {
				names := make([]string, 0, len(a.liveSources.Get()))
				for _, src := range a.liveSources.Get() {
					names = append(names, defaultString(src.Label, src.Name))
				}
				return names
			}).Placeholder(T(a.lang, "live.config.sourcePlaceholder", nil)).
				Label(T(a.lang, "live.config.source", nil)).
				OnChange(func() {
					value := a.liveSourceName(source.Peek())
					a.updateLiveSetting(func(s *LiveSettings) { s.Source = value })
				}).Style(s.Grow(1))
			ui.Button("").Label(T(a.lang, "live.config.refreshSources", nil)).Style(styleToolbarButton).
				Disabled(func() bool {
					info := a.liveInfo.Get()
					return a.sourcesBusy.Get() || info == nil || !info.Supported
				}).OnClick(func() { a.loadLiveSources(true) }).Children(func() {
				ui.Dynamic(func() {
					if a.sourcesBusy.Get() {
						spinner(14)
					} else {
						ui.Icon(iconRefresh).Style(icon15)
					}
				})
				ui.Text(T(a.lang, "live.config.refreshSources", nil))
			})
		})
		ui.Text(func() string {
			info := a.liveInfo.Get()
			if info != nil && !info.Supported {
				return T(a.lang, "live.config.unsupported", nil)
			}
			return T(a.lang, "live.guide.sourceTip", nil)
		}).Style(styleSmallMuted)
		a.liveUILangField()
		ui.Show(func() bool {
			return strings.Contains(strings.ToLower(a.liveCaptureSourceValue()), "veyra")
		}, func() {
			ui.Text(T(a.lang, "live.guide.veyraTip", nil)).Style(s.FontSize(12), s.TextColor(s.Palette.Warning))
		})
		ui.Show(func() bool {
			info := a.liveInfo.Get()
			return info != nil && info.Platform == "darwin" && info.CameraPermission != "authorized"
		}, func() {
			info := a.liveInfo.Peek()
			denied := info != nil && (info.CameraPermission == "denied" || info.CameraPermission == "restricted")
			key := "live.guide.macPermission"
			if denied {
				key = "live.guide.macCameraDenied"
			}
			ui.Text(T(a.lang, key, nil)).Style(s.FontSize(11.5), s.TextColor(s.Palette.Warning), s.Wrap(true))
			if denied {
				ui.Button("").Label(T(a.lang, "live.guide.openCameraSettings", nil)).Style(styleSmallGhost).
					OnClick(func() {
						a.runProfileAction(func() error { return a.svc.OpenCameraSettings() }, "")
					}).Children(func() {
					ui.Text(T(a.lang, "live.guide.openCameraSettings", nil))
				})
			}
		})
		divider()
		a.liveOBSDetails()
	})
}

func (a *AppUI) liveOBSDetails() {
	ui.Column().Style(s.Gap(10)).Children(func() {
		ui.Text(T(a.lang, "live.obs.title", nil)).Style(s.FontSize(12), s.FontWeight(s.Semibold), s.TextColor(s.Palette.TextMuted))
		ui.Row().Style(s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Center), s.Wrap(true)).Children(func() {
			ui.Text(func() string { return a.liveURL() }).Style(styleMono)
			ui.Button("").Label(T(a.lang, "live.ready.copy", nil)).Style(styleToolbarButton).OnClick(a.copyLiveURL).Children(func() {
				ui.Icon(iconCopy).Style(icon15)
				ui.Text(T(a.lang, "live.ready.copy", nil))
			})
			ui.Button("").Label(T(a.lang, "live.openPreview", nil)).Style(styleToolbarButton).
				Disabled(func() bool { return !a.liveCaptureRunning() }).
				OnClick(func() { a.runProfileAction(func() error { return a.svc.OpenLiveURL() }, "") }).Children(func() {
				ui.Icon(iconExternal).Style(icon15)
				ui.Text(T(a.lang, "live.openPreview", nil))
			})
		})
		ui.Text(T(a.lang, "live.guide.obsInstruction", nil)).Style(styleSmallMuted)
		ui.Show(func() bool {
			st := a.liveStatus.Get()
			return a.liveCaptureRunning() && st != nil && st.State == liveRunning && st.Clients == 0
		}, func() {
			st := a.liveStatus.Peek()
			if st == nil {
				return
			}
			ui.Row().Style(
				s.Width(s.Fill), s.Padding(10, 12), s.Radius(8), s.Gap(8), s.Align(s.Start),
				s.Background(s.Palette.Background), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
			).Children(func() {
				ui.Icon(iconBroadcast).Style(icon16, s.TextColor(s.Palette.Warning))
				ui.Column().Style(s.Gap(2), s.Grow(1)).Children(func() {
					if st.OBSRunning {
						ui.Text(T(a.lang, "live.obs.detectedTitle", nil)).Style(styleBold)
						ui.Text(T(a.lang, "live.obs.detectedHint", nil)).Style(styleSmallMuted)
					} else {
						ui.Text(T(a.lang, "live.obs.missingTitle", nil)).Style(styleBold)
						ui.Text(T(a.lang, "live.obs.missingHint", nil)).Style(styleSmallMuted)
					}
				})
			})
		})
	})
}

// ------------------------------------------------------------------ status console

func (a *AppUI) liveOBSBadge() ui.Element {
	return ui.Row().Style(styleBadge, s.Dynamic(func() s.Attr {
		st := a.liveStatus.Get()
		if st != nil && st.Clients > 0 {
			return s.Of(s.Background(okSoft()), s.TextColor(s.Palette.Success))
		}
		if st != nil && st.Running && st.OBSRunning {
			return s.Of(s.Background(warnSoft()), s.TextColor(s.Palette.Warning))
		}
		return s.Of(s.Background(s.Palette.SurfacePressed), s.TextColor(dimText()))
	})).Children(func() {
		statusDotFunc(func() string {
			st := a.liveStatus.Get()
			if st != nil && st.Clients > 0 {
				return "ok"
			}
			if st != nil && st.Running && st.OBSRunning {
				return "warn"
			}
			return "idle"
		})
		ui.Text(func() string {
			st := a.liveStatus.Get()
			if st == nil {
				return T(a.lang, "live.health.obsIdle", nil)
			}
			if st.Clients > 0 {
				return T(a.lang, "live.health.obsConnected", map[string]any{"count": st.Clients})
			}
			if st.Running && st.OBSRunning {
				return T(a.lang, "live.health.obsRunning", nil)
			}
			return T(a.lang, "live.health.obsIdle", nil)
		}).Style(s.FontSize(11), s.FontWeight(s.Semibold))
	})
}

func (a *AppUI) liveConsoleHeadline() string {
	st := a.liveStatus.Get()
	if st == nil || st.SourceKind == "file" {
		return T(a.lang, "live.state.stopped", nil)
	}
	if st.Health != nil && st.Health.Error != "" {
		return TB(a.lang, st.Health.Error)
	}
	if st.Error != "" {
		return TB(a.lang, st.Error)
	}
	if st.State == liveRunning {
		if h := a.liveHealth(); h != nil && h.Active && h.Status != "waiting" {
			kd := intString(h.Kills) + "/" + intString(h.Deaths)
			return T(a.lang, "live.console.headlineMatch", map[string]any{"kd": kd})
		}
		return T(a.lang, "live.console.headlineIdle", nil)
	}
	return a.liveStateLabel(st.State)
}

func (a *AppUI) liveInMatch() bool {
	h := a.liveHealth()
	return h != nil && h.Active && h.Status != "waiting"
}

func (a *AppUI) liveKDHint() string {
	if !a.liveInMatch() {
		return T(a.lang, "live.console.waiting", nil)
	}
	if h := a.liveHealth(); h != nil && h.Assists > 0 {
		return T(a.lang, "live.console.kdHintAssists", map[string]any{"count": h.Assists})
	}
	return T(a.lang, "live.console.kdHint", nil)
}

func (a *AppUI) liveAliveHint() string {
	if !a.liveInMatch() {
		return T(a.lang, "live.console.waiting", nil)
	}
	h := a.liveHealth()
	if h == nil {
		return T(a.lang, "live.console.waiting", nil)
	}
	diff := h.AliveSelf - h.AliveEnemy
	switch {
	case diff > 0:
		return T(a.lang, "live.console.aliveAdvantage", map[string]any{"diff": diff})
	case diff < 0:
		return T(a.lang, "live.console.aliveDisadvantage", map[string]any{"diff": -diff})
	default:
		return T(a.lang, "live.console.aliveEven", nil)
	}
}

func (a *AppUI) liveTimeHint() string {
	if !a.liveInMatch() {
		return T(a.lang, "live.console.timeIdle", nil)
	}
	return T(a.lang, "live.console.timeHint", nil)
}

func (a *AppUI) liveRunningConsole() {
	ui.Column().Style(
		s.Width(s.Fill), s.Radius(16), s.Overflow(s.Clip),
		s.Background(s.Palette.Surface), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		cardShadow,
	).Children(func() {
		ui.Row().Style(
			s.Width(s.Fill), s.Padding(18, 22, 16, 22), s.Gap(18),
			s.Direction(s.Horizontal), s.Align(s.Start), s.Justify(s.SpaceBetween), s.Wrap(true),
		).Children(func() {
			ui.Column().Style(s.Gap(7), s.Grow(1), s.MaxWidth(640)).Children(func() {
				ui.Row().Style(s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Center), s.Wrap(true)).Children(func() {
					statusDotFunc(a.healthTone)
					ui.Text(func() string { return a.healthLabel() }).Style(
						s.FontSize(11), s.FontWeight(s.Semibold), s.LetterSpacing(0.6),
						s.Dynamic(func() s.Attr { return s.TextColor(toneColor(a.healthTone())) }),
					)
					a.liveOBSBadge()
					ui.Show(func() bool {
						st := a.liveStatus.Get()
						return st != nil && st.State == liveRunning
					}, func() {
						ui.Text(func() string {
							st := a.liveStatus.Get()
							if st == nil {
								return ""
							}
							return T(a.lang, "live.uptime", map[string]any{"time": fmtLiveDuration(float64(st.UptimeSeconds))})
						}).Style(s.FontSize(11), s.TextColor(dimText()), s.Font("monospace"))
					})
				})
				ui.Text(func() string { return a.liveConsoleHeadline() }).Style(
					s.FontSize(19), s.FontWeight(s.Semibold), s.LineHeight(1.45),
					s.LetterSpacing(-0.15), s.Wrap(true), s.MarginTop(2),
				)
			})
		})
		ui.Row().Style(
			s.Width(s.Fill), s.Direction(s.Horizontal), s.Wrap(true),
			s.BorderWidth(1, 0, 0, 0), s.BorderColor(s.Palette.Border),
			s.Background(s.LightDark(s.Hex("#f9fafc"), s.Hex("#171c26"))),
		).Children(func() {
			consoleMetric(T(a.lang, "live.console.kd", nil),
				func() string {
					if h := a.liveHealth(); h != nil {
						return intString(h.Kills) + " / " + intString(h.Deaths)
					}
					return T(a.lang, "live.console.noData", nil)
				},
				func() string { return a.liveKDHint() }, true)
			consoleMetric(T(a.lang, "live.console.team", nil),
				func() string {
					if h := a.liveHealth(); h != nil {
						return intString(h.TeamKills) + " / " + intString(h.TeamDeaths)
					}
					return T(a.lang, "live.console.noData", nil)
				},
				func() string {
					if settings := a.liveSettings.Get(); settings != nil && !settings.Team {
						return T(a.lang, "live.stat.teamKdOff", nil)
					}
					return T(a.lang, "live.console.teamHint", nil)
				}, false)
			consoleMetric(T(a.lang, "live.console.alive", nil),
				func() string {
					if h := a.liveHealth(); h != nil {
						return intString(h.AliveSelf) + " / " + intString(h.AliveEnemy)
					}
					return T(a.lang, "live.console.noData", nil)
				},
				func() string { return a.liveAliveHint() }, false)
			consoleMetric(T(a.lang, "live.console.time", nil),
				func() string {
					h := a.liveHealth()
					if h == nil || !h.Active {
						return T(a.lang, "live.console.noData", nil)
					}
					if h.HasTimer {
						return fmtLiveDuration(h.Timer)
					}
					return fmtLiveDuration(h.BattleT)
				},
				func() string { return a.liveTimeHint() }, false)
		})
	})
}

func (a *AppUI) liveStoppedCard() {
	ui.Column().Style(styleCardStyle).Children(func() {
		ui.Row().Style(
			s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start),
			s.Justify(s.SpaceBetween), s.Gap(12), s.Wrap(true),
		).Children(func() {
			ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
				ui.Text(T(a.lang, "live.urlLabel", nil)).Style(styleH3)
				ui.Text(T(a.lang, "live.urlHint", nil)).Style(styleSmallMuted)
			})
			ui.Row().Style(styleBadge, s.Dynamic(func() s.Attr {
				tone := a.liveTone(a.liveCaptureState())
				return s.Of(s.Background(toneSoft(tone)), s.TextColor(toneColor(tone)))
			})).Children(func() {
				statusDotFunc(func() string {
					return a.liveTone(a.liveCaptureState())
				})
				ui.Text(func() string { return a.liveStateLabel(a.liveCaptureState()) }).Style(
					s.FontSize(11), s.FontWeight(s.Semibold),
				)
			})
		})
		ui.Show(func() bool {
			st := a.liveStatus.Get()
			if st == nil || st.SourceKind == "file" {
				return false
			}
			if st.Error != "" {
				return true
			}
			return st.Health != nil && st.Health.Error != ""
		}, func() {
			ui.Text(func() string {
				st := a.liveStatus.Get()
				if st == nil || st.SourceKind == "file" {
					return ""
				}
				if st.Error != "" {
					return TB(a.lang, st.Error)
				}
				if st.Health != nil && st.Health.Error != "" {
					return TB(a.lang, st.Health.Error)
				}
				return ""
			}).Style(s.FontSize(12), s.TextColor(s.Palette.Danger), s.Wrap(true))
		})
		ui.Row().Style(
			s.Width(s.Fill), s.Padding(10, 12), s.Radius(10), s.Gap(10),
			s.Direction(s.Horizontal), s.Align(s.Center),
			s.Background(s.LightDark(s.Hex("#f7f8fb"), s.Hex("#151a23"))),
			s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		).Children(func() {
			ui.Icon(iconBroadcast).Style(icon18, s.TextColor(dimText()), s.NoShrink(true))
			ui.Text(func() string { return a.liveURL() }).Style(
				styleMono, s.Grow(1), s.NoWrap(true), s.Ellipsis("…"), s.TextColor(s.Palette.TextMuted),
			).Tooltip(func() string { return a.liveURL() })
			ui.Button("").Label(T(a.lang, "live.ready.copy", nil)).Style(styleToolbarButton).OnClick(a.copyLiveURL).Children(func() {
				ui.Icon(iconCopy).Style(icon15)
				ui.Text(T(a.lang, "live.ready.copy", nil))
			})
		})
	})
}

func (a *AppUI) liveHero() {
	tone := func() string {
		st := a.liveStatus.Get()
		if st == nil {
			return "idle"
		}
		if st.Health != nil && st.Health.Error != "" {
			return "warn"
		}
		return a.liveTone(st.State)
	}
	ui.Row().Style(styleHero, s.Padding(20, 22), s.Align(s.Start)).Children(func() {
		ui.Box().Style(
			s.Position(s.Absolute), s.Top(-110), s.Right(-40), s.Width(280), s.Height(280), s.Radius(140),
			s.Dynamic(func() s.Attr {
				return ui.GradientFill(ui.RadialGradient{Stops: []ui.GradientStop{
					{Color: toneSoft(tone()), At: 0},
					{Color: s.Transparent, At: 1},
				}})
			}),
		).IgnoreInput(true)
		ui.Column().Style(s.Gap(0), s.Grow(1)).Children(func() {
			ui.DynamicOn(func() string {
				if st := a.liveStatus.Get(); st != nil && st.Running && st.SourceKind != "" {
					return st.SourceKind
				}
				if st := a.liveSettings.Get(); st != nil && st.SourceKind != "" {
					return st.SourceKind
				}
				return "live"
			}, func(mode string) {
				ui.Row().Style(styleSegmented, s.AlignSelf(s.Start), s.MarginBottom(12)).Children(func() {
					segmentButton(T(a.lang, "live.mode.live", nil), mode == "live", func() { a.switchLiveKind("live") })
					segmentButton(T(a.lang, "live.mode.file", nil), mode == "file", func() { a.switchLiveKind("file") })
				})
			})
			ui.Row().Style(styleRow).Children(func() {
				statusDotFunc(tone)
				ui.Text(func() string { return a.liveStateLabel(a.liveStatusValue().State) }).
					Style(s.FontSize(12), s.FontWeight(s.Medium))
			})
			ui.Text(func() string { return a.liveHeadline() }).
				Style(s.FontSize(20), s.FontWeight(s.Bold), s.LetterSpacing(-0.2), s.Wrap(true), s.MarginTop(7))
			ui.Text(func() string {
				kind := a.liveKind()
				source := a.liveSourceValue()
				port := a.liveStatusValue().Port
				if port == 0 {
					if st := a.liveSettings.Get(); st != nil {
						port = st.Port
					}
				}
				modeLabel := T(a.lang, "live.mode.live", nil)
				if kind == "file" {
					modeLabel = T(a.lang, "live.mode.file", nil)
				}
				if source == "" {
					source = "—"
				}
				return modeLabel + " · " + T(a.lang, "live.sourceLine", map[string]any{"source": source, "port": port})
			}).Style(s.FontSize(12), s.TextColor(s.Palette.TextMuted), s.MarginTop(9))
		})
		ui.Row().Style(s.Direction(s.Horizontal), s.Gap(8), s.Wrap(true), s.Align(s.Start)).Children(func() {
			ui.Show(func() bool { return a.liveRunning() }, func() {
				ui.Button("").Label(func() string {
					if a.liveBusy.Get() == "stop" {
						return T(a.lang, "live.stopping", nil)
					}
					return T(a.lang, "live.stop", nil)
				}).Style(styleDangerButton).
					Disabled(func() bool { return a.liveBusy.Get() != "" }).
					OnClick(a.stopLive).Children(func() {
					ui.Dynamic(func() {
						if a.liveBusy.Get() == "stop" {
							spinner(16)
						} else {
							ui.Icon(iconPause).Style(icon16)
						}
					})
					ui.Text(func() string {
						if a.liveBusy.Get() == "stop" {
							return T(a.lang, "live.stopping", nil)
						}
						return T(a.lang, "live.stop", nil)
					})
				})
			}, func() {
				busy := func() bool { return a.liveStartBusy(a.liveKind()) }
				ui.Button("").Label(func() string {
					if busy() {
						return T(a.lang, "live.starting", nil)
					}
					return T(a.lang, "live.start", nil)
				}).Style(stylePrimaryButton).
					Disabled(func() bool {
						if a.liveBusy.Get() != "" || busy() {
							return true
						}
						if a.liveKind() == "live" {
							info := a.liveInfo.Get()
							return info != nil && !info.Supported
						}
						return false
					}).Tooltip(func() string {
					info := a.liveInfo.Get()
					if a.liveKind() == "live" && info != nil && !info.Supported {
						return T(a.lang, "live.config.unsupported", nil)
					}
					return ""
				}).OnClick(func() {
					if a.liveKind() == "file" {
						a.startReplay()
					} else {
						a.startLiveCapture()
					}
				}).Children(func() {
					ui.Dynamic(func() {
						if busy() {
							spinner(16)
						} else {
							ui.Icon(iconPlay).Style(icon16)
						}
					})
					ui.Text(func() string {
						if busy() {
							return T(a.lang, "live.starting", nil)
						}
						return T(a.lang, "live.start", nil)
					})
				})
			})
			ui.Button("").Label(T(a.lang, "live.refresh", nil)).Style(styleGhostButton).Disabled(func() bool {
				return a.liveBusy.Get() != ""
			}).OnClick(func() { go a.refreshLiveInfo() }).Children(func() {
				ui.Icon(iconRefresh).Style(icon15)
				ui.Text(T(a.lang, "live.refresh", nil))
			})
		})
	})
}

func (a *AppUI) liveHeadline() string {
	st := a.liveStatus.Get()
	if st != nil {
		if st.Health != nil && st.Health.Error != "" {
			return TB(a.lang, st.Health.Error)
		}
		if st.Error != "" {
			return TB(a.lang, st.Error)
		}
		switch st.State {
		case liveRunning:
			if st.Health != nil && st.Health.Active && st.Health.Status != "waiting" {
				return T(a.lang, "live.headline.active", map[string]any{"kills": st.Health.Kills, "deaths": st.Health.Deaths})
			}
			if a.liveKind() == "file" {
				return T(a.lang, "live.headline.fileIdle", nil)
			}
			return T(a.lang, "live.headline.liveIdle", nil)
		case livePreparing:
			return T(a.lang, "live.headline.preparing", nil)
		case liveStarting:
			return T(a.lang, "live.headline.starting", nil)
		case liveReconnecting:
			return T(a.lang, "live.headline.reconnecting", nil)
		case liveError:
			return T(a.lang, "live.headline.error", nil)
		}
	}
	if a.liveKind() == "file" {
		return T(a.lang, "live.headline.fileIdle", nil)
	}
	return T(a.lang, "live.headline.liveIdle", nil)
}

func (a *AppUI) liveSourceLabel(name string) string {
	for _, src := range a.liveSources.Peek() {
		if src.Name == name {
			return defaultString(src.Label, src.Name)
		}
	}
	return name
}

func (a *AppUI) liveSourceName(label string) string {
	for _, src := range a.liveSources.Peek() {
		if defaultString(src.Label, src.Name) == label {
			return src.Name
		}
	}
	return label
}

func (a *AppUI) liveSourceValue() string {
	if a.liveKind() == "file" {
		return a.replayFileValue()
	}
	return a.liveCaptureSourceValue()
}

func (a *AppUI) liveDependency() {
	ui.Show(func() bool {
		info := a.liveInfo.Get()
		return info != nil && info.FFmpegPath == ""
	}, func() {
		info := a.liveInfo.Peek()
		if info == nil {
			return
		}
		ui.Row().Style(
			styleCardStyle,
			s.Direction(s.Horizontal), s.Align(s.Start), s.Gap(12),
			s.Background(s.LightDark(s.Hex("#fff7e6"), s.Hex("#261f0d"))),
			s.BorderColor(s.LightDark(s.Hex("#f0d9a8"), s.Hex("#4a3b17"))),
		).Children(func() {
			ui.Icon(iconDownload).Style(icon18, s.TextColor(s.Palette.Warning))
			ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
				ui.Text(T(a.lang, "live.ffmpeg.missingTitle", nil)).Style(styleBold)
				ui.Text(func() string {
					if info.FFmpegDownloadable {
						return T(a.lang, "live.ffmpeg.missingHint", map[string]any{"size": fmtBytes(info.FFmpegDownloadSize)})
					}
					return TB(a.lang, defaultString(info.FFmpegDownloadError, info.FFmpegError))
				}).Style(styleSmallMuted)
				ui.Text(T(a.lang, "live.ffmpeg.license", nil)).Style(styleTiny)
			})
			ui.Row().Style(styleRow).Children(func() {
				if info.FFmpegDownloadable {
					appPrimary("").Label(T(a.lang, "live.ffmpeg.download", nil)).
						Disabled(func() bool { return a.liveBusy.Get() != "" || a.liveRunning() }).
						OnClick(func() { a.downloadFFmpeg(false) }).Children(func() {
						ui.Dynamic(func() {
							if a.liveBusy.Get() == "ffmpeg" {
								spinner(14)
							} else {
								ui.Icon(iconDownload).Style(icon15)
							}
						})
						ui.Text(T(a.lang, "live.ffmpeg.download", nil))
					})
				}
				ui.Button("").Label(T(a.lang, "live.ffmpeg.pick", nil)).Style(styleToolbarButton).OnClick(a.pickFFmpeg).Children(func() {
					ui.Icon(iconFolder).Style(icon15)
					ui.Text(T(a.lang, "live.ffmpeg.pick", nil))
				})
			})
		})
	})
}

func (a *AppUI) liveProgressCard() {
	ui.Show(func() bool {
		st := a.liveStatus.Get()
		return st != nil && st.Progress != nil && !a.replayRunning()
	}, func() {
		st := a.liveStatus.Peek()
		if st == nil || st.Progress == nil {
			return
		}
		progress := st.Progress
		label := a.progressLabel(progress.Label)
		pct := 0.0
		if progress.Total > 0 {
			pct = float64(progress.Done) / float64(progress.Total)
			if pct > 1 {
				pct = 1
			}
		}
		card(func() {
			ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Justify(s.SpaceBetween)).Children(func() {
				ui.Text(func() string {
					text := label
					if progress.Total > 0 {
						text += " · " + T(a.lang, "live.progress.bytes", map[string]any{
							"done": fmtBytes(progress.Done), "total": fmtBytes(progress.Total),
						})
					}
					return text
				}).Style(s.FontSize(13))
				ui.Text(func() string {
					if progress.Total > 0 {
						return intString(int(pct*100)) + "%"
					}
					return ""
				}).Style(s.FontSize(13), s.FontWeight(s.Bold))
			})
			ui.ProgressBar(func() float64 { return pct }).Style(s.Width(s.Fill))
		})
	})
}

func (a *AppUI) progressLabel(label string) string {
	switch label {
	case "运行时组件":
		return T(a.lang, "live.progress.runtime", nil)
	case "ffmpeg":
		return T(a.lang, "live.progress.ffmpeg", nil)
	case "ffmpeg-extract":
		return T(a.lang, "live.progress.ffmpeg-extract", nil)
	case "":
		return T(a.lang, "live.progress.preparing", nil)
	default:
		return label
	}
}

func (a *AppUI) liveStats() {
	ui.Row().Style(s.Width(s.Fill), s.Gap(10), s.Wrap(true)).Children(func() {
		wrapStat(func() {
			statCard(T(a.lang, "live.stat.kd", nil),
				func() string {
					if h := a.liveHealth(); h != nil {
						return intString(h.Kills) + "/" + intString(h.Deaths)
					}
					return T(a.lang, "live.stat.none", nil)
				},
				func() string {
					if h := a.liveHealth(); h != nil && h.Active {
						return T(a.lang, "live.stat.battleHint", map[string]any{
							"context": defaultString(h.Context, "—"), "hmm": defaultString(h.HMM, "—"),
						})
					}
					return T(a.lang, "live.stat.waitingBattle", nil)
				}, "ok")
		})
		wrapStat(func() {
			statCard(T(a.lang, "live.stat.teamKd", nil),
				func() string {
					if h := a.liveHealth(); h != nil {
						return intString(h.TeamKills) + "/" + intString(h.TeamDeaths)
					}
					return T(a.lang, "live.stat.none", nil)
				},
				func() string {
					if st := a.liveSettings.Get(); st != nil && st.Team {
						return T(a.lang, "live.config.teamHint", nil)
					}
					return T(a.lang, "live.stat.teamKdOff", nil)
				}, "info")
		})
		wrapStat(func() {
			statCard(T(a.lang, "live.stat.alive", nil),
				func() string {
					if h := a.liveHealth(); h != nil {
						return intString(h.AliveSelf) + " / " + intString(h.AliveEnemy)
					}
					return T(a.lang, "live.stat.none", nil)
				},
				func() string {
					if h := a.liveHealth(); h != nil {
						return defaultString(h.Scene, T(a.lang, "live.stat.waitingBattle", nil))
					}
					return T(a.lang, "live.stat.waitingBattle", nil)
				}, "idle")
		})
		wrapStat(func() {
			statCard(T(a.lang, "live.stat.battleTime", nil),
				func() string {
					h := a.liveHealth()
					if h == nil || !h.Active {
						return T(a.lang, "live.stat.waitingBattle", nil)
					}
					if h.HasTimer {
						return fmtLiveDuration(h.Timer)
					}
					return fmtLiveDuration(h.BattleT)
				},
				func() string {
					h := a.liveHealth()
					if h == nil || !h.Active {
						return ""
					}
					text := fmtLiveDuration(h.BattleT)
					if h.Scene != "" {
						text += " · " + h.Scene
					}
					return text
				}, "info")
		})
	})
}

func (a *AppUI) liveHealth() *LiveHealth {
	st := a.liveStatus.Get()
	if st == nil {
		return nil
	}
	return st.Health
}

func (a *AppUI) liveHealthStrip() {
	ui.Row().Style(
		s.Width(s.Fill), s.Padding(8, 14), s.Radius(999), s.Gap(12),
		s.Direction(s.Horizontal), s.Align(s.Center), s.Wrap(true),
		s.Background(s.Palette.Surface), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		cardShadow,
	).Children(func() {
		ui.Row().Style(s.Direction(s.Horizontal), s.Gap(7), s.Align(s.Center)).Children(func() {
			statusDotFunc(a.healthTone)
			ui.Text(func() string { return a.healthLabel() }).Style(
				s.FontSize(11.5), s.FontWeight(s.Semibold),
				s.Dynamic(func() s.Attr { return s.TextColor(toneColor(a.healthTone())) }),
			)
		})
		ui.Box().Style(s.Width(1), s.Height(14), s.Background(s.Palette.BorderStrong))
		ui.Row().Style(s.Direction(s.Horizontal), s.Gap(6), s.Align(s.Center)).Children(func() {
			ui.Icon(iconBroadcast).Style(icon14,
				s.Dynamic(func() s.Attr {
					st := a.liveStatus.Get()
					switch {
					case st != nil && st.Clients > 0:
						return s.TextColor(s.Palette.Success)
					case st != nil && st.Running && st.OBSRunning:
						return s.TextColor(s.Palette.Warning)
					default:
						return s.TextColor(dimText())
					}
				}),
			)
			ui.Text(func() string {
				st := a.liveStatus.Get()
				if st == nil {
					return T(a.lang, "live.health.obsIdle", nil)
				}
				if st.Clients > 0 {
					return T(a.lang, "live.health.obsConnected", map[string]any{"count": st.Clients})
				}
				if st.Running && st.OBSRunning {
					return T(a.lang, "live.health.obsRunning", nil)
				}
				return T(a.lang, "live.health.obsIdle", nil)
			}).Style(s.FontSize(11.5), s.TextColor(dimText()))
		})
		ui.Text(func() string {
			st := a.liveStatus.Get()
			if st == nil || st.State != liveRunning {
				return ""
			}
			return T(a.lang, "live.uptime", map[string]any{"time": fmtLiveDuration(float64(st.UptimeSeconds))})
		}).Style(
			s.FontSize(11), s.TextColor(dimText()), s.Font("monospace"),
			s.MarginLeft(s.AutoMargin),
		)
	})
}

func (a *AppUI) healthTone() string {
	st := a.liveStatus.Get()
	if st == nil || !st.Running {
		return "idle"
	}
	h := st.Health
	if h != nil && h.Error != "" {
		return "warn"
	}
	if h == nil {
		if st.State == liveReconnecting {
			return "warn"
		}
		return "run"
	}
	switch h.Status {
	case "smooth":
		return "ok"
	case "waiting":
		return "run"
	case "lagging", "dropping", "stall":
		return "warn"
	}
	if h.QueueMs > 300 || h.DroppedFrames > 0 || h.CaptureDropsRecent > 0 {
		return "warn"
	}
	return "ok"
}

func (a *AppUI) healthLabel() string {
	st := a.liveStatus.Get()
	if st == nil || !st.Running {
		return T(a.lang, "live.health.idle", nil)
	}
	if st.Health == nil {
		return a.liveStateLabel(st.State)
	}
	h := st.Health
	if h.Error != "" {
		return TB(a.lang, h.Error)
	}
	switch h.Status {
	case "waiting":
		return T(a.lang, "live.health.waiting", nil)
	case "dropping":
		if h.Reason == "capture" {
			return T(a.lang, "live.health.captureDropped", map[string]any{"count": h.CaptureDropsRecent})
		}
		return T(a.lang, "live.health.dropped", map[string]any{"count": h.DroppedFrames})
	case "lagging":
		if h.Reason == "stall" {
			return T(a.lang, "live.health.stalled", map[string]any{"seconds": fmt.Sprintf("%.1f", float64(h.LastFrameAgeMs)/1000)})
		}
		return T(a.lang, "live.health.slow", map[string]any{
			"fps": fmt.Sprintf("%.1f", h.FPSActual), "target": fmt.Sprintf("%.0f", h.TargetFPS),
		})
	case "smooth":
		return T(a.lang, "live.health.smooth", nil)
	}
	switch {
	case h.QueueMs > 300:
		return T(a.lang, "live.health.buffering", map[string]any{"seconds": strings.TrimSuffix(fmtLiveDuration(h.QueueMs/1000), ":00")})
	case h.CaptureDropsRecent > 0:
		return T(a.lang, "live.health.captureDropped", map[string]any{"count": h.CaptureDropsRecent})
	case h.DroppedFrames > 0:
		return T(a.lang, "live.health.dropped", map[string]any{"count": h.DroppedFrames})
	default:
		return T(a.lang, "live.health.smooth", nil)
	}
}

// ------------------------------------------------------------------ config

var liveUILangOptions = []struct {
	value string
	key   string
}{
	{overlayLangAuto, "live.config.uiLangAuto"},
	{"zh-Hans", "live.config.uiLangZhHans"},
	{"zh-Hant", "live.config.uiLangZhHant"},
	{"ja", "live.config.uiLangJa"},
	{"en", "live.config.uiLangEn"},
}

func (a *AppUI) liveUILangField() {
	settings := a.liveSettings.Peek()
	if settings == nil {
		return
	}
	labels := make([]string, len(liveUILangOptions))
	current := labels[0]
	for i, option := range liveUILangOptions {
		labels[i] = T(a.lang, option.key, nil)
		if option.value == normalizeLiveUILang(settings.UILang) {
			current = labels[i]
		}
	}
	selected := ui.NewSignal(current)
	ui.Column().Style(s.Gap(5), s.MaxWidth(320)).Children(func() {
		ui.Text(T(a.lang, "live.config.uiLang", nil)).Style(styleFieldLabel)
		ui.Select(selected, labels).OnChange(func() {
			value := selected.Peek()
			for i, label := range labels {
				if label == value {
					a.updateLiveSetting(func(next *LiveSettings) {
						next.UILang = liveUILangOptions[i].value
					})
					return
				}
			}
		})
		ui.Text(T(a.lang, "live.config.uiLangHint", nil)).Style(styleTiny)
	})
}

func (a *AppUI) liveConfig() {
	ui.Column().Style(styleCardStyle).Children(func() {
		ui.Column().Style(s.Gap(3)).Children(func() {
			ui.Text(func() string {
				if a.liveKind() == "file" {
					return T(a.lang, "live.guide.fileTitle", nil)
				}
				return T(a.lang, "live.guide.liveTitle", nil)
			}).Style(styleH3)
			ui.Text(func() string {
				if a.liveKind() == "file" {
					return T(a.lang, "live.guide.fileHint", nil)
				}
				return T(a.lang, "live.guide.liveHint", nil)
			}).Style(styleSmallMuted)
		})
		ui.Show(func() bool { return a.liveSettings.Get() == nil }, func() {
			ui.Row().Style(styleRow, s.Padding(12)).Children(func() {
				spinner(20)
				ui.Text(T(a.lang, "live.progress.preparing", nil)).Style(styleSmallMuted)
			})
		})
		ui.Show(func() bool {
			settings := a.liveSettings.Get()
			return settings != nil && a.liveKind() == "live"
		}, a.liveGuide)
		ui.Show(func() bool {
			settings := a.liveSettings.Get()
			return settings != nil && a.liveKind() == "file"
		}, a.liveFileGuide)
	})
}

func (a *AppUI) liveGuide() {
	settings := a.liveSettings.Peek()
	if settings == nil {
		return
	}
	ui.Column().Style(s.Gap(14)).Children(func() {
		ui.DynamicOn(func() string {
			return strings.Join(a.envMissing(), "|")
		}, func(string) {
			missing := ui.Untrack(func() []string { return a.envMissing() })
			envReady := len(missing) == 0
			stepHeader(func() bool { return len(a.envMissing()) == 0 }, "1", T(a.lang, "live.guide.stepEnv", nil), func() ui.Element {
				if envReady {
					return pill(T(a.lang, "live.guide.envReady", nil), "ok")
				}
				return pill(T(a.lang, "live.guide.envMissing", map[string]any{"items": strings.Join(missing, T(a.lang, "live.guide.listSeparator", nil))}), "warn")
			}, func() {
				if envReady {
					return
				}
				ui.Dynamic(func() {
					info := a.liveInfo.Get()
					if info == nil || info.FFmpegPath != "" {
						return
					}
					if info.FFmpegDownloadable {
						ui.Text(T(a.lang, "live.ffmpeg.missingHint", map[string]any{"size": fmtBytes(info.FFmpegDownloadSize)})).Style(styleSmallMuted)
						return
					}
					msg := defaultString(info.FFmpegDownloadError, info.FFmpegError)
					if msg != "" {
						ui.Text(TB(a.lang, msg)).Style(s.FontSize(12), s.TextColor(s.Palette.Warning), s.Wrap(true))
					}
				})
				ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
					ui.Button("").Label(func() string {
						info := a.liveInfo.Peek()
						if info != nil && info.FFmpegPath == "" && info.FFmpegDownloadable {
							return T(a.lang, "live.ffmpeg.download", nil)
						}
						return T(a.lang, "live.guide.prepare", nil)
					}).Style(stylePrimaryButton).Disabled(func() bool {
						return a.liveBusy.Get() != "" || a.liveRunning()
					}).OnClick(func() {
						info := a.liveInfo.Peek()
						if info != nil && info.FFmpegPath == "" && info.FFmpegDownloadable {
							a.downloadFFmpeg(false)
							return
						}
						a.prepareLive(false)
					}).Children(func() {
						ui.Dynamic(func() {
							if a.liveBusy.Get() == "ffmpeg" || a.liveBusy.Get() == "prepare" {
								spinner(14)
							} else {
								ui.Icon(iconDownload).Style(icon15)
							}
						})
						ui.Text(func() string {
							info := a.liveInfo.Peek()
							if info != nil && info.FFmpegPath == "" && info.FFmpegDownloadable {
								return T(a.lang, "live.ffmpeg.download", nil)
							}
							return T(a.lang, "live.guide.prepare", nil)
						})
					})
					ui.Show(func() bool {
						info := a.liveInfo.Get()
						return info != nil && info.FFmpegPath == ""
					}, func() {
						ui.Button("").Label(T(a.lang, "live.ffmpeg.pick", nil)).Style(styleToolbarButton).OnClick(a.pickFFmpeg).Children(func() {
							ui.Icon(iconFolder).Style(icon15)
							ui.Text(T(a.lang, "live.ffmpeg.pick", nil))
						})
					})
				})
			})
		})

		stepHeader(func() bool { return strings.TrimSpace(a.liveCaptureSourceValue()) != "" }, "2", T(a.lang, "live.guide.stepSource", nil), nil, func() {
			source := ui.NewSignal(a.liveSourceLabel(settings.Source))
			ui.Row().Style(styleInputRow).Children(func() {
				ui.Combobox(source, func() []string {
					names := make([]string, 0, len(a.liveSources.Get()))
					for _, src := range a.liveSources.Get() {
						names = append(names, defaultString(src.Label, src.Name))
					}
					return names
				}).Placeholder(T(a.lang, "live.config.sourcePlaceholder", nil)).
					Label(T(a.lang, "live.config.source", nil)).
					OnChange(func() {
						value := a.liveSourceName(source.Peek())
						a.updateLiveSetting(func(s *LiveSettings) { s.Source = value })
					}).Style(s.Grow(1))
				ui.Button("").Label(T(a.lang, "live.config.refreshSources", nil)).Style(styleToolbarButton).
					Disabled(func() bool {
						info := a.liveInfo.Get()
						return a.sourcesBusy.Get() || info == nil || !info.Supported
					}).OnClick(func() { a.loadLiveSources(true) }).Children(func() {
					ui.Dynamic(func() {
						if a.sourcesBusy.Get() {
							spinner(14)
						} else {
							ui.Icon(iconRefresh).Style(icon15)
						}
					})
					ui.Text(T(a.lang, "live.config.refreshSources", nil))
				})
			})
			ui.Text(func() string {
				info := a.liveInfo.Get()
				if info != nil && !info.Supported {
					return T(a.lang, "live.config.unsupported", nil)
				}
				return T(a.lang, "live.guide.sourceTip", nil)
			}).Style(styleSmallMuted)
			a.liveUILangField()
			ui.Show(func() bool {
				return strings.Contains(strings.ToLower(a.liveCaptureSourceValue()), "veyra")
			}, func() {
				ui.Text(T(a.lang, "live.guide.veyraTip", nil)).Style(s.FontSize(12), s.TextColor(s.Palette.Warning))
			})
			ui.Show(func() bool {
				info := a.liveInfo.Get()
				return info != nil && info.Platform == "darwin" && info.CameraPermission != "authorized"
			}, func() {
				info := a.liveInfo.Peek()
				denied := info != nil && (info.CameraPermission == "denied" || info.CameraPermission == "restricted")
				key := "live.guide.macPermission"
				if denied {
					key = "live.guide.macCameraDenied"
				}
				ui.Text(T(a.lang, key, nil)).Style(s.FontSize(11.5), s.TextColor(s.Palette.Warning), s.Wrap(true))
				if denied {
					ui.Button("").Label(T(a.lang, "live.guide.openCameraSettings", nil)).Style(styleSmallGhost).
						OnClick(func() {
							a.runProfileAction(func() error { return a.svc.OpenCameraSettings() }, "")
						}).Children(func() {
						ui.Text(T(a.lang, "live.guide.openCameraSettings", nil))
					})
				}
			})
			ui.Text(T(a.lang, "live.guide.startHint", nil)).Style(styleSmallMuted)
		})

		stepHeader(nil, "3", T(a.lang, "live.guide.stepObs", nil), func() ui.Element {
			return pill(func() string {
				st := a.liveStatus.Get()
				if st == nil {
					return T(a.lang, "live.health.obsIdle", nil)
				}
				if st.Clients > 0 {
					return T(a.lang, "live.health.obsConnected", map[string]any{"count": st.Clients})
				}
				if st.State == liveRunning && st.OBSRunning {
					return T(a.lang, "live.health.obsRunning", nil)
				}
				return T(a.lang, "live.health.obsIdle", nil)
			}(), func() string {
				st := a.liveStatus.Get()
				if st != nil && st.Clients > 0 {
					return "ok"
				}
				if st != nil && st.State == liveRunning && st.OBSRunning {
					return "warn"
				}
				return "idle"
			}())
		}, func() {
			ui.Row().Style(s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Center), s.Wrap(true)).Children(func() {
				ui.Text(func() string { return a.liveURL() }).Style(styleMono)
				ui.Button("").Label(T(a.lang, "live.copyUrl", nil)).Style(styleToolbarButton).OnClick(a.copyLiveURL).Children(func() {
					ui.Icon(iconCopy).Style(icon15)
					ui.Text(T(a.lang, "live.copyUrl", nil))
				})
				ui.Button("").Label(T(a.lang, "live.openPreview", nil)).Style(styleToolbarButton).
					Disabled(func() bool { return !a.liveCaptureRunning() }).
					OnClick(func() { a.runProfileAction(func() error { return a.svc.OpenLiveURL() }, "") }).Children(func() {
					ui.Icon(iconExternal).Style(icon15)
					ui.Text(T(a.lang, "live.openPreview", nil))
				})
			})
			ui.Text(T(a.lang, "live.guide.obsInstruction", nil)).Style(styleSmallMuted)
			ui.Show(func() bool {
				st := a.liveStatus.Get()
				return st != nil && st.State == liveRunning && st.Clients == 0
			}, func() {
				st := a.liveStatus.Peek()
				if st == nil {
					return
				}
				ui.Row().Style(
					s.Width(s.Fill), s.Padding(10, 12), s.Radius(8), s.Gap(8), s.Align(s.Start),
					s.Background(s.Palette.Background), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
				).Children(func() {
					ui.Icon(iconBroadcast).Style(icon16, s.TextColor(s.Palette.Warning))
					ui.Column().Style(s.Gap(2), s.Grow(1)).Children(func() {
						if st.OBSRunning {
							ui.Text(T(a.lang, "live.obs.detectedTitle", nil)).Style(styleBold)
							ui.Text(T(a.lang, "live.obs.detectedHint", nil)).Style(styleSmallMuted)
						} else {
							ui.Text(T(a.lang, "live.obs.missingTitle", nil)).Style(styleBold)
							ui.Text(T(a.lang, "live.obs.missingHint", nil)).Style(styleSmallMuted)
						}
					})
				})
			})
		})
	})
}

func stepHeader(done func() bool, index, title string, status func() ui.Element, body func()) ui.Element {
	isDone := func() bool { return done != nil && done() }
	return ui.Column().Style(
		s.Width(s.Fill), s.Padding(14, 0), s.Gap(10),
		s.BorderWidth(1, 0, 0, 0), s.BorderColor(s.Palette.Border),
	).Children(func() {
		ui.Row().Style(s.Direction(s.Horizontal), s.Gap(12), s.Align(s.Start)).Children(func() {
			ui.Box().Style(
				s.Width(24), s.Height(24), s.Radius(12), s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true),
				s.Background(func() s.Color {
					if isDone() {
						return okSoft()
					}
					return accentSoft()
				}),
			).Children(func() {
				ui.Text(index).Style(
					s.FontSize(12), s.FontWeight(s.Bold), s.TextColor(accentInk()),
				).Hidden(func() bool { return isDone() })
				ui.Icon(iconCheck).Style(icon14, s.TextColor(s.Palette.Success)).
					Hidden(func() bool { return !isDone() })
			})
			ui.Column().Style(s.Gap(8), s.Grow(1)).Children(func() {
				ui.Row().Style(s.Direction(s.Horizontal), s.Gap(10), s.Wrap(true), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
					ui.Text(title).Style(s.FontSize(12.5), s.FontWeight(s.Semibold))
					if status != nil {
						ui.Dynamic(func() { status() })
					}
				})
				body()
			})
		})
	})
}

func pill(text, tone string) ui.Element {
	return ui.Row().Style(
		s.Direction(s.Horizontal), s.Gap(6), s.Align(s.Center),
		s.Padding(3, 9), s.Radius(999), s.FontSize(11), s.FontWeight(s.Semibold),
		s.Background(toneSoft(tone)), s.TextColor(toneColor(tone)),
	).Children(func() {
		statusDot(tone)
		ui.Text(text).Style(s.FontSize(11), s.FontWeight(s.Semibold))
	})
}

func (a *AppUI) envMissing() []string {
	info := a.liveInfo.Get()
	status := a.liveStatus.Get()
	modelsReady := false
	if status != nil {
		modelsReady = status.ModelsReady
	}
	if !modelsReady && info != nil {
		modelsReady = info.ModelsReady
	}
	var missing []string
	if info == nil || info.DenoPath == "" || info.DenoError != "" {
		missing = append(missing, T(a.lang, "live.guide.envDeno", nil))
	}
	if info == nil || info.FFmpegPath == "" {
		missing = append(missing, T(a.lang, "live.guide.envFfmpeg", nil))
	}
	if !modelsReady {
		missing = append(missing, T(a.lang, "live.guide.envModels", nil))
	}
	if info == nil || info.ScriptVersion == "" || info.ScriptError != "" {
		missing = append(missing, T(a.lang, "live.guide.envScript", nil))
	}
	return missing
}

func (a *AppUI) liveURL() string {
	st := a.liveStatus.Get()
	if st != nil && st.URL != "" {
		return st.URL
	}
	port := 8765
	if s := a.liveSettings.Get(); s != nil && s.Port > 0 {
		port = s.Port
	}
	return "http://127.0.0.1:" + intString(port) + "/"
}

func (a *AppUI) liveFileGuide() {
	settings := a.liveSettings.Peek()
	if settings == nil {
		return
	}
	file := ui.NewSignal(settings.File)
	loop := ui.NewSignal(settings.Loop)
	ui.Column().Style(s.Width(s.Fill), s.Gap(14)).Children(func() {
		stepHeader(func() bool { return strings.TrimSpace(settings.File) != "" }, "1", T(a.lang, "live.config.file", nil), nil, func() {
			ui.Row().Style(styleInputRow).Children(func() {
				ui.TextInput(file).Placeholder(`C:\recordings\battle.mkv`).
					Label(T(a.lang, "live.config.file", nil)).
					Style(s.Grow(1), s.MinWidth(200)).
					OnChange(func() {
						value := file.Peek()
						a.updateLiveSetting(func(s *LiveSettings) { s.File = value })
					})
				ui.Button("").Label(T(a.lang, "live.config.pickFile", nil)).Style(styleToolbarButton).OnClick(a.pickLiveFile).Children(func() {
					ui.Icon(iconFolder).Style(icon15)
					ui.Text(T(a.lang, "live.config.pickFile", nil))
				})
			})
			a.liveUILangField()
		})
		ui.Row().Style(s.Width(s.Fill), s.Gap(16), s.Wrap(true)).Children(func() {
			ui.Switch(loop, T(a.lang, "live.config.loop", nil)).OnChange(func() {
				value := loop.Peek()
				a.updateLiveSetting(func(s *LiveSettings) { s.Loop = value })
			})
		})
		a.replayCard()
	})
}

func (a *AppUI) liveReplayTab() {
	ui.ScrollView().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
		ui.Column().Style(s.Padding(20, 28, 32, 28), s.Gap(16)).Children(func() {
			a.liveReplayEnvNotice()
			ui.Show(func() bool { return a.liveCaptureRunning() }, func() { a.liveCaptureRunningNotice() })
			a.liveReplayFormCard()
			a.replayCard()
		})
	})
}

func (a *AppUI) liveReplayEnvNotice() {
	ui.DynamicOn(func() string {
		if a.liveRunning() {
			return ""
		}
		return strings.Join(a.envMissing(), "|")
	}, func(key string) {
		if key == "" {
			return
		}
		missing := ui.Untrack(func() []string { return a.envMissing() })
		ui.Row().Style(
			styleCardStyle,
			s.Direction(s.Horizontal), s.Align(s.Start), s.Gap(12), s.Wrap(true),
			s.Background(s.LightDark(s.Hex("#fff7e6"), s.Hex("#261f0d"))),
			s.BorderColor(s.LightDark(s.Hex("#f0d9a8"), s.Hex("#4a3b17"))),
		).Children(func() {
			ui.Icon(iconAlert).Style(icon18, s.TextColor(s.Palette.Warning), s.NoShrink(true))
			ui.Column().Style(s.Gap(4), s.Grow(1), s.Basis(260)).Children(func() {
				ui.Text(T(a.lang, "live.replay.envMissingTitle", nil)).Style(styleBold)
				ui.Text(T(a.lang, "live.guide.envMissing", map[string]any{
					"items": strings.Join(missing, T(a.lang, "live.guide.listSeparator", nil)),
				})).Style(styleSmallMuted, s.Wrap(true))
			})
			ui.Button("").Label(T(a.lang, "live.guide.prepare", nil)).Style(stylePrimaryButton).
				Disabled(func() bool { return a.liveBusy.Get() != "" || a.liveRunning() }).
				OnClick(func() {
					info := a.liveInfo.Peek()
					if info != nil && info.FFmpegPath == "" && info.FFmpegDownloadable {
						a.downloadFFmpeg(false)
						return
					}
					a.prepareLive(false)
				}).Children(func() {
				ui.Dynamic(func() {
					if a.liveBusy.Get() == "ffmpeg" || a.liveBusy.Get() == "prepare" {
						spinner(14)
					} else {
						ui.Icon(iconDownload).Style(icon15)
					}
				})
				ui.Text(T(a.lang, "live.guide.prepare", nil))
			})
		})
	})
}

func (a *AppUI) liveReplayFormCard() {
	settings := a.liveSettings.Peek()
	if settings == nil {
		return
	}
	file := ui.NewSignal(settings.File)
	loop := ui.NewSignal(settings.Loop)
	ui.Watch(func() *LiveSettings { return a.liveSettings.Get() }, func(next, _ *LiveSettings) {
		if next == nil {
			return
		}
		if file.Peek() != next.File {
			file.Set(next.File)
		}
		if loop.Peek() != next.Loop {
			loop.Set(next.Loop)
		}
	})
	card(func() {
		ui.Row().Style(s.Direction(s.Horizontal), s.Gap(12), s.Align(s.Center)).Children(func() {
			ui.Box().Style(
				s.Width(36), s.Height(36), s.Radius(10), s.Align(s.Center), s.Justify(s.Center),
				s.NoShrink(true), s.Background(accentSoft()),
			).Children(func() {
				ui.Icon(iconPlay).Style(icon16, s.TextColor(accentInk()))
			})
			ui.Column().Style(s.Gap(2), s.Grow(1)).Children(func() {
				ui.Text(T(a.lang, "live.guide.fileTitle", nil)).Style(styleH3)
				ui.Text(T(a.lang, "live.guide.fileHint", nil)).Style(styleSmallMuted)
			})
		})
		ui.Row().Style(styleInputRow).Children(func() {
			ui.TextInput(file).Placeholder(`C:\recordings\battle.mkv`).
				Label(T(a.lang, "live.config.file", nil)).
				Style(s.Grow(1), s.MinWidth(220)).
				OnChange(func() {
					value := file.Peek()
					a.updateLiveSetting(func(s *LiveSettings) { s.File = value })
				})
			ui.Button("").Label(T(a.lang, "live.config.pickFile", nil)).Style(styleToolbarButton).OnClick(a.pickLiveFile).Children(func() {
				ui.Icon(iconFolder).Style(icon15)
				ui.Text(func() string {
					if strings.TrimSpace(file.Get()) != "" {
						return T(a.lang, "live.replay.change", nil)
					}
					return T(a.lang, "live.config.pickFile", nil)
				})
			})
		})
		a.liveUILangField()
		ui.Row().Style(s.Width(s.Fill), s.Gap(16), s.Wrap(true), s.Align(s.Center)).Children(func() {
			ui.Switch(loop, T(a.lang, "live.config.loop", nil)).OnChange(func() {
				value := loop.Peek()
				a.updateLiveSetting(func(s *LiveSettings) { s.Loop = value })
			})
		})
		ui.Text(T(a.lang, "live.replay.remuxHint", nil)).Style(styleTiny)
		ui.Row().Style(
			s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center),
			s.Justify(s.SpaceBetween), s.Gap(12), s.Wrap(true),
			s.Padding(10, 0, 0, 0), s.BorderWidth(1, 0, 0, 0), s.BorderColor(s.Palette.Border),
		).Children(func() {
			ui.Text(func() string {
				name := strings.TrimSpace(file.Get())
				if a.replayRunning() {
					replayName := a.replayFileValue()
					if replayName == "" {
						replayName = baseName(name)
					}
					if replayName == "" {
						return T(a.lang, "live.console.replay", nil)
					}
					return T(a.lang, "live.console.replay", nil) + " · " + replayName
				}
				if name == "" {
					return T(a.lang, "live.replay.emptyHint", nil)
				}
				return T(a.lang, "live.replay.readyHint", map[string]any{"name": baseName(name)})
			}).Style(styleSmallMuted, s.Grow(1), s.Wrap(true))
			ui.Show(func() bool { return a.replayRunning() }, func() {
				ui.Button("").Label(T(a.lang, "live.stopReplay", nil)).Style(styleDangerButton).
					Disabled(func() bool { return a.liveBusy.Get() != "" }).
					OnClick(a.stopLive).Children(func() {
					ui.Dynamic(func() {
						if a.liveBusy.Get() == "stop" {
							spinner(14)
						} else {
							ui.Icon(iconPause).Style(icon15)
						}
					})
					ui.Text(func() string {
						if a.liveBusy.Get() == "stop" {
							return T(a.lang, "live.stopping", nil)
						}
						return T(a.lang, "live.stopReplay", nil)
					})
				})
			})
			ui.Show(func() bool { return !a.replayRunning() }, func() {
				appPrimary("").Label(T(a.lang, "live.replay.start", nil)).
					Disabled(func() bool {
						return a.liveBusy.Get() != "" || strings.TrimSpace(file.Get()) == "" || len(a.envMissing()) > 0 || a.liveCaptureRunning()
					}).Tooltip(func() string {
					if a.liveCaptureRunning() {
						return T(a.lang, "live.replay.tooltipLiveRunning", nil)
					}
					if missing := a.envMissing(); len(missing) > 0 {
						return T(a.lang, "live.guide.envMissing", map[string]any{
							"items": strings.Join(missing, T(a.lang, "live.guide.listSeparator", nil)),
						})
					}
					return ""
				}).OnClick(a.startReplay).Children(func() {
					ui.Dynamic(func() {
						if a.liveStartBusy("file") {
							spinner(14)
						} else {
							ui.Icon(iconPlay).Style(icon15)
						}
					})
					ui.Text(T(a.lang, "live.replay.start", nil))
				})
			})
		})
	})
}

func (a *AppUI) replayCard() {
	ui.Show(func() bool {
		return a.replayPreparing()
	}, func() {
		card(func() {
			ui.Row().Style(styleRow).Children(func() {
				spinner(22)
				ui.Column().Style(s.Gap(2)).Children(func() {
					ui.Text(func() string {
						if a.liveStatusValue().State == livePreparing {
							return T(a.lang, "live.replay.preparing", nil)
						}
						return T(a.lang, "live.replay.starting", nil)
					}).Style(styleBold)
					ui.Text(func() string {
						st := a.liveStatus.Get()
						if st != nil && st.Progress != nil {
							return a.progressLabel(st.Progress.Label) + " · " + fmtBytes(st.Progress.Done) + " / " + fmtBytes(st.Progress.Total)
						}
						return T(a.lang, "live.replay.preparingHint", nil)
					}).Style(styleSmallMuted)
				})
			})
		})
	})
	ui.Show(func() bool {
		st := a.liveStatus.Get()
		return a.replayRunning() && st != nil && st.State == liveRunning && st.ReplayURL != ""
	}, func() {
		st := a.liveStatus.Peek()
		if st == nil {
			return
		}
		a.syncReplayWeb()
		ui.Column().Style(styleCardStyle, s.Padding(18, 20)).Children(func() {
			ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12), s.Wrap(true)).Children(func() {
				ui.Column().Style(s.Gap(2), s.Grow(1)).Children(func() {
					ui.Text(T(a.lang, "live.replay.title", nil)).Style(styleBold)
					ui.Text(st.ReplayURL).Style(styleTiny, s.Ellipsis("…"), s.NoWrap(true)).Tooltip(st.ReplayURL)
				})
				ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
					ui.Button("").Label(T(a.lang, "live.replay.openInBrowser", nil)).Style(styleToolbarButton).OnClick(func() {
						a.runProfileAction(func() error { return a.svc.OpenReplayURL() }, "")
					}).Children(func() {
						ui.Icon(iconExternal).Style(icon15)
						ui.Text(T(a.lang, "live.replay.openInBrowser", nil))
					})
					a.liveStopButton("live.stopReplay")
				})
			})
			ui.Box().Style(
				s.Width(s.Fill), s.Height(420), s.Radius(12), s.Overflow(s.Clip),
				s.Background(s.RGBA(0, 0, 0, 0.9)),
			).Children(func() {
				if a.replayWeb != nil && !a.replayWeb.IsDestroyed() {
					ui.WebView(a.replayWeb).Style(s.Width(s.Fill), s.Height(s.Fill))
				}
			})
		})
	})
	ui.Show(func() bool {
		st := a.liveStatus.Get()
		return !a.liveCaptureRunning() && st != nil && st.SourceKind == "file" &&
			st.State == liveError && (st.Error != "" || st.Message != "")
	}, func() {
		st := a.liveStatus.Peek()
		if st == nil {
			return
		}
		card(func() {
			ui.Row().Style(styleRow).Children(func() {
				ui.Icon(iconAlert).Style(icon18, s.TextColor(s.Palette.Danger))
				ui.Text(T(a.lang, "live.replay.errorTitle", nil)).Style(styleBold)
			})
			ui.Text(TB(a.lang, defaultString(st.Error, st.Message))).Style(styleSmallMuted)
			ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
				appPrimary("").Label(T(a.lang, "live.replay.retry", nil)).OnClick(a.startReplay).Children(func() {
					ui.Icon(iconPlay).Style(icon15)
					ui.Text(T(a.lang, "live.replay.retry", nil))
				})
				ui.Button(T(a.lang, "live.replay.change", nil)).Style(styleToolbarButton).OnClick(a.pickLiveFile)
				ui.Button("").Label(T(a.lang, "support.button", nil)).Style(styleToolbarButton).OnClick(func() {
					a.openSupport("")
				}).Children(func() {
					ui.Icon(iconUpload).Style(icon15)
					ui.Text(T(a.lang, "support.button", nil))
				})
			})
		})
	})
}

// ------------------------------------------------------------------ layout

// lanSelectedIP is the address the scan URL advertises: the saved one while it
// is still active, otherwise the best current private IPv4.
func (a *AppUI) lanSelectedIP() string {
	settings := a.liveSettings.Get()
	if settings == nil {
		return ""
	}
	if info := a.liveInfo.Get(); info != nil {
		if ip := lanIPFor(info.LanIPs, settings.LanIP); ip != "" {
			return ip
		}
	}
	return settings.LanIP
}

func (a *AppUI) lanCompanionURL() string {
	settings := a.liveSettings.Get()
	if settings == nil || !settings.LanCompanion {
		return ""
	}
	port := settings.Port
	if status := a.liveStatus.Get(); status != nil && status.Port > 0 {
		port = status.Port
	}
	return companionURL(a.lanSelectedIP(), port, settings.LanToken)
}

func (a *AppUI) lanCardKey() string {
	settings := a.liveSettings.Get()
	status := a.liveStatus.Get()
	enabled, running, active := false, false, false
	if settings != nil {
		enabled = settings.LanCompanion
	}
	if status != nil {
		running = status.Running && status.SourceKind != "file"
		active = status.CompanionActive
	}
	var ips []string
	if info := a.liveInfo.Get(); info != nil {
		ips = info.LanIPs
	}
	return fmt.Sprintf("%t|%t|%t|%s|%s", enabled, running, active,
		strings.Join(ips, ","), a.lanCompanionURL())
}

// liveLanCard is the LAN companion control ported from the web Live page: an
// opt-in, read-only phone screen, with the QR generated locally so no image
// service sees the tokenized URL.
func (a *AppUI) liveLanCard() {
	ui.DynamicOn(func() string { return a.lanCardKey() }, func(string) {
		settings := a.liveSettings.Peek()
		if settings == nil {
			return
		}
		var ips []string
		if info := a.liveInfo.Peek(); info != nil {
			ips = info.LanIPs
		}
		running, active := false, false
		if status := a.liveStatus.Peek(); status != nil {
			running = status.Running && status.SourceKind != "file"
			active = status.CompanionActive
		}
		enabled := settings.LanCompanion
		needsRestart := running && enabled != active
		selected := settings.LanIP
		if info := a.liveInfo.Peek(); info != nil {
			if ip := lanIPFor(info.LanIPs, settings.LanIP); ip != "" {
				selected = ip
			}
		}
		port := settings.Port
		if status := a.liveStatus.Peek(); status != nil && status.Port > 0 {
			port = status.Port
		}
		url := ""
		if settings.LanCompanion {
			url = companionURL(selected, port, settings.LanToken)
		}
		scannable := url != "" && settings.LanToken != ""
		tone := "idle"
		if enabled {
			tone = "ok"
			if needsRestart {
				tone = "warn"
			}
		}

		cardStyle := s.Of(styleCardStyle)
		if enabled {
			cardStyle = s.Of(cardStyle, s.BorderColor(s.LightDark(s.RGBA(182, 255, 59, 0.35), s.RGBA(182, 255, 59, 0.3))))
		}
		ui.Column().Style(cardStyle).Children(func() {
			ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start), s.Justify(s.SpaceBetween), s.Wrap(true), s.Gap(12)).Children(func() {
				ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
					ui.Row().Style(styleRow).Children(func() {
						ui.Icon(iconWifi).Style(icon18, s.TextColor(s.Palette.Accent))
						ui.Text(T(a.lang, "live.lan.title", nil)).Style(styleH3)
					})
					ui.Text(T(a.lang, "live.lan.hint", nil)).Style(styleSmallMuted)
				})
				ui.Row().Style(styleRow).Children(func() {
					ui.Row().Style(styleBadge, s.Background(toneSoft(tone)), s.TextColor(toneColor(tone))).Children(func() {
						statusDot(tone)
						if enabled {
							ui.Text(T(a.lang, "live.lan.on", nil)).Style(s.FontSize(11), s.FontWeight(s.Semibold))
						} else {
							ui.Text(T(a.lang, "live.lan.off", nil)).Style(s.FontSize(11), s.FontWeight(s.Semibold))
						}
					})
					lan := ui.NewSignal(enabled)
					ui.Switch(lan, "").Label(T(a.lang, "live.lan.toggle", nil)).OnChange(func() {
						on := lan.Peek()
						a.updateLiveSetting(func(next *LiveSettings) {
							next.LanCompanion = on
							if on && selected != "" {
								next.LanIP = selected
							}
						})
						go a.refreshLiveInfo()
					})
				})
			})

			if !enabled {
				ui.Row().Style(
					s.Width(s.Fill), s.MarginTop(14), s.Padding(14, 16), s.Gap(12),
					s.Direction(s.Horizontal), s.Align(s.Center), s.Radius(12),
					s.Background(s.LightDark(s.Hex("#f7f8fb"), s.Hex("#151a23"))),
					s.BorderWidth(1), s.BorderColor(s.Palette.Border), s.BorderStyle(s.Dashed),
				).Children(func() {
					ui.Icon(iconWifi).Style(icon18, s.TextColor(dimText()))
					ui.Text(T(a.lang, "live.lan.offHint", nil)).Style(styleSmallMuted, s.Grow(1))
				})
				if needsRestart {
					ui.Row().Style(s.Width(s.Fill), s.MarginTop(10)).Children(func() {
						lanNote(iconAlert, T(a.lang, "live.lan.restartHint", nil), true)
					})
				}
				return
			}

			ui.Row().Style(s.Width(s.Fill), s.MarginTop(16), s.Gap(20), s.Wrap(true), s.Align(s.Start)).Children(func() {
				ui.Column().Style(s.Gap(8), s.Align(s.Center), s.NoShrink(true)).Children(func() {
					if scannable {
						ui.Box().Style(s.Background(s.RGB(255, 255, 255)), s.Radius(10), s.Padding(0)).Children(func() {
							qrCodeElement(url, 148)
						})
					} else {
						ui.Box().Style(
							s.Width(148), s.Height(148), s.Radius(10),
							s.Background(s.LightDark(s.Hex("#f7f8fb"), s.Hex("#151a23"))),
							s.BorderWidth(1), s.BorderColor(s.Palette.BorderStrong), s.BorderStyle(s.Dashed),
							s.Align(s.Center), s.Justify(s.Center),
						).Children(func() {
							ui.Icon(iconWifi).Style(s.Width(26), s.Height(26), s.TextColor(dimText()))
						})
					}
					ui.Text(func() string {
						if scannable {
							return T(a.lang, "live.lan.scan", nil)
						}
						return T(a.lang, "live.lan.noNetwork", nil)
					}).Style(styleTiny, s.TextAlign(s.Center))
				})

				ui.Column().Style(s.Gap(10), s.Grow(1), s.MinWidth(220)).Children(func() {
					ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
						ui.Text(T(a.lang, "live.lan.ip", nil)).Style(s.FontSize(12), s.FontWeight(s.Semibold), s.TextColor(dimText()))
						if len(ips) > 1 {
							ip := ui.NewSignal(selected)
							ui.Select(ip, ips).OnChange(func() {
								value := ip.Peek()
								a.updateLiveSetting(func(next *LiveSettings) { next.LanIP = value })
							}).Style(s.Width(190))
						} else {
							ui.Text(func() string {
								if selected == "" {
									return T(a.lang, "live.lan.noNetwork", nil)
								}
								return selected
							}).Style(styleMono, s.Padding(5, 9), s.Radius(8), s.Background(s.Palette.SurfacePressed))
						}
					})

					ui.Text(func() string {
						if url == "" {
							return T(a.lang, "live.lan.noNetwork", nil)
						}
						return url
					}).Style(styleMono, s.TextColor(s.Palette.TextMuted), s.Ellipsis("…")).Tooltip(url)

					ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
						ui.Button("").Style(styleToolbarButton).Disabled(url == "").OnClick(func() {
							if url == "" {
								return
							}
							go func() {
								err := a.svc.CopyText(url)
								a.post(func() {
									if err != nil {
										a.report(err)
										return
									}
									a.toast("success", T(a.lang, "live.copied", nil), "")
								})
							}()
						}).Children(func() {
							ui.Icon(iconCopy).Style(icon15)
							ui.Text(T(a.lang, "live.lan.copy", nil))
						})
						ui.Button("").Style(styleToolbarButton).Disabled(url == "" || !running).OnClick(func() {
							if url == "" {
								return
							}
							go func() {
								if err := a.svc.OpenURL(url); err != nil {
									a.post(func() { a.report(err) })
								}
							}()
						}).Children(func() {
							ui.Icon(iconExternal).Style(icon15)
							ui.Text(T(a.lang, "live.lan.open", nil))
						})
					})

					ui.Column().Style(s.Gap(5)).Children(func() {
						lanNote(iconInfo, T(a.lang, "live.lan.wifiHint", nil), false)
						lanNote(iconShield, T(a.lang, "live.lan.firewallHint", nil), false)
						lanNote(iconBroadcast, T(a.lang, "live.lan.tokenHint", nil), false)
						if !running {
							lanNote(iconPlay, T(a.lang, "live.lan.startHint", nil), false)
						}
						if needsRestart {
							lanNote(iconAlert, T(a.lang, "live.lan.restartHint", nil), true)
						}
					})
				})
			})
		})
	})
}

func lanNote(ic *ui.SVG, text string, warn bool) ui.Element {
	color := dimText()
	if warn {
		color = s.Palette.Danger
	}
	return ui.Row().Style(s.Gap(7), s.Align(s.Start)).Children(func() {
		ui.Icon(ic).Style(icon14, s.TextColor(color), s.MarginTop(2))
		ui.Text(text).Style(s.FontSize(11.5), s.TextColor(color), s.Wrap(true), s.Grow(1))
	})
}

func qrCodeElement(text string, size float32) ui.Element {
	matrix, err := qrEncode(text)
	if err != nil {
		return ui.Box().Style(s.Width(size), s.Height(size), s.Align(s.Center), s.Justify(s.Center)).Children(func() {
			ui.Text("QR").Style(styleTiny)
		})
	}
	span := len(matrix) + qrFinderQuietZone*2
	return ui.Box().Style(
		s.Width(size), s.Height(size), s.Radius(10), s.NoShrink(true),
		s.Background(s.RGB(255, 255, 255)),
	).Draw(func(p *ui.Painter, r ui.Rect) {
		cell := r.W / float32(span)
		for row, line := range matrix {
			for col, dark := range line {
				if !dark {
					continue
				}
				p.Fill(ui.Rect{
					X: r.X + float32(col+qrFinderQuietZone)*cell,
					Y: r.Y + float32(row+qrFinderQuietZone)*cell,
					W: cell + 0.35,
					H: cell + 0.35,
				}, s.RGB(11, 15, 23), 0)
			}
		}
	})
}

func (a *AppUI) liveLayoutCard() {
	layoutCard := ui.Column().Style(styleCardStyle, s.Padding(18, 20))
	layoutCard.Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start), s.Justify(s.SpaceBetween), s.Wrap(true)).Children(func() {
			ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
				ui.Text(T(a.lang, "live.layout.title", nil)).Style(styleH3)
				ui.Text(T(a.lang, "live.layout.hint", nil)).Style(styleSmallMuted)
			})
			ui.Row().Style(styleRow).Children(func() {
				ui.Button("").Label(T(a.lang, "live.layout.openWindow", nil)).Style(styleToolbarButton).
					Disabled(func() bool { return !a.liveRunning() }).
					OnClick(func() {
						url := a.liveURL()
						go func() {
							_ = a.svc.OpenURL(url + "?edit=1")
						}()
					}).Children(func() {
					ui.Icon(iconExternal).Style(icon15)
					ui.Text(T(a.lang, "live.layout.openWindow", nil))
				})
				ui.Button(func() string {
					if a.layoutEdit.Get() {
						return T(a.lang, "live.layout.collapse", nil)
					}
					return T(a.lang, "live.layout.edit", nil)
				}).Style(s.Dynamic(func() s.Attr {
					if a.layoutEdit.Get() {
						return styleToolbarButton
					}
					return s.Of(
						s.Background(s.Palette.Accent), s.TextColor(s.Palette.AccentText),
						s.Hover(s.Background(s.Palette.AccentHover), s.TextColor(s.Palette.AccentText)),
						s.Pressed(s.Background(s.Palette.AccentPressed), s.TextColor(s.Palette.AccentText)),
					)
				})).Disabled(func() bool { return a.overlayHTML == "" }).OnClick(func() {
					a.layoutEdit.Set(!a.layoutEdit.Get())
					a.layoutTries = 0
					if a.layoutEdit.Peek() {
						a.after(0, func() {
							a.ensureLayoutWeb()
							// Rebuild the element so it holds the new web
							// view: collapsing the editor destroys the old
							// one, and its page should not linger while the
							// preview is closed.
							a.layoutGen.Set(a.layoutGen.Peek() + 1)
							a.pushLayout()
							layoutCard.Reveal(ui.Rect{H: layoutCard.Bounds().H})
						})
					} else {
						a.destroyLayoutWeb()
					}
				})
			})
		})
		ui.Show(func() bool { return a.layoutEdit.Get() }, func() {
			layout := a.layout.Peek()
			score := ui.NewSignal(layout.Modules.Score.Visible)
			team := ui.NewSignal(layout.Modules.Team.Visible)
			victims := ui.NewSignal(layout.Modules.Victims.Visible)
			chart := ui.NewSignal(layout.Modules.Chart.Visible)
			multi := ui.NewSignal(layout.Modules.Multi.Visible)
			ui.Watch(func() OverlayLayout { return a.layout.Get() }, func(next, _ OverlayLayout) {
				score.Set(next.Modules.Score.Visible)
				team.Set(next.Modules.Team.Visible)
				victims.Set(next.Modules.Victims.Visible)
				chart.Set(next.Modules.Chart.Visible)
				multi.Set(next.Modules.Multi.Visible)
			})
			ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Gap(12), s.Wrap(true), s.Align(s.Center)).Children(func() {
				layoutToggle(score, T(a.lang, "live.layout.module.score", nil), func(v bool) { a.setModuleVisible("score", v) })
				layoutToggle(team, T(a.lang, "live.layout.module.team", nil), func(v bool) { a.setModuleVisible("team", v) })
				layoutToggle(victims, T(a.lang, "live.layout.module.victims", nil), func(v bool) { a.setModuleVisible("victims", v) })
				layoutToggle(chart, T(a.lang, "live.layout.module.chart", nil), func(v bool) { a.setModuleVisible("chart", v) })
				layoutToggle(multi, T(a.lang, "live.layout.module.multi", nil), func(v bool) { a.setModuleVisible("multi", v) })
				ui.Spacer()
				ui.Button(T(a.lang, "live.layout.compact", nil)).Style(styleToolbarButton).OnClick(func() {
					next := a.compactLayout()
					a.layout.Set(next)
					score.Set(next.Modules.Score.Visible)
					team.Set(next.Modules.Team.Visible)
					victims.Set(next.Modules.Victims.Visible)
					chart.Set(next.Modules.Chart.Visible)
					multi.Set(next.Modules.Multi.Visible)
					a.commitLayout(next)
				})
				ui.Button(T(a.lang, "live.layout.reset", nil)).Style(styleToolbarButton).OnClick(func() {
					next := defaultOverlayLayout()
					a.layout.Set(next)
					score.Set(next.Modules.Score.Visible)
					team.Set(next.Modules.Team.Visible)
					victims.Set(next.Modules.Victims.Visible)
					chart.Set(next.Modules.Chart.Visible)
					multi.Set(next.Modules.Multi.Visible)
					a.commitLayout(next)
				})
			})
			linger := ui.NewSignal(float64(layout.PostMatchLingerSec))
			ui.Watch(func() OverlayLayout { return a.layout.Get() }, func(next, _ OverlayLayout) {
				linger.Set(float64(next.PostMatchLingerSec))
			})
			ui.Watch(func() float64 { return linger.Get() }, func(value, _ float64) {
				seconds := int(value + 0.5)
				next := a.layout.Peek()
				if next.PostMatchLingerSec == seconds {
					return
				}
				next.PostMatchLingerSec = seconds
				a.layout.Set(next)
				a.commitLayout(next)
			})
			ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
				ui.Text(T(a.lang, "live.layout.postMatchLinger", nil)).Style(s.FontSize(12), s.FontWeight(s.Semibold))
				ui.NumberInput(linger, overlayMinPostMatchLingerSec, overlayMaxPostMatchLingerSec, 1).Label(T(a.lang, "live.layout.postMatchLinger", nil))
				ui.Text(T(a.lang, "live.layout.postMatchLingerHint", nil)).Style(styleTiny)
			})
			chartLabels := []string{
				T(a.lang, "live.layout.chartAdvantage", nil),
				T(a.lang, "live.layout.chartClassic", nil),
			}
			chartLabel := func(style string) string {
				if normalizeOverlayChartStyle(style) == overlayChartStyleClassic {
					return chartLabels[1]
				}
				return chartLabels[0]
			}
			chartStyle := ui.NewSignal(chartLabel(layout.ChartStyle))
			ui.Watch(func() OverlayLayout { return a.layout.Get() }, func(next, _ OverlayLayout) {
				chartStyle.Set(chartLabel(next.ChartStyle))
			})
			ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
				ui.Text(T(a.lang, "live.layout.chartStyle", nil)).Style(s.FontSize(12), s.FontWeight(s.Semibold))
				ui.Select(chartStyle, chartLabels).OnChange(func() {
					value := overlayChartStyleAdvantage
					if chartStyle.Peek() == chartLabels[1] {
						value = overlayChartStyleClassic
					}
					next := a.layout.Peek()
					next.ChartStyle = value
					a.layout.Set(next)
					a.commitLayout(next)
				}).Style(s.Width(190))
				ui.Text(T(a.lang, "live.layout.chartStyleHint", nil)).Style(styleTiny)
			})
			ui.Box().Style(
				s.Width(s.Fill), s.MaxWidth(580), s.AlignSelf(s.Center), s.AspectRatio(16.0/9.0), s.MarginTop(12), s.Radius(12),
				s.Overflow(s.Clip), s.Background(s.Hex("#0b0d12")),
				s.BorderWidth(1), s.BorderColor(s.Palette.Border),
			).Children(func() {
				ui.DynamicOn(func() int { return a.layoutGen.Get() }, func(int) {
					if web := a.ensureLayoutWeb(); web != nil {
						ui.WebView(web).Style(s.Width(s.Fill), s.Height(s.Fill))
						return
					}
					ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill), s.Align(s.Center), s.Justify(s.Center)).Children(func() {
						spinner(22)
					})
					if a.layoutTries < 10 {
						a.layoutTries++
						a.after(700*time.Millisecond, func() {
							if a.layoutEdit.Peek() {
								a.layoutGen.Set(a.layoutGen.Peek() + 1)
							}
						})
					}
				})
			})
			ui.Text(T(a.lang, "live.layout.tip", nil)).Style(styleTiny, s.MarginTop(10))
		})
		ui.Show(func() bool { return !a.layoutEdit.Get() }, func() {
			ui.Row().Style(styleRow).Children(func() {
				ui.Icon(iconSettings).Style(icon18, s.TextColor(s.Palette.TextMuted))
				ui.Text(T(a.lang, "live.layout.emptyIdle", nil)).Style(styleSmallMuted)
			})
		})
	})
}

func layoutToggle(sig *ui.Signal[bool], label string, fn func(bool)) ui.Element {
	return ui.Checkbox(sig, label).OnChange(func() { fn(sig.Peek()) })
}

func (a *AppUI) compactLayout() OverlayLayout {
	next := defaultOverlayLayout()
	next.PostMatchLingerSec = a.layout.Peek().PostMatchLingerSec
	next.ChartStyle = normalizeOverlayChartStyle(a.layout.Peek().ChartStyle)
	next.Modules.Chart.Visible = false
	next.Modules.Score.Scale = 0.9
	next.Modules.Team.Scale = 0.9
	next.Modules.Victims.Scale = 0.85
	return next
}

func (a *AppUI) setModuleVisible(id string, visible bool) {
	next := a.layout.Peek()
	switch id {
	case "score":
		next.Modules.Score.Visible = visible
	case "team":
		next.Modules.Team.Visible = visible
	case "victims":
		next.Modules.Victims.Visible = visible
	case "chart":
		next.Modules.Chart.Visible = visible
	case "multi":
		next.Modules.Multi.Visible = visible
	}
	a.layout.Set(next)
	a.commitLayout(next)
}

func (a *AppUI) commitLayout(layout OverlayLayout) {
	a.pushLayout()
	go func() {
		_, err := a.svc.SaveLiveLayout(layout)
		if err != nil {
			a.post(func() { a.report(err) })
		}
	}()
}

// ------------------------------------------------------------------ advanced

func (a *AppUI) liveAdvancedDialog() {
	ui.Dialog(a.liveAdvOpen, func(panel ui.Element) {
		panel.Label(T(a.lang, "live.advanced.title", nil))
		panel.Style(s.Width(760), s.MaxWidth(760), s.MaxHeight(720), s.Radius(20))
		ui.ScrollView().Style(s.Width(s.Fill), s.MaxHeight(620)).Children(func() {
			ui.Column().Style(s.Width(s.Fill), s.Gap(14)).Children(func() {
				ui.Row().Style(
					s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start),
					s.Justify(s.SpaceBetween), s.Gap(10),
				).Children(func() {
					ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
						ui.Text(T(a.lang, "live.advanced.title", nil)).Style(styleH2)
						ui.Text(T(a.lang, "live.advanced.hint", nil)).Style(styleSmallMuted)
					})
					iconButton(T(a.lang, "common.close", nil), iconX, func() { a.liveAdvOpen.Set(false) })
				})
				a.liveAdvancedContent()
			})
		})
	})
}

func (a *AppUI) liveAdvancedContent() ui.Element {
	return ui.Column().Style(s.Width(s.Fill), s.Gap(16)).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Gap(10), s.Wrap(true)).Children(func() {
			a.metric(T(a.lang, "live.advanced.metricLag", nil), func() string {
				if h := a.liveHealth(); h != nil {
					return intString(int(h.LagMs)) + " ms"
				}
				return "—"
			})
			a.metric(T(a.lang, "live.advanced.metricProcess", nil), func() string {
				if h := a.liveHealth(); h != nil {
					return intString(int(h.ProcessMs)) + " ms"
				}
				return "—"
			})
			a.metric(T(a.lang, "live.advanced.metricRate", nil), func() string {
				if h := a.liveHealth(); h != nil {
					return fmt.Sprintf("%.1f / %.0f fps", h.FPSActual, h.TargetFPS)
				}
				return "—"
			})
			a.metric(T(a.lang, "live.advanced.queue", nil), func() string {
				if h := a.liveHealth(); h != nil {
					return intString(h.QueueDepth) + " · " + intString(int(h.QueueMs)) + " ms"
				}
				return "—"
			})
			a.metric(T(a.lang, "live.stat.dropped", nil), func() string {
				if h := a.liveHealth(); h != nil {
					return intString(h.DroppedFrames)
				}
				return "—"
			})
			a.metric(T(a.lang, "live.advanced.captureDrops", nil), func() string {
				if h := a.liveHealth(); h != nil {
					return intString(h.CaptureDroppedFrames) + " · " + intString(h.CaptureDropsRecent) + "/5s"
				}
				return "—"
			})
			a.metric(T(a.lang, "live.stat.clients", nil), func() string {
				st := a.liveStatus.Get()
				if st == nil {
					return "0"
				}
				return intString(st.Clients)
			})
			a.metric(T(a.lang, "live.advanced.models", nil), func() string {
				if h := a.liveHealth(); h != nil {
					return defaultString(h.Context, "—") + " · " + defaultString(h.HMM, "—")
				}
				return "—"
			})
		})

		divider()
		sectionHeading(T(a.lang, "live.advanced.preflight", nil), "")
		ui.Row().Style(s.Width(s.Fill), s.Gap(10), s.Wrap(true)).Children(func() {
			a.checkCard(T(a.lang, "live.checks.deno", nil), func() bool {
				info := a.liveInfo.Get()
				return info != nil && info.DenoPath != "" && info.DenoError == ""
			}, func() string {
				info := a.liveInfo.Get()
				if info == nil {
					return "—"
				}
				if info.DenoError != "" {
					return TB(a.lang, info.DenoError)
				}
				return defaultString(info.DenoVersion, "—")
			})
			a.checkCard(T(a.lang, "live.checks.ffmpeg", nil), func() bool {
				info := a.liveInfo.Get()
				return info != nil && info.FFmpegPath != ""
			}, func() string {
				info := a.liveInfo.Get()
				if info == nil {
					return "—"
				}
				if info.FFmpegError != "" {
					return TB(a.lang, info.FFmpegError)
				}
				return defaultString(info.FFmpegVersion, "—")
			})
			a.checkCard(T(a.lang, "live.checks.models", nil), func() bool {
				return a.modelsReady()
			}, func() string {
				if a.modelsReady() {
					return T(a.lang, "live.checks.modelsReady", nil)
				}
				done, total := a.modelsBytes()
				return T(a.lang, "live.checks.modelsValue", map[string]any{"done": fmtBytes(done), "total": fmtBytes(total)})
			})
			a.checkCard(T(a.lang, "live.checks.source", nil), func() bool {
				return strings.TrimSpace(a.liveCaptureSourceValue()) != ""
			}, func() string {
				if value := a.liveCaptureSourceValue(); value != "" {
					return value
				}
				return T(a.lang, "live.checks.missing", nil)
			})
			a.checkCard(T(a.lang, "live.checks.port", nil), func() bool {
				if a.liveRunning() {
					return true
				}
				info := a.liveInfo.Get()
				return info != nil && info.PortAvailable
			}, func() string {
				if a.liveRunning() {
					return T(a.lang, "live.checks.ok", nil)
				}
				info := a.liveInfo.Get()
				if info != nil && info.PortAvailable {
					return T(a.lang, "live.checks.free", nil)
				}
				return T(a.lang, "live.checks.busy", nil)
			})
			a.checkCard(T(a.lang, "live.checks.script", nil), func() bool {
				info := a.liveInfo.Get()
				return info != nil && info.ScriptVersion != "" && info.ScriptError == ""
			}, func() string {
				info := a.liveInfo.Get()
				if info == nil {
					return "—"
				}
				if info.ScriptError != "" {
					return TB(a.lang, info.ScriptError)
				}
				return defaultString(info.ScriptVersion, "—")
			})
		})

		divider()
		sectionHeading(T(a.lang, "live.advanced.settings", nil), "")
		ui.Show(func() bool { return a.liveSettings.Get() != nil }, a.liveAdvancedSettings)
		ui.Column().Style(s.Gap(4)).Children(func() {
			kvRow(T(a.lang, "live.config.runtimeRoot", nil), func() string {
				info := a.liveInfo.Get()
				if info == nil {
					return "—"
				}
				return defaultString(info.RuntimeRoot, "—")
			})
			kvRow(T(a.lang, "live.config.scriptVersion", nil), func() string {
				info := a.liveInfo.Get()
				if info == nil {
					return "—"
				}
				return defaultString(info.ScriptVersion, "—")
			})
			kvRow(T(a.lang, "live.config.logPath", nil), func() string {
				st := a.liveStatus.Get()
				if st != nil && st.LogPath != "" {
					return st.LogPath
				}
				info := a.liveInfo.Get()
				if info != nil {
					return defaultString(info.LogPath, "—")
				}
				return "—"
			})
		})
		ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
			ui.Button(T(a.lang, "live.config.prepare", nil)).Style(styleToolbarButton).
				Disabled(func() bool { return a.liveBusy.Get() != "" || a.liveRunning() }).
				OnClick(func() { a.prepareLive(false) })
			ui.Button(T(a.lang, "live.config.prepareForce", nil)).Style(styleToolbarButton).
				Disabled(func() bool { return a.liveBusy.Get() != "" || a.liveRunning() }).
				OnClick(func() { a.prepareLive(true) })
			ui.Show(func() bool {
				info := a.liveInfo.Get()
				return info != nil && info.FFmpegDownloadable
			}, func() {
				ui.Button(T(a.lang, "live.ffmpeg.redownload", nil)).Style(styleToolbarButton).
					Disabled(func() bool { return a.liveBusy.Get() != "" || a.liveRunning() }).
					OnClick(func() { a.downloadFFmpeg(true) })
			})
		})
	})
}

func (a *AppUI) metric(label string, value func() string) ui.Element {
	return ui.Column().Style(
		s.Gap(2), s.Padding(8, 10), s.Radius(8), s.Basis(120), s.Grow(1),
		s.Background(s.Palette.Background), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
	).Children(func() {
		ui.Text(label).Style(styleTiny)
		ui.Text(value).Style(s.FontSize(13), s.FontWeight(s.Medium), s.NoWrap(true)).
			Tooltip(func() string { return value() })
	})
}

func (a *AppUI) checkCard(label string, ok func() bool, value func() string) ui.Element {
	return ui.Row().Style(
		s.Gap(8), s.Padding(8, 10), s.Radius(8), s.Basis(150), s.Grow(1), s.Align(s.Start),
		s.Background(s.Palette.Background), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
	).Children(func() {
		statusDotFunc(func() string {
			if ok() {
				return "ok"
			}
			return "warn"
		})
		ui.Column().Style(s.Gap(2), s.Grow(1)).Children(func() {
			ui.Text(label).Style(styleTiny)
			ui.Text(value).Style(s.FontSize(12), s.NoWrap(true)).
				Tooltip(func() string { return value() })
		})
	})
}

func (a *AppUI) modelsReady() bool {
	if st := a.liveStatus.Get(); st != nil && st.ModelsReady {
		return true
	}
	info := a.liveInfo.Get()
	return info != nil && info.ModelsReady
}

func (a *AppUI) modelsBytes() (int64, int64) {
	if st := a.liveStatus.Get(); st != nil {
		if st.Progress != nil && st.Progress.Total > 0 && st.State == livePreparing {
			return st.Progress.Done, st.Progress.Total
		}
		if st.ModelsTotal > 0 {
			return st.ModelsBytes, st.ModelsTotal
		}
	}
	info := a.liveInfo.Get()
	if info != nil {
		return info.ModelsBytes, info.ModelsTotal
	}
	return 0, 0
}

func (a *AppUI) liveAdvancedSettings() {
	settings := a.liveSettings.Peek()
	if settings == nil {
		return
	}
	fps := ui.NewSignal(intString(settings.FPS))
	autoLayout := ui.NewSignal(settings.AutoLayout)
	team := ui.NewSignal(settings.Team)
	llm := ui.NewSignal(settings.LLM)
	startOnLaunch := ui.NewSignal(settings.StartOnLaunch)
	autoRestart := ui.NewSignal(settings.AutoRestart)
	modelsBase := ui.NewSignal(settings.ModelsBaseURL)
	ffmpegBase := ui.NewSignal(settings.FFmpegBaseURL)
	ffmpegPath := ui.NewSignal(settings.FFmpegPath)
	llmURL := ui.NewSignal(settings.LLMUrl)
	llmModel := ui.NewSignal(settings.LLMModel)
	ui.Column().Style(s.Gap(10)).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Gap(12), s.Wrap(true)).Children(func() {
			formField(T(a.lang, "live.config.port", nil), 160, func() {
				ui.TextInput(a.portDraft).Placeholder("8765").
					OnChange(func() {
						value := strings.TrimSpace(a.portDraft.Peek())
						if port, err := parsePort(value); err == nil {
							a.updateLiveSetting(func(s *LiveSettings) { s.Port = port })
						}
					}).
					OnSubmit(a.commitPort).
					OnFocus(func(focused bool) {
						if !focused {
							a.commitPort()
						}
					})
			})
			formField(T(a.lang, "live.config.fps", nil), 140, func() {
				ui.Select(fps, []string{"5", "10", "15", "20"}).OnChange(func() {
					a.updateLiveSetting(func(s *LiveSettings) { s.FPS = atoiDefault(fps.Peek(), 10) })
				})
			})
		})
		ui.Row().Style(s.Width(s.Fill), s.Gap(16), s.Wrap(true)).Children(func() {
			ui.Switch(autoLayout, T(a.lang, "live.config.autoLayout", nil)).OnChange(func() {
				a.updateLiveSetting(func(s *LiveSettings) { s.AutoLayout = autoLayout.Peek() })
			})
			ui.Switch(team, T(a.lang, "live.config.team", nil)).OnChange(func() {
				a.updateLiveSetting(func(s *LiveSettings) { s.Team = team.Peek() })
			})
			ui.Switch(llm, T(a.lang, "live.config.llm", nil)).OnChange(func() {
				a.updateLiveSetting(func(s *LiveSettings) { s.LLM = llm.Peek() })
			})
		})
		ui.Show(func() bool { return !autoLayout.Get() }, func() {
			ui.Row().Style(s.Width(s.Fill), s.Gap(12), s.Wrap(true)).Children(func() {
				formField(T(a.lang, "live.config.offset", nil)+" dx", 150, func() {
					ui.TextInput(a.offsetXDraft).Placeholder("0").
						OnChange(func() { a.offsetChanged("x") }).
						OnSubmit(func() { a.commitOffset("x") }).
						OnFocus(func(focused bool) {
							if !focused {
								a.commitOffset("x")
							}
						})
				})
				formField(T(a.lang, "live.config.offset", nil)+" dy", 150, func() {
					ui.TextInput(a.offsetYDraft).Placeholder("0").
						OnChange(func() { a.offsetChanged("y") }).
						OnSubmit(func() { a.commitOffset("y") }).
						OnFocus(func(focused bool) {
							if !focused {
								a.commitOffset("y")
							}
						})
				})
			})
		})
		ui.Show(func() bool { return llm.Get() }, func() {
			ui.Row().Style(s.Width(s.Fill), s.Gap(12), s.Wrap(true)).Children(func() {
				formField(T(a.lang, "live.config.llmUrl", nil), 300, func() {
					ui.TextInput(llmURL).OnChange(func() {
						value := llmURL.Peek()
						a.updateLiveSetting(func(s *LiveSettings) { s.LLMUrl = value })
					})
				})
				formField(T(a.lang, "live.config.llmModel", nil), 240, func() {
					ui.TextInput(llmModel).OnChange(func() {
						value := llmModel.Peek()
						a.updateLiveSetting(func(s *LiveSettings) { s.LLMModel = value })
					})
				})
			})
		})
		ui.Row().Style(s.Width(s.Fill), s.Gap(12), s.Wrap(true)).Children(func() {
			formField(T(a.lang, "live.config.modelsBaseUrl", nil), 260, func() {
				ui.TextInput(modelsBase).OnChange(func() {
					value := modelsBase.Peek()
					a.updateLiveSetting(func(s *LiveSettings) { s.ModelsBaseURL = value })
				})
			})
			formField(T(a.lang, "live.config.ffmpegBaseUrl", nil), 260, func() {
				ui.TextInput(ffmpegBase).OnChange(func() {
					value := ffmpegBase.Peek()
					a.updateLiveSetting(func(s *LiveSettings) { s.FFmpegBaseURL = value })
				})
			})
			formField(T(a.lang, "live.config.ffmpegPath", nil), 220, func() {
				ui.TextInput(ffmpegPath).OnChange(func() {
					value := ffmpegPath.Peek()
					a.updateLiveSetting(func(s *LiveSettings) { s.FFmpegPath = value })
				})
			})
		})
		ui.Row().Style(s.Width(s.Fill), s.Gap(16), s.Wrap(true)).Children(func() {
			ui.Switch(startOnLaunch, T(a.lang, "live.config.startOnLaunch", nil)).OnChange(func() {
				a.updateLiveSetting(func(s *LiveSettings) { s.StartOnLaunch = startOnLaunch.Peek() })
			})
			ui.Switch(autoRestart, T(a.lang, "live.config.autoRestart", nil)).OnChange(func() {
				a.updateLiveSetting(func(s *LiveSettings) { s.AutoRestart = autoRestart.Peek() })
			})
		})
	})
}

func parsePort(text string) (int, error) {
	value := 0
	if text == "" {
		return 0, errBadNumber
	}
	for _, r := range text {
		if r < '0' || r > '9' {
			return 0, errBadNumber
		}
		value = value*10 + int(r-'0')
	}
	if value < 1024 || value > 65535 {
		return 0, errBadNumber
	}
	return value, nil
}

func atoiDefault(text string, fallback int) int {
	value := 0
	if text == "" {
		return fallback
	}
	for _, r := range text {
		if r < '0' || r > '9' {
			return fallback
		}
		value = value*10 + int(r-'0')
	}
	return value
}

var errBadNumber = &numberError{}

type numberError struct{}

func (*numberError) Error() string { return "not a number" }

// ------------------------------------------------------------------ card actions

func (a *AppUI) commitPort() {
	value := strings.TrimSpace(a.portDraft.Peek())
	port, err := parsePort(value)
	if err != nil {
		if s := a.liveSettings.Peek(); s != nil {
			a.portDraft.Set(intString(s.Port))
		}
		return
	}
	a.portDraft.Set(intString(port))
	a.updateLiveSetting(func(s *LiveSettings) { s.Port = port })
}

func (a *AppUI) offsetChanged(axis string) {
	value := strings.TrimSpace(a.offsetXDraft.Peek())
	if axis == "y" {
		value = strings.TrimSpace(a.offsetYDraft.Peek())
	}
	if value == "" || value == "-" {
		return
	}
	n := 0
	neg := false
	for i, r := range value {
		if i == 0 && r == '-' {
			neg = true
			continue
		}
		if r < '0' || r > '9' {
			return
		}
		n = n*10 + int(r-'0')
	}
	if neg {
		n = -n
	}
	a.updateLiveSetting(func(s *LiveSettings) {
		if axis == "y" {
			s.OffsetY = clampInt(n, -400, 400)
		} else {
			s.OffsetX = clampInt(n, -400, 400)
		}
	})
}

func (a *AppUI) commitOffset(axis string) {
	value := strings.TrimSpace(a.offsetXDraft.Peek())
	if axis == "y" {
		value = strings.TrimSpace(a.offsetYDraft.Peek())
	}
	n := 0
	if value != "" && value != "-" {
		neg := false
		for i, r := range value {
			if i == 0 && r == '-' {
				neg = true
				continue
			}
			if r < '0' || r > '9' {
				n = 0
				break
			}
			n = n*10 + int(r-'0')
		}
		if neg {
			n = -n
		}
	}
	n = clampInt(n, -400, 400)
	if axis == "y" {
		a.offsetYDraft.Set(intString(n))
		a.updateLiveSetting(func(s *LiveSettings) { s.OffsetY = n })
	} else {
		a.offsetXDraft.Set(intString(n))
		a.updateLiveSetting(func(s *LiveSettings) { s.OffsetX = n })
	}
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func (a *AppUI) switchLiveKind(kind string) {
	settings := a.liveSettings.Peek()
	if settings == nil || settings.SourceKind == kind {
		return
	}
	a.updateLiveSetting(func(s *LiveSettings) { s.SourceKind = kind })
	if a.liveRunning() {
		a.toast("info", T(a.lang, "live.mode.switchStops", nil), "")
		a.stopLive()
	}
}

// startLiveCapture starts live capture (camera / capture card / virtual
// camera) explicitly, regardless of which tab is visible.
func (a *AppUI) startLiveCapture() {
	a.startLiveKind("live")
}

// startReplay starts file replay explicitly, regardless of which tab is
// visible.
func (a *AppUI) startReplay() {
	a.startLiveKind("file")
}

func (a *AppUI) startLiveKind(kind string) {
	if a.liveBusy.Peek() != "" {
		return
	}
	if kind == "live" && a.replayRunning() {
		return
	}
	if kind == "file" && a.liveCaptureRunning() {
		return
	}
	settings := a.liveSettings.Peek()
	if settings == nil {
		return
	}
	next := *settings
	if kind == "live" && strings.TrimSpace(next.Source) == "" {
		a.toast("error", T(a.lang, "live.config.sourceRequired", nil), "")
		return
	}
	if kind == "file" && strings.TrimSpace(next.File) == "" {
		a.toast("error", T(a.lang, "live.config.fileRequired", nil), "")
		return
	}
	busyTag := "start-live"
	if kind == "file" {
		busyTag = "start-replay"
	}
	// Flush any pending live settings edits before starting, but keep the
	// persisted SourceKind untouched: StartLiveKind carries the run kind in
	// memory so watching a replay cannot hijack StartOnLaunch or live.json.
	a.saveGen++
	a.liveBusy.Set(busyTag)
	go func() {
		saved, err := a.svc.SaveLiveSettings(next)
		if err == nil {
			err = a.svc.StartLiveKind(kind)
		}
		a.post(func() {
			a.liveBusy.Set("")
			if saved.SourceKind != "" {
				a.liveSettings.Set(&saved)
			}
			if err != nil {
				a.report(err)
				return
			}
			a.refreshLiveInfo()
		})
	}()
}

func (a *AppUI) stopLive() {
	if a.liveBusy.Peek() != "" {
		return
	}
	a.liveBusy.Set("stop")
	go func() {
		err := a.svc.StopLive()
		a.post(func() {
			a.liveBusy.Set("")
			if err != nil {
				a.report(err)
			}
			a.refreshLiveInfo()
		})
	}()
}

func (a *AppUI) prepareLive(force bool) {
	if a.liveBusy.Peek() != "" || a.liveRunning() {
		return
	}
	settings := a.liveSettings.Peek()
	if settings == nil {
		return
	}
	a.saveGen++
	a.liveBusy.Set("prepare")
	go func() {
		_, err := a.svc.SaveLiveSettings(*settings)
		if err == nil {
			err = a.svc.PrepareLive(force)
		}
		a.post(func() {
			a.liveBusy.Set("")
			if err != nil {
				a.report(err)
			}
			a.refreshLiveInfo()
		})
	}()
}

func (a *AppUI) downloadFFmpeg(force bool) {
	if a.liveBusy.Peek() != "" || a.liveRunning() {
		return
	}
	settings := a.liveSettings.Peek()
	if settings == nil {
		return
	}
	a.saveGen++
	a.liveBusy.Set("ffmpeg")
	go func() {
		_, err := a.svc.SaveLiveSettings(*settings)
		if err == nil {
			err = a.svc.PrepareFFmpeg(force)
		}
		a.post(func() {
			a.liveBusy.Set("")
			if err != nil {
				a.report(err)
			}
			a.refreshLiveSettings()
			a.refreshLiveInfo()
			a.loadLiveSources(false)
		})
	}()
}

func (a *AppUI) pickFFmpeg() {
	go func() {
		path, err := a.svc.PickFFmpegFile()
		a.post(func() {
			if err != nil {
				if !isCancelError(err) {
					a.report(err)
				}
				return
			}
			if path == "" {
				return
			}
			a.updateLiveSetting(func(s *LiveSettings) { s.FFmpegPath = path })
			a.refreshLiveInfo()
		})
	}()
}

func (a *AppUI) pickLiveFile() {
	go func() {
		path, err := a.svc.PickLiveFile()
		a.post(func() {
			if err != nil {
				if !isCancelError(err) {
					a.report(err)
				}
				return
			}
			if path == "" {
				return
			}
			a.updateLiveSetting(func(s *LiveSettings) { s.File = path })
			a.toast("success", T(a.lang, "live.file.picked", map[string]any{"name": baseName(path)}), "")
		})
	}()
}

func (a *AppUI) copyLiveURL() {
	url := a.liveURL()
	go func() {
		err := a.svc.CopyText(url)
		a.post(func() {
			if err != nil {
				a.report(err)
				return
			}
			a.toast("success", T(a.lang, "live.copied", nil), "")
		})
	}()
}

// ------------------------------------------------------------------ logs

func (a *AppUI) liveLogsDialog() {
	stick := ui.NewSignal(true)
	ui.Dialog(a.liveLogsOpen, func(panel ui.Element) {
		panel.Label(T(a.lang, "live.logs.title", nil))
		panel.Style(s.Width(760), s.MaxWidth(760), s.MaxHeight(700), s.Radius(20))
		ui.Column().Style(s.Width(s.Fill), s.Gap(12)).Children(func() {
			ui.Row().Style(
				s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start),
				s.Justify(s.SpaceBetween), s.Gap(10),
			).Children(func() {
				ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
					ui.Text(T(a.lang, "live.logs.title", nil)).Style(styleH2)
					ui.Text(T(a.lang, "live.logs.hint", nil)).Style(styleSmallMuted)
				})
				iconButton(T(a.lang, "common.close", nil), iconX, func() { a.liveLogsOpen.Set(false) })
			})
			ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
				ui.Button(func() string {
					if stick.Get() {
						return T(a.lang, "live.logs.pause", nil)
					}
					return T(a.lang, "live.logs.resume", nil)
				}).Style(styleToolbarButton).OnClick(func() { stick.Set(!stick.Peek()) })
				ui.Button(T(a.lang, "live.logs.open", nil)).Style(styleToolbarButton).OnClick(func() {
					a.runProfileAction(func() error { return a.svc.OpenLiveLog() }, "")
				})
				ui.Button("").Label(T(a.lang, "support.button", nil)).Style(styleToolbarButton).OnClick(func() {
					a.openSupport("")
				}).Children(func() {
					ui.Icon(iconUpload).Style(icon15)
					ui.Text(T(a.lang, "support.button", nil))
				})
				ui.Button(T(a.lang, "live.logs.clear", nil)).Style(styleSmallGhost).OnClick(func() {
					snapshot := a.liveLogs.Peek()
					a.liveLogs.Set(nil)
					cancelled := false
					a.after(6*time.Second, func() {
						if cancelled {
							return
						}
						go func() {
							err := a.svc.ClearLiveLogs()
							a.post(func() {
								if err != nil {
									a.liveLogs.Set(snapshot)
									a.report(err)
								}
							})
						}()
					})
					a.toastAction("info", T(a.lang, "live.logs.cleared", nil), T(a.lang, "common.undo", nil), func() {
						cancelled = true
						a.liveLogs.Set(snapshot)
					})
				})
			})
			var body ui.Element
			ui.ScrollView().Style(styleLogBox, s.Height(360)).Children(func() {
				body = ui.Column().Style(s.Width(s.Fill), s.Gap(3)).Children(func() {
					ui.Show(func() bool { return len(a.liveLogs.Get()) == 0 }, func() {
						ui.Text(T(a.lang, "live.logs.empty", nil)).Style(styleSmallMuted)
					})
					ui.For(func() []LogEntry {
						out := make([]LogEntry, 0, len(a.liveLogs.Get()))
						for _, entry := range a.liveLogs.Get() {
							if strings.HasPrefix(entry.Text, "[models] progress ") {
								continue
							}
							out = append(out, entry)
						}
						return out
					}, logKey, func(entry LogEntry) {
						ui.Row().Style(s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Start)).Children(func() {
							ui.Text(fmtClock(a.lang, entry.At)).Style(styleTiny, s.NoShrink(true))
							ui.Text(TB(a.lang, entry.Text)).Style(logTextStyle(entry))
						})
					})
				})
			})
			ui.Watch(func() int { return len(a.liveLogs.Get()) }, func(int, int) {
				if !stick.Peek() || body.ID() == 0 {
					return
				}
				a.after(0, func() { body.Reveal(ui.Rect{Y: body.Bounds().H - 1, H: 1}) })
			})
		})
	})
}
