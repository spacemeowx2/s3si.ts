package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

func TestNativeReplayTimelineControls(t *testing.T) {
	for _, lang := range []string{LanguageZhCN, LanguageJa, LanguageEn} {
		for _, size := range []ui.Size{
			{Width: 880, Height: 600},
			{Width: 959, Height: 600}, {Width: 960, Height: 600},
			{Width: 1049, Height: 600}, {Width: 1050, Height: 600},
			{Width: 1119, Height: 600}, {Width: 1120, Height: 600},
			{Width: 1120, Height: 760}, {Width: 1440, Height: 900},
		} {
			t.Run(fmt.Sprintf("%s-%.0fx%.0f", lang, size.Width, size.Height), func(t *testing.T) {
				c := testCore(t)
				c.settings.Language = lang
				a := c.ui
				info := readyLiveInfo()
				a.liveInfo.Set(&info)
				a.liveTab.Set(liveTabReplay)
				a.view.Set(viewLive)
				live := &LiveStatus{State: liveRunning, Running: true, SourceKind: "live", Source: "OBS Virtual Camera", Health: &LiveHealth{Kills: 3}}
				a.liveStatus.Set(live)
				st := LiveStatus{State: liveRunning, Running: true, SourceKind: "file", Source: strings.Repeat("final-", 18) + "recording.mkv", ReplayURL: "http://127.0.0.1:18766/player", Health: &LiveHealth{ReplayAnalysis: "analyzing", ReplayPercent: 45}}
				a.applyEvent("replay", st)
				tt := ui.NewTester(a.viewRoot, size.Width, size.Height)
				label := func(k string) string { return T(lang, k, nil) }
				assertPlayer := func() {
					t.Helper()
					box, ok := tt.Find(label("live.replay.frameTitle"))
					if !ok || box.X < sidebarWidth || box.W < 519 || box.H < box.W*9/16+146 || box.X+box.W > size.Width || box.Y+box.H > size.Height {
						t.Fatalf("video or event strip out of view: %+v in %+v", box, size)
					}
					for _, key := range []string{"live.replay.change", "live.replay.openInBrowser", "live.stopReplay"} {
						btn, ok := tt.AccessByRole(ui.RoleButton, label(key))
						if !ok || btn.Disabled || btn.Offscreen || btn.Bounds.X+btn.Bounds.W > size.Width || btn.Bounds.Y+btn.Bounds.H > box.Y {
							t.Fatalf("%s unavailable: %+v", key, btn.Bounds)
						}
					}
					for _, key := range []string{"live.config.loop", "live.replay.start", "live.tabs.layout", "live.stopLive"} {
						if tt.HasText(label(key)) {
							t.Fatalf("unexpected %s while playing", key)
						}
					}
					if a.liveStatus.Peek() != live || live.Health.Kills != 3 {
						t.Fatal("live capture was modified")
					}
					assertNoSignalWarnings(t, tt)
				}
				assertPlayer()
				if !tt.HasText(label("live.console.replay") + " 45%") {
					t.Fatalf("progress missing: %q", tt.Texts())
				}
				st.State, st.Health = liveReconnecting, nil
				a.applyEvent("replay", st)
				tt.Frame()
				assertPlayer()
				for _, status := range []struct{ pass, key string }{{"complete", "live.replay.complete"}, {"error", "live.replay.failed"}} {
					st.State, st.Health = liveRunning, &LiveHealth{ReplayAnalysis: status.pass}
					a.applyEvent("replay", st)
					tt.Frame()
					assertPlayer()
					if !tt.HasText(label(status.key)) {
						t.Fatalf("missing %s", status.key)
					}
				}
				a.applyEvent("replay", LiveStatus{State: liveStopped, SourceKind: "file"})
				tt.Frame()
				if _, ok := tt.Find(label("live.replay.frameTitle")); ok || !tt.HasText(label("live.replay.start")) || !tt.HasText(label("live.config.loop")) {
					t.Fatal("stopping did not restore file controls")
				}
			})
		}
	}
}

