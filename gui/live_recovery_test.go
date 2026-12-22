package main

import (
	"context"
	"image/color"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/egoist/mygo/ui"
)

func writeFixtureManifest(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, "live"), 0700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{"manifest.json": `{"version":"repair-test","files":{}}`, "models.json": "[]"} {
		if err := os.WriteFile(filepath.Join(dir, "live", name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestLiveSettingsNeverOverwriteExperienceOptOut(t *testing.T) {
	c := testCore(t)
	if _, err := c.live.SaveMatchDataSettings(MatchDataSettings{ExperienceProgramConsent: "accepted", RecordingDir: "first"}); err != nil {
		t.Fatal(err)
	}
	stale := c.live.Settings()
	want := MatchDataSettings{ExperienceProgramConsent: "declined", RecordingDir: "second"}
	if _, err := c.live.SaveMatchDataSettings(want); err != nil {
		t.Fatal(err)
	}
	stale.Port = 18880
	stale.File = "replay.mkv"
	c.ui.liveSettings.Set(&stale)
	if !c.ui.flushLiveSettings() {
		t.Fatal("settings save failed")
	}
	if err := c.live.useFFmpeg("ffmpeg-new"); err != nil {
		t.Fatal(err)
	}
	if got := c.replay.Settings(); got.ExperienceProgramConsent != "declined" || got.RecordingDir != "second" {
		t.Fatal("stale replay preferences")
	}
	restored := NewLiveManager(c)
	restored.loadSettings()
	if got := restored.MatchDataSettings(); got != want {
		t.Fatalf("after restart got %+v, want %+v", got, want)
	}
	if got := restored.Settings(); got.Port != 18880 || got.FFmpegPath != "ffmpeg-new" {
		t.Fatal("unrelated settings not saved")
	}
	// A write failure may not change the in-memory decision either.
	if err := os.Remove(c.live.settingsPath()); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(c.live.settingsPath(), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := c.live.SetExperienceProgramConsent("accepted"); err == nil || c.live.MatchDataSettings() != want {
		t.Fatal("failed opt-in applied")
	}
}

func TestLiveRepairRefusesActiveAndVerifiesFiles(t *testing.T) {
	c := testCore(t)
	c.resourcesDir = t.TempDir()
	called := false
	c.repairFn = func(context.Context, string) (RepairResult, error) { called = true; return RepairResult{OK: true}, nil }
	for _, m := range []*LiveManager{c.live, c.replay} {
		m.preparing = true
		if r, err := c.RepairDataDir(context.Background()); err == nil || r.OK || called || !m.preparing {
			t.Fatal("repair disrupted session")
		}
		m.preparing = false
	}
	if r, err := c.RepairDataDir(context.Background()); err == nil || r.OK || !called {
		t.Fatal("missing manifest marked repaired")
	}
}

func TestWindowsDirectShowAndSetup(t *testing.T) {
	cameras := parseDirectShowSources(`[dshow @ 0] DirectShow video devices (some may be both video and audio devices)
[dshow @ 0]  "OBS Virtual Camera"
[dshow @ 0]     Alternative name "@device:pnp:dev"
[dshow @ 0] "OBS Virtual Camera" (video)
[dshow @ 0] DirectShow audio devices
[dshow @ 0] "Headset"
[dshow @ 0] "mic" (audio)
[dshow @ 0] "HDMI" (video)`)
	if len(cameras) != 2 || cameras[0].Name != "OBS Virtual Camera" || cameras[1].Name != "HDMI" {
		t.Fatalf("got %+v", cameras)
	}
	c := testCore(t)
	a := c.ui
	info := readyLiveInfo()
	info.Platform = "windows"
	a.liveInfo.Set(&info)
	for _, v := range []struct {
		source string
		list   []LiveSource
		ready  bool
	}{
		{"obs", nil, false}, {"OBS Virtual Camera", nil, false}, {"obs", cameras, false}, {"OBS Virtual Camera", cameras, true},
	} {
		settings := defaultLiveSettings()
		settings.Source = v.source
		a.liveSettings.Set(&settings)
		a.liveSources.Set(v.list)
		if a.liveNeedsSetup() == v.ready {
			t.Fatalf("source %q, devices %v, expected ready %t", v.source, v.list, v.ready)
		}
	}
}

func TestLiveInputOneShotAndSessionBoundary(t *testing.T) {
	m := &LiveManager{session: &liveSession{inputKey: "process-key", sourceKind: "live"}}
	mode := "ok"
	redirected := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/input-frame" {
			redirected = true
			return
		}
		if r.Header.Get("x-s3si-input") != "process-key" {
			t.Error("missing key")
		}
		switch mode {
		case "redirect":
			http.Redirect(w, r, "/other", http.StatusFound)
			return
		case "stale":
			m.mu.Lock()
			m.session = &liveSession{}
			m.mu.Unlock()
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		data := make([]byte, 512*288*3)
		copy(data, []byte{21, 37, 48})
		if mode == "short" {
			data = data[:3]
		}
		_, _ = w.Write(data)
	}))
	defer server.Close()
	m.session.port = server.Listener.Addr().(*net.TCPAddr).Port
	img, err := m.inputSnapshot(context.Background())
	if err != nil || img.RGBAAt(0, 0) != (color.RGBA{48, 37, 21, 255}) {
		t.Fatalf("BGR conversion failed %v", err)
	}
	for _, bad := range []string{"short", "redirect", "stale"} {
		mode = bad
		if img, err := m.inputSnapshot(context.Background()); err == nil || img != nil || redirected {
			t.Fatalf("accepted %s", bad)
		}
	}
}

func TestNativeLiveOBSTestRequiresExplicitConfirmation(t *testing.T) {
	c := testCore(t)
	var sent atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/obs-test" || r.Method != "POST" || r.Header.Get("x-s3si-input") != "local-only" || r.Header.Get("Origin") != "" {
			t.Error("unexpected test marker request")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		sent.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	c.live.session = &liveSession{inputKey: "local-only", sourceKind: "live", port: server.Listener.Addr().(*net.TCPAddr).Port}
	status := func(mode string, clients int, active bool) {
		c.ui.liveStatus.Set(&LiveStatus{State: liveRunning, Running: true, SourceKind: mode, OBSClients: clients, Health: &LiveHealth{Active: active}})
	}
	status("live", 0, false)
	tt := ui.NewTester(func() { c.ui.inputDiagnostics() }, 960, 500)
	if tt.HasText("测试 OBS 显示") {
		t.Fatal("offered a test without OBS")
	}
	status("live", 1, false)
	tt.Frame()
	if err := tt.Click("测试 OBS 显示"); err != nil || !tt.HasText("显示 5 秒") || !strings.Contains(strings.Join(tt.Texts(), " "), "观众") || sent.Load() != 0 {
		t.Fatalf("missing audience warning: %v %q", err, tt.Texts())
	}
	if err := tt.Click("取消"); err != nil || tt.HasText("显示 5 秒") || sent.Load() != 0 {
		t.Fatalf("cancel sent a test marker: %v", err)
	}
	if err := tt.Click("测试 OBS 显示"); err != nil {
		t.Fatal(err)
	}
	status("live", 1, true)
	tt.Frame()
	if tt.HasText("显示 5 秒") || tt.HasText("测试 OBS 显示") {
		t.Fatal("test available during a match")
	}
	status("live", 1, false)
	tt.Frame()
	if tt.HasText("显示 5 秒") {
		t.Fatal("stale confirmation on next match")
	}
	status("file", 1, false)
	tt.Frame()
	if tt.HasText("测试 OBS 显示") || tt.HasText("显示 5 秒") {
		t.Fatal("test available in replay")
	}
	if !c.live.showOBSTest(context.Background()) || sent.Load() != 1 {
		t.Fatal("confirmed marker not delivered")
	}
	c.live.session.sourceKind = "file"
	if c.live.showOBSTest(context.Background()) || sent.Load() != 1 {
		t.Fatal("sent a test to the replay server")
	}
	assertNoSignalWarnings(t, tt)
}

func TestLiveProgressEntryAndHiddenLayout(t *testing.T) {
	c := testCore(t)
	a := c.ui
	layout := defaultOverlayLayout()
	layout.Modules.Team.X = 137
	for _, m := range overlayModuleRefs(&layout) {
		m.Visible = false
	}
	a.liveEditor.layout.Set(layout)
	setProgress := func(done int64) {
		a.liveStatus.Set(&LiveStatus{State: livePreparing, Running: true, EnvironmentOnly: true, Progress: &LiveProgress{Label: "ffmpeg", Done: done, Total: 100}})
	}
	setProgress(15)
	tt := ui.NewTester(func() { a.liveProgressCard(); a.liveEditor.hiddenOverlayNotice() }, 960, 500)
	if !tt.HasText("15%") || a.liveCaptureRunning() {
		t.Fatalf("bad setup %q", tt.Texts())
	}
	setProgress(75)
	if !tt.HasText("75%") || tt.HasText("15%") {
		t.Fatalf("frozen progress %q", tt.Texts())
	}
	if err := tt.Click("显示全部模块"); err != nil {
		t.Fatal(err)
	}
	got := c.live.Layout()
	if got.Modules.Team.X != 137 || !got.Modules.Chart.Visible || !got.Modules.Team.Visible {
		t.Fatalf("layout changed %+v", got)
	}
	a.liveStatus.Set(&LiveStatus{State: liveError, EnvironmentOnly: true, Error: "fixture setup failed"})
	if !tt.HasText("fixture setup failed") {
		t.Fatal(tt.Texts())
	}
	a.liveStatus.Set(&LiveStatus{State: liveRunning, SourceKind: "live", Running: true, Health: &LiveHealth{Status: "smooth", EntryState: "waiting_timer"}})
	if !strings.Contains(a.liveConsoleHeadline(), "计时器") || a.healthLabel() == "运行流畅" {
		t.Fatal("failed match entry looks healthy")
	}
	if slices.Contains(tt.Texts(), "75%") {
		t.Fatal("old progress retained")
	}
	assertNoSignalWarnings(t, tt)
}

func TestLiveNoMatchDoesNotDisplayZeroStatistics(t *testing.T) {
	a := testCore(t).ui
	a.liveStatus.Set(&LiveStatus{State: liveRunning, Running: true, SourceKind: "live", Health: &LiveHealth{Status: "smooth", EntryState: "waiting_timer", Kills: 7, Deaths: 8}})
	tt := ui.NewTester(a.liveRunningConsole, 980, 420)
	if tt.HasText("0 / 0") || tt.HasText("7 / 8") || !tt.HasText("—") || !tt.HasText("查看输入画面") {
		t.Fatal(tt.Texts())
	}
	a.liveStatus.Set(&LiveStatus{State: liveRunning, Running: true, SourceKind: "live", Health: &LiveHealth{Active: true, Status: "smooth", EntryState: "in_match", TimerSource: "inset"}})
	if !tt.HasText("0 / 0") || !tt.HasText(T(a.lang, "live.input.inset", nil)) {
		t.Fatal(tt.Texts())
	}
	assertNoSignalWarnings(t, tt)
}

func TestReplayRecognitionControlsStayIndependent(t *testing.T) {
	c := testCore(t)
	saved := defaultLiveSettings()
	saved.FPS, saved.Team, saved.UILang, saved.OffsetY = 20, false, overlayLangEN, 52
	saved.ReplayFPS, saved.ReplayUILang = 5, overlayLangJA
	if _, err := c.live.SaveSettings(saved); err != nil {
		t.Fatal(err)
	}
	replay := c.replay.startSettings("file")
	if replay.FPS != 5 || !replay.Team || replay.UILang != overlayLangJA || replay.OffsetY != 0 || replay.AutoRestart || replay.StartOnLaunch {
		t.Fatalf("bad replay config %+v", replay)
	}
	live := c.live.startSettings("live")
	if live.FPS != 20 || live.Team || live.UILang != overlayLangEN || live.OffsetY != 52 {
		t.Fatalf("bad live config %+v", live)
	}
}
