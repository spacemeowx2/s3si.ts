package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

func replayLayoutTester(t *testing.T, c *Core, running bool) *ui.Tester {
	t.Helper()
	info := readyLiveInfo()
	a := c.ui
	a.liveInfo.Set(&info)
	a.overlayHTML = "<html></html>"
	a.liveTab.Set(liveTabReplay)
	a.view.Set(viewLive)
	if running {
		a.replayStatus.Set(&LiveStatus{
			State: liveRunning, SourceKind: "file", Running: true,
			Source: "clip.mkv", ReplayURL: "http://127.0.0.1:18766/player",
		})
		a.liveStatus.Set(&LiveStatus{State: liveRunning, SourceKind: "live", Running: true})
	}
	tt := ui.NewTester(a.viewRoot, 1120, 1050)
	if button, ok := tt.AccessByRole(ui.RoleButton, "录像布局"); !ok || button.Disabled {
		t.Fatalf("replay layout entry unavailable: %q", tt.Texts())
	}
	if err := tt.Click("录像布局"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if !tt.HasText("只对录像回放生效") || !tt.HasText("全部重置") || tt.HasText("在浏览器中编辑") {
		t.Fatalf("wrong editor: %q", tt.Texts())
	}
	return tt
}

func TestNativeReplayLayoutEditingAndPersistence(t *testing.T) {
	c := testCore(t)
	a := c.ui
	live := defaultOverlayLayout()
	live.Modules.Score.X = 221
	live.Modules.Chart.Visible = false
	if !a.liveEditor.commitLayout(live) {
		t.Fatal("seed live layout")
	}
	if c.replay.layoutPath() != filepath.Join(c.DataDir(), "replay-layout.json") ||
		c.live.layoutPath() != filepath.Join(c.DataDir(), "overlay-layout.json") {
		t.Fatal("live and replay layout paths must remain separate")
	}

	// A new replay starts with its own defaults, even without live capture.
	tt := replayLayoutTester(t, c, false)
	if !tt.Checked("K/D 曲线") || a.replayEditor.layout.Peek() != defaultOverlayLayout() {
		t.Fatal("replay inherited OBS settings")
	}
	if err := tt.Click("队伍状态"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if c.replay.Layout().Modules.Team.Visible || tt.Checked("队伍状态") {
		t.Fatal("replay visibility was not saved")
	}
	if err := tt.Click("紧凑模式"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	compact := c.replay.Layout()
	if compact.Modules.Score.Scale != 0.9 || compact.Modules.Chart.Visible || !tt.Checked("队伍状态") {
		t.Fatalf("compact preset was not applied: %+v", compact)
	}
	reopened := NewAppUI(c, &Service{core: c})
	if reopened.replayEditor.layout.Peek() != compact || reopened.liveEditor.layout.Peek() != live {
		t.Fatal("reopening lost the recording layout or changed OBS")
	}
	if err := tt.Click("全部重置"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if c.replay.Layout() != defaultOverlayLayout() || !tt.Checked("K/D 曲线") {
		t.Fatal("replay reset not persisted")
	}
	if c.live.Layout() != live || a.liveEditor.layout.Peek() != live {
		t.Fatal("replay editing changed OBS")
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeReplayLayoutStaysIndependentDuringPlayback(t *testing.T) {
	c := testCore(t)
	a := c.ui
	hidden := defaultOverlayLayout()
	hidden.Modules.Score.X = 92
	for _, mod := range overlayModuleRefs(&hidden) {
		mod.Visible = false
	}
	if !a.replayEditor.commitLayout(hidden) {
		t.Fatal("seed hidden replay layout")
	}
	tt := replayLayoutTester(t, c, true)
	status := a.replayStatus.Peek()
	if !tt.HasText("录像的战绩面板已全部隐藏") || !tt.HasText("在浏览器中打开播放器") {
		t.Fatalf("player or visibility controls missing: %q", tt.Texts())
	}
	if err := tt.Click("显示全部模块"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if got := c.replay.Layout(); got.Modules.Score.X != 92 || !got.Modules.Score.Visible ||
		tt.HasText("录像的战绩面板已全部隐藏") || !tt.Checked("队伍状态") {
		t.Fatalf("restoring replay panels changed positions or left them hidden: %+v", got)
	}
	if err := tt.Click("收起预览"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if tt.HasText("全部重置") || !tt.HasText("在浏览器中打开播放器") || a.replayStatus.Peek() != status ||
		a.replayBusy.Peek() != "" || a.liveBusy.Peek() != "" {
		t.Fatal("editing interrupted playback or changed an analyzer")
	}
	if _, err := os.Stat(c.live.layoutPath()); !os.IsNotExist(err) {
		t.Fatal("restoring replay panels wrote to the live layout")
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeReplayLayoutSaveFailureRestoresControls(t *testing.T) {
	c := testCore(t)
	tt := replayLayoutTester(t, c, false)
	c.ui.replayEditor.save = func(OverlayLayout) (OverlayLayout, error) {
		return OverlayLayout{}, errors.New("test write error")
	}
	for _, label := range []string{"队伍状态", "紧凑模式"} {
		if err := tt.Click(label); err != nil {
			t.Fatal(err)
		}
		tt.Frame()
		if !tt.Checked("队伍状态") || !tt.Checked("K/D 曲线") || c.ui.replayEditor.layout.Peek() != c.replay.Layout() {
			t.Fatalf("%q still displayed after failed write", label)
		}
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeReplayLayoutBridgeUsesCallingPage(t *testing.T) {
	c := testCore(t)
	bridge := &LiveLayoutBridge{core: c}
	live, replay, player := new(mygo.Page), new(mygo.Page), new(mygo.Page)
	c.ui.liveEditor.page.Store(live)
	c.ui.replayEditor.page.Store(replay)
	layout := defaultOverlayLayout()
	layout.Modules.Score.X, layout.Modules.Score.Scale = 75, 1.25
	if bridge.Save(context.Background(), layout) == nil || bridge.saveFrom(player, layout) == nil {
		t.Fatal("unbound caller edited an overlay")
	}
	// Delayed drags must never follow the currently selected sidebar item.
	c.ui.liveTab.Set(liveTabLayout)
	if err := bridge.saveFrom(replay, layout); err != nil || c.replay.Layout() != layout || c.live.Layout() != defaultOverlayLayout() {
		t.Fatalf("replay drag routed to live: %v", err)
	}
	c.ui.liveTab.Set(liveTabReplay)
	other := defaultOverlayLayout()
	other.Modules.Team.Y = -50
	if err := bridge.saveFrom(live, other); err != nil || c.live.Layout() != other || c.replay.Layout() != layout {
		t.Fatalf("live drag routed to replay: %v", err)
	}
	c.ui.replayEditor.page.Store(nil)
	if bridge.saveFrom(replay, other) == nil || c.replay.Layout() != layout {
		t.Fatal("detached editor accepted another edit")
	}
}