func TestReplayTimelineHealth(t *testing.T) {
	m := NewLiveManager(&Core{dataDir: t.TempDir()})
	sess := &liveSession{sourceKind: "file"}
	m.session, m.state = sess, liveStarting
	for _, tc := range []struct {
		pass             string
		through, percent int
	}{{"analyzing", 0, 0}, {"analyzing", 60, 50}, {"analyzing", 120, 99}, {"error", 75, 65}, {"complete", 109, 100}} {
		var wire liveHealthzWire
		if err := json.Unmarshal([]byte(fmt.Sprintf(`{"mode":"file","obs_clients":1,"media":{"duration":110},"replay_analysis":{"status":%q,"start":10,"through":%d}}`, tc.pass, tc.through)), &wire); err != nil {
			t.Fatal(err)
		}
		m.healthOK(sess, wire)
		st := m.Status()
		if m.session != sess || st.State != liveRunning || st.OBSClients != 0 || st.Health == nil || st.Health.ReplayAnalysis != tc.pass || st.Health.ReplayPercent != tc.percent {
			t.Fatalf("wrong player status for %+v: %+v", tc, st)
		}
	}
	for _, tc := range []struct{ duration, limit, percent int }{
		{120, 75, 53}, {0, 75, 53}, {80, 360, 40},
	} {
		var wire liveHealthzWire
		if err := json.Unmarshal([]byte(fmt.Sprintf(`{"mode":"file","media":{"duration":%d},"replay_analysis":{"status":"analyzing","start":60,"through":68,"limit":%d}}`, tc.duration, tc.limit)), &wire); err != nil {
			t.Fatal(err)
		}
		m.healthOK(sess, wire)
		if got := m.Status().Health.ReplayPercent; got != tc.percent {
			t.Fatalf("bounded scan %+v: got %d%%", tc, got)
		}
	}
	var wire liveHealthzWire
	if err := json.Unmarshal([]byte(`{"mode":"live","obs_clients":1,"replay_analysis":{"status":"complete"}}`), &wire); err != nil {
		t.Fatal(err)
	}
	sess.sourceKind = "live"
	m.healthOK(sess, wire)
	if st := m.Status(); st.OBSClients != 1 || st.Health.ReplayAnalysis != "" || st.Health.ReplayPercent != 0 {
		t.Fatal("live capture inherited player state")
	}
}

func TestNativeLayoutBridgeAcceptsOnlyLiveEditor(t *testing.T) {
	c := testCore(t)
	b := LiveLayoutBridge{core: c}
	live, player := new(mygo.Page), new(mygo.Page)
	c.ui.layoutPage.Store(live)
	initial := c.live.Layout()
	change := initial
	change.Modules.Score.X = 120
	if b.saveFrom(player, change) == nil || b.saveFrom(nil, change) == nil || c.live.Layout() != initial {
		t.Fatal("player or unknown page modified the OBS layout")
	}
	if err := b.saveFrom(live, change); err != nil || c.live.Layout() != change {
		t.Fatalf("editor could not save: %v", err)
	}
	c.ui.layoutPage.Store(nil)
	if b.saveFrom(live, initial) == nil || c.live.Layout() != change {
		t.Fatal("stale editor modified the OBS layout")
	}
}

func TestNativeLayoutSaveFailureRestoresControls(t *testing.T) {
	c := testCore(t)
	a := c.ui
	info := readyLiveInfo()
	a.liveInfo.Set(&info)
	a.overlayHTML = "<html></html>"
	a.liveTab.Set(liveTabLayout)
	a.layout.Set(c.live.Layout())
	a.layoutEdit.Set(true)
	a.view.Set(viewLive)
	// A directory at the file path rejects writes even under privileged CI.
	if err := os.Mkdir(c.live.layoutPath(), 0o700); err != nil {
		t.Fatal(err)
	}
	tt := ui.NewTester(a.viewRoot, 1120, 1500)
	for _, label := range []string{"队伍状态", "紧凑模式"} {
		if err := tt.Click(label); err != nil {
			t.Fatal(err)
		}
		tt.Frame()
		if !tt.Checked("队伍状态") || !tt.Checked("K/D 曲线") || a.layout.Peek() != c.live.Layout() {
			t.Fatalf("%q still displayed after failed write", label)
		}
	}
	assertNoSignalWarnings(t, tt)
}
