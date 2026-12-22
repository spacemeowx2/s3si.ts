package main

import (
	"context"
	"errors"
	"fmt"
	"image"
	"io"
	"net/http"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// Keep the per-process key local to the desktop. Never put it in a WebView,
// a status broadcast, a diagnostic log or a redirected request.
func (m *LiveManager) desktopRequest(ctx context.Context, method, path string) (*http.Response, *liveSession, error) {
	m.mu.Lock()
	session := m.session
	m.mu.Unlock()
	unavailable := errors.New("live diagnostics unavailable")
	if session == nil || session.sourceKind != "live" || session.inputKey == "" || session.stopping.Load() {
		return nil, nil, unavailable
	}
	req, err := http.NewRequestWithContext(ctx, method, fmt.Sprintf("http://127.0.0.1:%d%s", session.port, path), nil)
	if err != nil {
		return nil, nil, unavailable
	}
	req.Header.Set("x-s3si-input", session.inputKey)
	client := http.Client{
		Timeout:       2500 * time.Millisecond,
		Transport:     &http.Transport{DisableKeepAlives: true, DisableCompression: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, nil, unavailable
	}
	return resp, session, nil
}

func (m *LiveManager) showOBSTest(ctx context.Context) bool {
	resp, session, err := m.desktopRequest(ctx, http.MethodPost, "/obs-test")
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.session == session && !session.stopping.Load() && resp.StatusCode == http.StatusNoContent
}

func (m *LiveManager) inputSnapshot(ctx context.Context) (*image.RGBA, error) {
	resp, session, err := m.desktopRequest(ctx, http.MethodGet, "/input-frame")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	unavailable := errors.New("input preview unavailable")
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "application/octet-stream" {
		return nil, unavailable
	}
	const width, height = 512, 288
	const size = width * height * 3
	buf, err := io.ReadAll(io.LimitReader(resp.Body, size+1))
	if err != nil || len(buf) != size {
		return nil, unavailable
	}
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	for i, j := 0, 0; i < size; i, j = i+3, j+4 {
		img.Pix[j], img.Pix[j+1], img.Pix[j+2], img.Pix[j+3] = buf[i+2], buf[i+1], buf[i], 255
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.session != session || session.stopping.Load() {
		return nil, unavailable
	}
	return img, nil
}

func (a *AppUI) inputDiagnostics() {
	ui.DynamicOn(func() string {
		st := a.liveStatus.Get()
		if st == nil || st.State != liveRunning || st.SourceKind == "file" {
			return ""
		}
		return st.StartedAt + "|" + st.Source
	}, func(id string) {
		if id == "" {
			return
		}
		picture := ui.NewSignal[*ui.Bitmap](nil)
		busy, failed := ui.NewSignal(false), ui.NewSignal(false)
		ctx, cancel := context.WithCancel(context.Background())
		ui.OnCleanup(cancel)
		var generation int
		ui.Column().Style(s.Width(s.Fill), s.Padding(0, 22, 16, 22), s.Gap(8)).Children(func() {
			ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
				ui.Button(T(a.lang, "live.input.view", nil)).Style(styleToolbarButton).Disabled(busy).OnClick(func() {
					if busy.Peek() {
						return
					}
					generation++
					gen := generation
					busy.Set(true)
					failed.Set(false)
					picture.Set(nil)
					go func() {
						frame, err := a.svc.core.live.inputSnapshot(ctx)
						a.post(func() {
							if ctx.Err() != nil || gen != generation {
								return
							}
							busy.Set(false)
							if err != nil {
								failed.Set(true)
								return
							}
							picture.Set(ui.NewBitmap(frame))
							a.after(30*time.Second, func() {
								if ctx.Err() == nil && gen == generation {
									picture.Set(nil)
								}
							})
						})
					}()
				})
				ui.Show(func() bool { return busy.Get() }, func() { spinner(14) })
				ui.Show(func() bool { return picture.Get() != nil }, func() {
					ui.Button(T(a.lang, "live.input.hide", nil)).Style(styleToolbarButton).OnClick(func() { generation++; picture.Set(nil) })
				})
				ui.Text(T(a.lang, "live.input.private", nil)).Style(styleTiny, s.Wrap(true))
			})
			a.obsTestControls(ctx)
			ui.Show(func() bool { return failed.Get() }, func() {
				ui.Text(T(a.lang, "live.input.noFrame", nil)).Style(styleSmallMuted, s.Wrap(true), s.TextColor(s.Palette.Warning))
			})
			ui.Dynamic(func() {
				if img := picture.Get(); img != nil {
					ui.Image(img).Style(s.Width(s.Fill), s.MaxWidth(512), s.Height(288))
					ui.Text(T(a.lang, "live.input.timer", nil)).Style(styleSmallMuted, s.Wrap(true))
				}
			})
		})
	})
}

func hasVisibleOverlay(layout OverlayLayout) bool {
	for _, m := range overlayModuleRefs(&layout) {
		if m.Visible {
			return true
		}
	}
	return false
}

func (e *layoutEditor) hiddenOverlayNotice() {
	a := e.app
	warning := "live.layout.hidden"
	if e == a.replayEditor {
		warning = "replay.layout.hidden"
	}
	ui.Show(func() bool { return !hasVisibleOverlay(e.layout.Get()) }, func() {
		ui.Row().Style(styleCardStyle, s.Direction(s.Horizontal), s.Align(s.Center), s.Wrap(true), s.Gap(10)).Children(func() {
			ui.Text(T(a.lang, warning, nil)).Style(styleSmallMuted, s.Grow(1), s.Wrap(true), s.TextColor(s.Palette.Warning))
			ui.Button(T(a.lang, "live.layout.showAll", nil)).Style(styleToolbarButton).OnClick(func() {
				next := e.layout.Peek()
				for _, m := range overlayModuleRefs(&next) {
					m.Visible = true
				}
				if !e.commitLayout(next) {
					return
				}
				a.toastAction("success", T(a.lang, "live.layout.restored", nil), T(a.lang, "common.undo", nil), func() {
					cur := e.layout.Peek()
					for _, m := range overlayModuleRefs(&cur) {
						m.Visible = false
					}
					e.commitLayout(cur)
				})
			})
		})
	})
}

// A test might be seen by viewers. Keep it off by default, require a second
// click and discard pending confirmation if OBS disconnects or play begins.
func (a *AppUI) obsTestControls(ctx context.Context) {
	ui.Show(func() bool {
		st := a.liveStatus.Get()
		return st != nil && st.SourceKind == "live" && st.State == liveRunning && st.OBSClients > 0 &&
			(st.Health == nil || !st.Health.Active)
	}, func() {
		confirm := ui.NewSignal(false)
		ui.Row().Style(styleRow, s.Wrap(true)).Children(func() {
			ui.Show(func() bool { return !confirm.Get() }, func() {
				ui.Button(T(a.lang, "live.obs.test", nil)).Style(styleToolbarButton).OnClick(func() { confirm.Set(true) })
				ui.Text(T(a.lang, "live.obs.testHint", nil)).Style(styleTiny, s.Wrap(true))
			})
			ui.Show(func() bool { return confirm.Get() }, func() {
				ui.Text(T(a.lang, "live.obs.testWarning", nil)).Style(styleSmallMuted, s.TextColor(s.Palette.Warning), s.Wrap(true))
				ui.Button(T(a.lang, "common.cancel", nil)).Style(styleToolbarButton).OnClick(func() { confirm.Set(false) })
				ui.Button(T(a.lang, "live.obs.testShow", nil)).Style(styleToolbarButton).OnClick(func() {
					confirm.Set(false)
					go func() {
						if !a.core.live.showOBSTest(ctx) {
							a.post(func() {
								if ctx.Err() == nil {
									a.toast("error", T(a.lang, "live.obs.testUnavailable", nil), "")
								}
							})
						}
					}()
				})
			})
		})
	})
}
