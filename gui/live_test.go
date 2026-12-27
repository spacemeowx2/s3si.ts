package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo"
)

func TestLiveServerArgsLive(t *testing.T) {
	s := defaultLiveSettings()
	s.Port = 9000
	s.FPS = 15
	s.AutoLayout = true
	s.Team = true
	s.LLM = true
	s.Source = "OBS Virtual Camera"

	args := liveServerArgs(s, "server.ts", "/data/overlay-layout.json")
	want := []string{
		"run", "-A", "server.ts",
		"--host", "127.0.0.1",
		"--port", "9000",
		"--fps", "15",
		"--layout-file", "/data/overlay-layout.json",
		"--source", "OBS Virtual Camera",
		"--auto-layout",
		"--ui-lang", "auto",
		"--llm-url", "http://127.0.0.1:3425/v1/chat/completions",
		"--llm-model", "auto/glm-5.3-flash",
	}
	if !slices.Equal(args, want) {
		t.Fatalf("args mismatch:\n got %q\nwant %q", args, want)
	}
}

func TestLiveServerArgsFile(t *testing.T) {
	s := defaultLiveSettings()
	s.SourceKind = "file"
	s.File = `C:\clips\battle.mkv`
	s.Loop = true
	s.Realtime = false
	s.AutoLayout = false
	s.Team = false
	s.LLM = false
	s.OffsetX = 4
	s.OffsetY = -3

	args := liveServerArgs(s, "server.ts", "/data/overlay-layout.json")
	for _, want := range []string{
		"--file", `C:\clips\battle.mkv`, "--loop-playback", "--no-realtime",
		"--offset", "4,-3", "--no-team", "--ui-lang", "auto", "--no-llm",
	} {
		if !slices.Contains(args, want) {
			t.Fatalf("args %q missing %q", args, want)
		}
	}
	if slices.Contains(args, "--auto-layout") {
		t.Fatalf("auto-layout should be off: %q", args)
	}
	if slices.Contains(args, "--layout-file") {
		t.Fatalf("replay inherited OBS layout: %q", args)
	}
	if slices.Contains(args, "--loop") || slices.Contains(args, "--replay-layout-file") {
		t.Fatalf("replay must not loop analysis or load a HUD: %q", args)
	}
	s.Loop, s.Realtime = false, true
	args = liveServerArgs(s, "server.ts", "/data/overlay-layout.json")
	if !slices.Contains(args, "--no-realtime") || slices.Contains(args, "--loop-playback") || slices.Contains(args, "--loop") {
		t.Fatalf("one-shot analysis must be independent of legacy playback settings: %q", args)
	}
}

func TestNormalizeLiveSettings(t *testing.T) {
	s := normalizeLiveSettings(LiveSettings{Port: 1, FPS: 999, OffsetX: -999, Realtime: false})
	if s.Port != liveDefaultPort || s.FPS != liveDefaultFPS || s.OffsetX != -400 {
		t.Fatalf("unexpected normalization: %+v", s)
	}
	if s.SourceKind != "live" || s.Source != defaultLiveSource() || s.LLM {
		t.Fatalf("defaults not applied: %+v", s)
	}
	if !s.Realtime {
		t.Fatalf("legacy realtime=false must normalize to true: %+v", s)
	}
}

func TestNormalizeOverlayLayout(t *testing.T) {
	in := OverlayLayout{
		Modules: OverlayModules{
			Score: OverlayModuleLayout{X: -9999, Y: 9999, Scale: 9, Visible: false},
			Team:  OverlayModuleLayout{X: 12, Y: -8, Scale: 1.234, Visible: true},
		},
		PostMatchLingerSec: 999,
	}
	out := normalizeOverlayLayout(in)
	if out.Version != overlayLayoutVersion {
		t.Fatalf("version = %d", out.Version)
	}
	if out.PostMatchLingerSec != overlayMaxPostMatchLingerSec {
		t.Fatalf("linger not clamped: %d", out.PostMatchLingerSec)
	}
	if out.Modules.Score.X != -overlayOffsetLimitX ||
		out.Modules.Score.Y != overlayOffsetLimitY ||
		out.Modules.Score.Scale != overlayMaxScale ||
		out.Modules.Score.Visible {
		t.Fatalf("score not clamped: %+v", out.Modules.Score)
	}
	if out.Modules.Team.X != 12 || out.Modules.Team.Y != -8 ||
		out.Modules.Team.Scale != 1.23 || !out.Modules.Team.Visible {
		t.Fatalf("team not normalized: %+v", out.Modules.Team)
	}
	if out.Modules.Victims.Scale != 1 || !out.Modules.Victims.Visible {
		t.Fatalf("missing module not defaulted: %+v", out.Modules.Victims)
	}
}

func TestDefaultOverlayLayoutShowsAllModules(t *testing.T) {
	layout := defaultOverlayLayout()
	for name, mod := range map[string]OverlayModuleLayout{
		"score":   layout.Modules.Score,
		"team":    layout.Modules.Team,
		"victims": layout.Modules.Victims,
		"chart":   layout.Modules.Chart,
		"multi":   layout.Modules.Multi,
	} {
		if !mod.Visible || mod.X != 0 || mod.Y != 0 || mod.Scale != 1 {
			t.Fatalf("default %s = %+v, want visible at 0,0 scale 1", name, mod)
		}
	}
	if layout.PostMatchLingerSec != overlayDefaultPostMatchLingerSec ||
		layout.ChartStyle != overlayDefaultChartStyle {
		t.Fatalf("defaults = %+v", layout)
	}
}

func TestCompactLayoutKeepsModulesVisibleAndPreferences(t *testing.T) {
	c := testCore(t)
	base := defaultOverlayLayout()
	base.PostMatchLingerSec = 23
	base.ChartStyle = overlayChartStyleClassic
	base.Modules.Score = OverlayModuleLayout{X: 50, Y: 20, Scale: 1.5, Visible: false}
	c.ui.layout.Set(base)

	got := c.ui.compactLayout()
	if !got.Modules.Score.Visible || got.Modules.Score.Scale != 0.9 ||
		got.Modules.Score.X != 0 || got.Modules.Score.Y != 0 {
		t.Fatalf("compact score = %+v", got.Modules.Score)
	}
	if !got.Modules.Team.Visible || got.Modules.Team.Scale != 0.9 {
		t.Fatalf("compact team = %+v", got.Modules.Team)
	}
	if !got.Modules.Victims.Visible || got.Modules.Victims.Scale != 0.85 {
		t.Fatalf("compact victims = %+v", got.Modules.Victims)
	}
	if !got.Modules.Multi.Visible || got.Modules.Multi.Scale != 1 {
		t.Fatalf("compact multi = %+v", got.Modules.Multi)
	}
	if got.Modules.Chart.Visible {
		t.Fatalf("compact chart = %+v, want hidden", got.Modules.Chart)
	}
	if got.PostMatchLingerSec != 23 || got.ChartStyle != overlayChartStyleClassic {
		t.Fatalf("compact dropped preferences: %+v", got)
	}
}

func TestLivePreviewURL(t *testing.T) {
	if got := livePreviewURL(""); got != "" {
		t.Fatalf("empty preview URL = %q", got)
	}
	got := livePreviewURL("http://127.0.0.1:8765/")
	if got != "http://127.0.0.1:8765/?preview=1" {
		t.Fatalf("preview URL = %q", got)
	}
	if strings.Contains("http://127.0.0.1:8765/", "preview") {
		t.Fatal("status URL must stay clean for OBS")
	}
}

func TestOverlayPostMatchLinger(t *testing.T) {
	if got := defaultOverlayLayout().PostMatchLingerSec; got != overlayDefaultPostMatchLingerSec {
		t.Fatalf("default linger = %d", got)
	}
	if got := normalizePostMatchLingerSec(-3); got != overlayMinPostMatchLingerSec {
		t.Fatalf("negative linger = %d", got)
	}
	if got := normalizePostMatchLingerSec(999); got != overlayMaxPostMatchLingerSec {
		t.Fatalf("large linger = %d", got)
	}
	// Zero is an explicit opt-out (hide immediately), not a missing value.
	if got := normalizePostMatchLingerSec(0); got != 0 {
		t.Fatalf("explicit zero linger = %d", got)
	}
}

func TestReadOverlayLayoutPostMatchLinger(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "overlay-layout.json")
	if err := os.WriteFile(path, []byte(`{"modules":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := readOverlayLayout(path).PostMatchLingerSec; got != overlayDefaultPostMatchLingerSec {
		t.Fatalf("missing linger = %d, want default", got)
	}
	if err := os.WriteFile(path, []byte(`{"postMatchLingerSec":0}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := readOverlayLayout(path).PostMatchLingerSec; got != 0 {
		t.Fatalf("explicit zero linger = %d", got)
	}
	if err := os.WriteFile(path, []byte(`{"postMatchLingerSec":500}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := readOverlayLayout(path).PostMatchLingerSec; got != overlayMaxPostMatchLingerSec {
		t.Fatalf("clamped linger = %d", got)
	}
}

func TestReadOverlayLayoutToleratesPartialAndCorruptFiles(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "overlay-layout.json")
	if err := os.WriteFile(
		path,
		[]byte(`{"modules":{"chart":{"x":12},"unknown":{"x":99}}}`),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	got := readOverlayLayout(path)
	if got.Modules.Chart.X != 12 || got.Modules.Chart.Scale != 1 ||
		!got.Modules.Chart.Visible {
		t.Fatalf("partial chart not merged: %+v", got.Modules.Chart)
	}
	if !got.Modules.Score.Visible || got.Modules.Score.Scale != 1 {
		t.Fatalf("missing score not defaulted: %+v", got.Modules.Score)
	}
	if got.Modules.Multi.X != 0 {
		t.Fatalf("unknown module leaked: %+v", got.Modules.Multi)
	}

	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if corrupt := readOverlayLayout(path); !corrupt.Modules.Chart.Visible {
		t.Fatalf("corrupt file did not fall back: %+v", corrupt)
	}
	if missing := readOverlayLayout(filepath.Join(dir, "missing.json")); !missing.Modules.Score.Visible {
		t.Fatalf("missing file did not fall back: %+v", missing)
	}
}

func TestReadOverlayLayoutChartStyle(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "overlay-layout.json")
	if err := os.WriteFile(path, []byte(`{"modules":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	// Files written before chartStyle existed must keep the shipped chart.
	if got := readOverlayLayout(path).ChartStyle; got != overlayChartStyleAdvantage {
		t.Fatalf("missing chartStyle = %q, want advantage", got)
	}
	for style, want := range map[string]string{
		"classic":   overlayChartStyleClassic,
		"advantage": overlayChartStyleAdvantage,
		"":          overlayChartStyleAdvantage,
		"bar-chart": overlayChartStyleAdvantage,
	} {
		body, err := json.Marshal(map[string]any{"chartStyle": style})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, body, 0o600); err != nil {
			t.Fatal(err)
		}
		if got := readOverlayLayout(path).ChartStyle; got != want {
			t.Fatalf("chartStyle %q -> %q, want %q", style, got, want)
		}
	}
	if got := normalizeOverlayLayout(OverlayLayout{}).ChartStyle; got != overlayChartStyleAdvantage {
		t.Fatalf("normalize dropped default: %q", got)
	}
}

func TestNormalizeLiveUILang(t *testing.T) {
	if got := defaultLiveSettings().UILang; got != overlayLangAuto {
		t.Fatalf("default uiLang = %q, want auto", got)
	}
	// An empty value means "never written", which must not force Chinese.
	if got := normalizeLiveUILang(""); got != overlayLangAuto {
		t.Fatalf("empty uiLang = %q, want auto", got)
	}
	for in, want := range map[string]string{
		"auto":    overlayLangAuto,
		"AUTO":    overlayLangAuto,
		"zh-hans": overlayLangHans,
		"zh":      overlayLangHans,
		"zh-Hant": overlayLangHant,
		"zh-TW":   overlayLangHant,
		"ja":      overlayLangJA,
		"jp":      overlayLangJA,
		"en-US":   overlayLangEN,
		"fr":      overlayLangAuto,
	} {
		if got := normalizeLiveUILang(in); got != want {
			t.Fatalf("normalizeLiveUILang(%q) = %q, want %q", in, got, want)
		}
	}
	s := defaultLiveSettings()
	s.UILang = "ja"
	if args := liveServerArgs(s, "server.ts", ""); !slices.Contains(args, "--ui-lang") ||
		!slices.Contains(args, "ja") {
		t.Fatalf("explicit uiLang not passed through: %q", args)
	}
}

// The pill must trust the server verdict, because that is where lag, the frame
// budget, upstream capture drops and the measured rate are combined. A green
// "smooth" while the analysis trails the game is the bug this guards.
func TestHealthOKKeepsServerVerdict(t *testing.T) {
	sess := &liveSession{}
	m := &LiveManager{state: liveRunning, session: sess}
	var wire liveHealthzWire
	body := `{
		"clients": 1,
		"health": {
			"status": "dropping", "reason": "capture_blocked",
			"lag_ms": 60, "process_ms": 40, "frame_budget_ms": 100,
			"target_fps": 10, "fps_actual": 3.7,
			"frames_total": 900, "last_frame_age_ms": 90,
			"capture_dropped_frames": 13694, "capture_drops_recent": 250,
			"capture_read_ms": 5100, "capture_max_read_ms": 5100,
			"capture_blocked_reads": 2, "capture_blocked_recent": 1,
			"capture_blocked_consecutive": 0,
			"capture_blocked_total_ms": 5700, "capture_current_block_ms": 0,
			"capture_warning": true,
			"queue_ms": 0, "dropped_frames": 0
		},
		"state": {
			"active": true, "kills": 3, "deaths": 1,
			"fps": 10, "lag_ms": 60, "process_ms": 40,
			"dropped_frames": 0
		}
	}`
	if err := json.Unmarshal([]byte(body), &wire); err != nil {
		t.Fatal(err)
	}
	m.healthOK(sess, wire)
	if m.health == nil {
		t.Fatal("health not stored")
	}
	h := m.health
	if h.Status != "dropping" || h.Reason != "capture_blocked" {
		t.Fatalf("verdict dropped: %+v", h)
	}
	if h.FPSActual != 3.7 || h.FramesTotal != 900 || h.LastFrameAgeMs != 90 {
		t.Fatalf("measured-rate fields dropped: %+v", h)
	}
	if h.CaptureDroppedFrames != 13694 || h.CaptureDropsRecent != 250 {
		t.Fatalf("capture drops dropped: %+v", h)
	}
	if h.CaptureReadMs != 5100 || h.CaptureMaxReadMs != 5100 ||
		h.CaptureBlockedReads != 2 || h.CaptureBlockedRecent != 1 ||
		h.CaptureBlockedTotalMs != 5700 || !h.CaptureWarning {
		t.Fatalf("capture blocked fields dropped: %+v", h)
	}
	if h.FrameBudgetMs != 100 {
		t.Fatalf("frame budget dropped: %+v", h)
	}
}

// A server that predates /healthz.health must not blank the pill.
func TestHealthOKWithoutVerdictFallsBack(t *testing.T) {
	sess := &liveSession{}
	m := &LiveManager{state: liveRunning, session: sess}
	var wire liveHealthzWire
	body := `{"state":{"active":true,"fps":10,"lag_ms":120,"process_ms":40,"queue_ms":0,"dropped_frames":0}}`
	if err := json.Unmarshal([]byte(body), &wire); err != nil {
		t.Fatal(err)
	}
	m.healthOK(sess, wire)
	if m.health == nil || m.health.Status != "" {
		t.Fatalf("unexpected verdict on legacy payload: %+v", m.health)
	}
	if m.health.LagMs != 120 || m.health.ProcessMs != 40 {
		t.Fatalf("legacy numbers lost: %+v", m.health)
	}
}

func TestSafeLivePath(t *testing.T) {
	for _, ok := range []string{"video-analyzer/live_next/server.ts", "models.json"} {
		if !safeLivePath(ok) {
			t.Fatalf("expected %q to be safe", ok)
		}
	}
	for _, bad := range []string{"", "../x", "video-analyzer/../x", "/etc/passwd", `C:\x`, "a//b"} {
		if safeLivePath(bad) {
			t.Fatalf("expected %q to be rejected", bad)
		}
	}
}

func TestFFmpegAssets(t *testing.T) {
	for key, asset := range ffmpegAssets {
		if asset.File == "" || asset.Bytes <= 0 {
			t.Fatalf("%s has an invalid asset: %+v", key, asset)
		}
		if len(asset.SHA256) != 64 || strings.Trim(asset.SHA256, "0123456789abcdef") != "" {
			t.Fatalf("%s has an invalid sha256: %q", key, asset.SHA256)
		}
	}
}

func TestDefaultLiveSource(t *testing.T) {
	want := "OBS Virtual Camera"
	switch runtime.GOOS {
	case "linux":
		want = "/dev/video0"
	case "darwin":
		// An empty default keeps the opaque AVFoundation index out of the UI.
		want = ""
	}
	if got := defaultLiveSource(); got != want {
		t.Fatalf("defaultLiveSource() = %q, want %q", got, want)
	}
}

func TestCameraPermissionStatusIsKnown(t *testing.T) {
	switch cameraPermissionStatus() {
	case "authorized", "denied", "restricted", "notDetermined", "unknown":
	default:
		t.Fatalf("unexpected camera permission status: %q", cameraPermissionStatus())
	}
}

func TestCameraPermissionError(t *testing.T) {
	if err := cameraPermissionError("authorized"); err != nil {
		t.Fatalf("authorized must not block Start: %v", err)
	}
	pending := cameraPermissionError("notDetermined")
	if pending == nil || !strings.Contains(pending.Error(), "系统提示") {
		t.Fatalf("pending permission needs prompt guidance: %v", pending)
	}
	for _, status := range []string{"denied", "restricted", "unknown"} {
		err := cameraPermissionError(status)
		if err == nil ||
			!strings.Contains(err.Error(), "系统设置") ||
			!strings.Contains(err.Error(), "相机") {
			t.Fatalf("%s must point at System Settings → Camera: %v", status, err)
		}
	}
}

func TestAVFoundationDevices(t *testing.T) {
	// Live capture reads cameras and virtual cameras only. ffmpeg also lists
	// the desktop ("Capture screen N"); those entries must be dropped so the
	// app never asks for a Screen Recording grant it does not need.
	text := strings.Join([]string{
		"[AVFoundation indev @ 0x1234] AVFoundation video devices:",
		"[AVFoundation indev @ 0x1234] [0] FaceTime HD Camera",
		"[AVFoundation indev @ 0x1234] [1] Capture screen 0",
		"[AVFoundation indev @ 0x1234] [1] Capture screen 0",
		"[AVFoundation indev @ 0x1234] [2] OBS Virtual Camera",
		"[AVFoundation indev @ 0x1234] [3] USB Video",
		"[AVFoundation indev @ 0x1234] AVFoundation audio devices:",
		"[AVFoundation indev @ 0x1234] [0] MacBook Pro Microphone",
	}, "\n")
	got := avfoundationDevices(text)
	want := []LiveSource{
		{Name: "avfoundation:0", Label: "FaceTime HD Camera", Kind: "video"},
		{Name: "avfoundation:2", Label: "OBS Virtual Camera", Kind: "video"},
		{Name: "avfoundation:3", Label: "USB Video", Kind: "video"},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("avfoundationDevices mismatch:\n got %+v\nwant %+v", got, want)
	}
	if len(avfoundationDevices("")) != 0 {
		t.Fatal("empty ffmpeg output must list no devices")
	}
}

func TestDarwinCaptureSourcesFiltersScreen(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("AVFoundation listing only exists on macOS")
	}
	ff, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg is not on PATH")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	sources, err := darwinCaptureSources(ctx, ff)
	if err != nil {
		t.Skipf("this ffmpeg has no avfoundation backend: %v", err)
	}
	for _, source := range sources {
		if strings.HasPrefix(source.Label, "Capture screen") {
			t.Fatalf("screen pseudo-device leaked into the live source list: %+v", source)
		}
		if source.Kind != "video" {
			t.Fatalf("unexpected source kind: %+v", source)
		}
	}
}

func TestMacOSCameraUsageDescription(t *testing.T) {
	// macOS terminates a process that touches the camera without a usage
	// description in the responsible app's Info.plist. mygo.config.ts carries
	// it into mygo build; this keeps a refactor from silently dropping it.
	config, err := os.ReadFile("mygo.config.ts")
	if err != nil {
		t.Fatalf("read mygo.config.ts: %v", err)
	}
	text := string(config)
	if !strings.Contains(text, "NSCameraUsageDescription") {
		t.Fatal("mygo.config.ts must declare NSCameraUsageDescription for camera capture")
	}
	if strings.Contains(text, "NSMicrophoneUsageDescription") {
		t.Fatal("live capture reads video only; do not add a microphone usage description")
	}
}

func TestSourceUnavailableError(t *testing.T) {
	empty := sourceUnavailableError(nil)
	if empty == nil || !strings.Contains(empty.Error(), "OBS") {
		t.Fatalf("empty list must explain how to start OBS Virtual Camera: %v", empty)
	}
	stale := sourceUnavailableError([]LiveSource{
		{Name: "avfoundation:1", Label: "OBS Virtual Camera", Kind: "video"},
	})
	if stale == nil || !strings.Contains(stale.Error(), "不采集屏幕") {
		t.Fatalf("a non-camera index must explain that screen capture is not used: %v", stale)
	}
}

func TestProcessListingHas(t *testing.T) {
	listing := "\"obs64.exe\",\"1234\",\"Console\",\"1\",\"120,000 K\"\r\n"
	if !processListingHas(listing, "obs64.exe") {
		t.Fatal("expected obs64.exe to be detected")
	}
	if !processListingHas(listing, "OBS64.EXE") {
		t.Fatal("process matching should be case-insensitive")
	}
	if processListingHas("INFO: No tasks are running which match the specified criteria.", "obs64.exe") {
		t.Fatal("empty tasklist output must not count as OBS running")
	}
}

func TestHealthGraceDuringStartup(t *testing.T) {
	sess := &liveSession{done: make(chan struct{})}
	m := &LiveManager{state: liveStarting, session: sess}
	for i := 0; i < 3; i++ {
		m.healthFailed(sess)
	}
	if m.state != liveStarting {
		t.Fatalf("startup should stay starting, got %q", m.state)
	}
	m.state = liveRunning
	m.healthFailed(sess)
	if m.state != liveReconnecting {
		t.Fatalf("running should become reconnecting, got %q", m.state)
	}
}

func TestStopWaitsForSessionDone(t *testing.T) {
	sess := &liveSession{done: make(chan struct{})}
	m := &LiveManager{state: liveRunning, session: sess}
	go func() {
		time.Sleep(50 * time.Millisecond)
		close(sess.done)
	}()
	started := time.Now()
	if err := m.Stop(); err != nil {
		t.Fatal(err)
	}
	if waited := time.Since(started); waited < 40*time.Millisecond {
		t.Fatalf("Stop returned before the session finished (%s)", waited)
	}
	if m.session != nil {
		t.Fatal("Stop left a stale session behind")
	}
	if m.state != liveStopped {
		t.Fatalf("state = %q, want %q", m.state, liveStopped)
	}
}

func TestStopCancelsAutoRestartTimer(t *testing.T) {
	m := &LiveManager{}
	m.scheduleAutoRestart(time.Hour, m.prepareGen)
	if m.restartTimer == nil {
		t.Fatal("restart timer was not scheduled")
	}
	gen := m.restartGen
	if err := m.Stop(); err != nil {
		t.Fatal(err)
	}
	if m.restartTimer != nil {
		t.Fatal("Stop left the restart timer armed")
	}
	if m.restartGen == gen {
		t.Fatal("Stop did not invalidate the restart generation")
	}
}

func TestLiveStatusReplayURL(t *testing.T) {
	s := defaultLiveSettings()
	s.SourceKind = "file"
	s.File = "/tmp/clip.mkv"

	m := &LiveManager{state: liveStopped}
	st := m.statusLocked(s)
	if st.ReplayURL != "" {
		t.Fatalf("no player is listening at the saved OBS port: %s", st.ReplayURL)
	}
	m.session = &liveSession{sourceKind: "file", port: 31989}
	st = m.statusLocked(s)
	want := "http://127.0.0.1:31989/player"
	if st.ReplayURL != want {
		t.Fatalf("file replay URL = %q, want %q", st.ReplayURL, want)
	}
	if st.URL != "http://127.0.0.1:8765/" {
		t.Fatalf("OBS URL changed during replay: %q", st.URL)
	}

	s.SourceKind = "live"
	m.session = &liveSession{sourceKind: "live", port: s.Port}
	st = m.statusLocked(s)
	if st.ReplayURL != "" {
		t.Fatalf("live capture should not expose a replay URL: %q", st.ReplayURL)
	}
}

func TestLiveHealthQueueFields(t *testing.T) {
	sess := &liveSession{}
	m := &LiveManager{state: liveRunning, session: sess}

	m.healthOK(sess, liveHealthzWire{QueueDepth: 3, QueueMs: 42.5})

	m.mu.Lock()
	health := m.health
	m.mu.Unlock()
	if health == nil {
		t.Fatal("health was not stored")
	}
	if health.QueueDepth != 3 || health.QueueMs != 42.5 {
		t.Fatalf("queue fields = (%d, %v)", health.QueueDepth, health.QueueMs)
	}
}

func TestGunzipFile(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "in.gz")
	dst := filepath.Join(dir, "out")
	payload := bytes.Repeat([]byte("ffmpeg"), 1024)
	f, err := os.Create(src)
	if err != nil {
		t.Fatal(err)
	}
	w := gzip.NewWriter(f)
	if _, err := w.Write(payload); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gunzipFile(src, dst); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(dst)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("gunzip mismatch: got %d bytes", len(got))
	}
}

func TestModelStatusNeedsTheVerifiedDigest(t *testing.T) {
	dir := t.TempDir()
	m := &LiveManager{core: &Core{dataDir: dir}}
	liveRoot := filepath.Join(dir, "runtime", "live")
	const relPath = "detect/models/context.onnx"
	const digest = "687ba34597d82e38c58153af85b72f45883c4a59248b1aa9fa6a6241b9102428"
	payload := []byte("same-size-model-export")
	modelPath := filepath.Join(liveRoot, "video-analyzer", filepath.FromSlash(relPath))
	if err := os.MkdirAll(filepath.Dir(modelPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(modelPath, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	manifest, err := json.Marshal([]liveModelAsset{{
		RelPath: relPath,
		Asset:   "context.onnx",
		Bytes:   int64(len(payload)),
		SHA256:  digest,
	}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(liveRoot, "models.json"), manifest, 0o600); err != nil {
		t.Fatal(err)
	}
	writeIndex := func(body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(liveRoot, "video-analyzer", verifiedModelsFile), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// (a) The length matches, but nothing has hashed it yet: the old size-only
	// check called this ready and prepareFiles skipped the downloader.
	if ready, done, total := m.modelStatus(); ready || done == total {
		t.Fatalf("no index: ready=%v done=%d total=%d, want not ready", ready, done, total)
	}
	// A v1 digest on disk is the exact same-byte-count upgrade that used to be
	// invisible to the GUI.
	writeIndex(`{"detect/models/context.onnx":"764cba737fd453ffe132bd6e9fea9b8b0add4a5201f218eda66aa9404070e8ad"}`)
	if ready, _, _ := m.modelStatus(); ready {
		t.Fatal("a stale digest must not report ready")
	}
	// A truncated index is "not verified", never a cache hit.
	writeIndex(`{"detect/models/context.onnx":`)
	if ready, _, _ := m.modelStatus(); ready {
		t.Fatal("a corrupt index must not report ready")
	}

	// (b) The digest models.ts wrote back is the only ready state.
	writeIndex(`{"detect/models/context.onnx":"` + digest + `"}`)
	ready, done, total := m.modelStatus()
	if !ready || done != total || total != int64(len(payload)) {
		t.Fatalf("verified: ready=%v done=%d total=%d", ready, done, total)
	}
}

func TestLiveModelsArgsSkipsDenoConfigAndNpm(t *testing.T) {
	got := liveModelsArgs("/app/models.ts", false)
	want := []string{"run", "--no-config", "--no-npm", "-A", "/app/models.ts"}
	if !slices.Equal(got, want) {
		t.Fatalf("liveModelsArgs(false) = %q, want %q", got, want)
	}
	gotForce := liveModelsArgs("/app/models.ts", true)
	wantForce := append(want, "--force")
	if !slices.Equal(gotForce, wantForce) {
		t.Fatalf("liveModelsArgs(true) = %q, want %q", gotForce, wantForce)
	}
}

func TestLiveChildEnvSetsSystemCAStore(t *testing.T) {
	t.Setenv("DENO_TLS_CA_STORE", "")
	m := &LiveManager{core: &Core{dataDir: t.TempDir()}}
	env := m.childEnv("", true)
	if !slices.Contains(env, "DENO_TLS_CA_STORE=mozilla,system") {
		t.Fatalf("expected DENO_TLS_CA_STORE=mozilla,system in childEnv, got %q", env)
	}
}

func TestLiveChildEnvScopesTranslationKey(t *testing.T) {
	t.Setenv("S3SI_LLM_API_KEY", "parent-key")
	m := &LiveManager{core: &Core{dataDir: t.TempDir()}}
	env := m.childEnv("", false, "child-key")
	keys := 0
	for _, item := range env {
		if strings.HasPrefix(item, "S3SI_LLM_API_KEY=") {
			keys++
			if item != "S3SI_LLM_API_KEY=child-key" {
				t.Fatalf("child environment leaked a different translation key: %q", item)
			}
		}
	}
	if keys != 1 {
		t.Fatalf("expected one scoped translation key, got %d in %q", keys, env)
	}
	if args := liveServerArgs(defaultLiveSettings(), "server.ts", ""); slices.Contains(args, "child-key") {
		t.Fatalf("translation key entered the server command line: %q", args)
	}
}

func TestSaveLayoutConcurrentSerialized(t *testing.T) {
	m := &LiveManager{core: &Core{dataDir: t.TempDir()}}
	const workers = 12
	errCh := make(chan error, workers)
	for i := 0; i < workers; i++ {
		i := i
		go func() {
			l := defaultOverlayLayout()
			l.Modules.Score.X = i * 10
			_, err := m.SaveLayout(l)
			errCh <- err
		}()
	}
	for i := 0; i < workers; i++ {
		if err := <-errCh; err != nil {
			t.Fatalf("concurrent SaveLayout failed: %v", err)
		}
	}
}

func writeTestExecutable(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o755); err != nil {
		t.Fatal(err)
	}
}

func TestFileReplayUsesFallbackPortWhenConfiguredPortBusy(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX shell stubs for deno and ffmpeg")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	busy := ln.Addr().(*net.TCPAddr).Port
	t.Cleanup(func() { _ = ln.Close() })

	dir := t.TempDir()
	res := t.TempDir()
	writeTestExecutable(t, filepath.Join(res, "bin", "deno"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  echo \"deno 2.9.8\"\n  exit 0\nfi\nexec sleep 30\n")
	fakeFFmpeg := filepath.Join(dir, "ffmpeg")
	writeTestExecutable(t, fakeFFmpeg, "#!/bin/sh\necho \"ffmpeg version test\"\n")
	if err := os.MkdirAll(filepath.Join(res, "live"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(res, "live", "manifest.json"), []byte(`{"version":"test","files":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(res, "live", "models.json"), []byte(`[]`), 0o600); err != nil {
		t.Fatal(err)
	}
	oldRes, _ := mygo.App.Path(mygo.PathResources)
	mygo.App.SetPath(mygo.PathResources, res)
	t.Cleanup(func() {
		if oldRes != "" {
			mygo.App.SetPath(mygo.PathResources, oldRes)
		}
	})

	clip := filepath.Join(dir, "battle.mkv")
	if err := os.WriteFile(clip, []byte("fake video"), 0o600); err != nil {
		t.Fatal(err)
	}
	c := &Core{
		dataDir:  dir,
		profiles: map[string]*Profile{},
		logs:     NewLogStore(),
		stopCh:   make(chan struct{}),
	}
	m := NewLiveManager(c)
	script := filepath.Join(m.runtimeRoot(), "video-analyzer", "live_next", "server.ts")
	if err := os.MkdirAll(filepath.Dir(script), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(script, []byte("// test stub\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	settings := defaultLiveSettings()
	settings.SourceKind = "file"
	settings.File = clip
	settings.Port = busy
	settings.FFmpegPath = fakeFFmpeg
	if _, err := m.SaveSettings(settings); err != nil {
		t.Fatal(err)
	}

	if err := m.Start(); err != nil {
		t.Fatalf("file replay Start failed with busy configured port %d: %v", busy, err)
	}
	t.Cleanup(func() { _ = m.Stop() })

	var st LiveStatus
	deadline := time.Now().Add(5 * time.Second)
	for {
		st = m.Status()
		if st.Running && st.Port != 0 && st.Port != busy {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("file replay did not publish its fallback port: %+v", st)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if st.Port == busy {
		t.Fatalf("file replay reused busy configured port %d", busy)
	}
	wantURL := fmt.Sprintf("http://127.0.0.1:%d/player", st.Port)
	if st.ReplayURL != wantURL {
		t.Fatalf("ReplayURL = %q, want %q", st.ReplayURL, wantURL)
	}
	if got := m.Settings().Port; got != busy {
		t.Fatalf("saved OBS port mutated to %d, want %d", got, busy)
	}
	var disk LiveSettings
	data, err := os.ReadFile(filepath.Join(dir, "live.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &disk); err != nil {
		t.Fatal(err)
	}
	if disk.Port != busy {
		t.Fatalf("live.json port mutated to %d, want %d", disk.Port, busy)
	}
}

func TestStartKindFileDoesNotOverwritePersistedSourceKind(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX shell stubs for deno and ffmpeg")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	busy := ln.Addr().(*net.TCPAddr).Port
	t.Cleanup(func() { _ = ln.Close() })

	dir := t.TempDir()
	res := t.TempDir()
	writeTestExecutable(t, filepath.Join(res, "bin", "deno"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  echo \"deno 2.9.8\"\n  exit 0\nfi\nexec sleep 30\n")
	fakeFFmpeg := filepath.Join(dir, "ffmpeg")
	writeTestExecutable(t, fakeFFmpeg, "#!/bin/sh\necho \"ffmpeg version test\"\n")
	if err := os.MkdirAll(filepath.Join(res, "live"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(res, "live", "manifest.json"), []byte(`{"version":"test","files":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(res, "live", "models.json"), []byte(`[]`), 0o600); err != nil {
		t.Fatal(err)
	}
	oldRes, _ := mygo.App.Path(mygo.PathResources)
	mygo.App.SetPath(mygo.PathResources, res)
	t.Cleanup(func() {
		if oldRes != "" {
			mygo.App.SetPath(mygo.PathResources, oldRes)
		}
	})

	clip := filepath.Join(dir, "battle.mkv")
	if err := os.WriteFile(clip, []byte("fake video"), 0o600); err != nil {
		t.Fatal(err)
	}
	c := &Core{
		dataDir:  dir,
		profiles: map[string]*Profile{},
		logs:     NewLogStore(),
		stopCh:   make(chan struct{}),
	}
	m := NewLiveManager(c)
	script := filepath.Join(m.runtimeRoot(), "video-analyzer", "live_next", "server.ts")
	if err := os.MkdirAll(filepath.Dir(script), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(script, []byte("// test stub\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	settings := defaultLiveSettings()
	settings.SourceKind = "live"
	settings.Source = "OBS Virtual Camera"
	settings.File = clip
	settings.Port = busy
	settings.FFmpegPath = fakeFFmpeg
	if _, err := m.SaveSettings(settings); err != nil {
		t.Fatal(err)
	}

	if err := m.StartKind("file"); err != nil {
		t.Fatalf("StartKind(file) failed: %v", err)
	}
	t.Cleanup(func() { _ = m.Stop() })

	var st LiveStatus
	deadline := time.Now().Add(5 * time.Second)
	for {
		st = m.Status()
		if st.Running && st.SourceKind == "file" && st.Port != 0 && st.Port != busy {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("file replay did not publish file status: %+v", st)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if st.Source != clip {
		t.Fatalf("status Source = %q, want clip %q", st.Source, clip)
	}
	if got := m.Settings().SourceKind; got != "live" {
		t.Fatalf("in-memory persisted SourceKind mutated to %q, want live", got)
	}
	var disk LiveSettings
	data, err := os.ReadFile(filepath.Join(dir, "live.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &disk); err != nil {
		t.Fatal(err)
	}
	if disk.SourceKind != "live" {
		t.Fatalf("live.json SourceKind mutated to %q, want live", disk.SourceKind)
	}
	if disk.File != clip {
		t.Fatalf("live.json File = %q, want %q", disk.File, clip)
	}
}

func TestStatusPreparingReportsRunSourceKind(t *testing.T) {
	s := defaultLiveSettings()
	s.SourceKind = "live"
	s.Source = "OBS Virtual Camera"
	s.File = "/tmp/replay.mkv"

	m := &LiveManager{state: livePreparing, preparing: true, lastSourceKind: "file"}
	st := m.statusLocked(s)
	if st.SourceKind != "file" || st.Source != s.File {
		t.Fatalf("preparing file replay status = %+v, want SourceKind=file Source=%q", st, s.File)
	}

	m.lastSourceKind = "live"
	st = m.statusLocked(s)
	if st.SourceKind != "live" || st.Source != s.Source {
		t.Fatalf("preparing live capture status = %+v, want SourceKind=live Source=%q", st, s.Source)
	}
}

func TestInitStartOnLaunchTargetsLiveEvenWithPersistedFile(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	busy := ln.Addr().(*net.TCPAddr).Port
	t.Cleanup(func() { _ = ln.Close() })

	dir := t.TempDir()
	res := t.TempDir()
	oldRes, _ := mygo.App.Path(mygo.PathResources)
	mygo.App.SetPath(mygo.PathResources, res)
	t.Cleanup(func() {
		if oldRes != "" {
			mygo.App.SetPath(mygo.PathResources, oldRes)
		}
	})

	clip := filepath.Join(dir, "battle.mkv")
	if err := os.WriteFile(clip, []byte("fake video"), 0o600); err != nil {
		t.Fatal(err)
	}
	c := &Core{
		dataDir:  dir,
		profiles: map[string]*Profile{},
		logs:     NewLogStore(),
		stopCh:   make(chan struct{}),
	}
	m := NewLiveManager(c)
	settings := defaultLiveSettings()
	settings.SourceKind = "file"
	settings.Source = "OBS Virtual Camera"
	settings.File = clip
	settings.Port = busy
	settings.StartOnLaunch = true
	// Only file replay would reach the ffmpeg check; live capture must fail
	// earlier on the busy OBS port.
	settings.FFmpegPath = filepath.Join(dir, "missing-ffmpeg")
	if _, err := m.SaveSettings(settings); err != nil {
		t.Fatal(err)
	}

	m.Init()
	want := fmt.Sprintf("端口 %d 已被占用", busy)
	deadline := time.Now().Add(2 * time.Second)
	for {
		for _, entry := range m.Logs(50) {
			if strings.Contains(entry.Text, want) {
				if st := m.Status(); st.Running {
					t.Fatalf("StartOnLaunch started a session despite live port rejection: %+v", st)
				}
				return
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("StartOnLaunch did not target live capture (logs: %+v)", m.Logs(50))
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestLiveCaptureBusyPortErrorPointsToAdvancedSettings(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	busy := ln.Addr().(*net.TCPAddr).Port
	t.Cleanup(func() { _ = ln.Close() })

	c := &Core{
		dataDir:  t.TempDir(),
		profiles: map[string]*Profile{},
		logs:     NewLogStore(),
		stopCh:   make(chan struct{}),
	}
	m := NewLiveManager(c)
	s := defaultLiveSettings()
	s.SourceKind = "live"
	s.Source = "OBS Virtual Camera"
	s.Port = busy
	err = m.preflightStart(s, false)
	if err == nil {
		t.Fatalf("live capture accepted busy port %d", busy)
	}
	msg := err.Error()
	if !strings.Contains(msg, fmt.Sprint(busy)) || !strings.Contains(msg, "高级设置") {
		t.Fatalf("busy live port error does not explain where to change it: %q", msg)
	}
	if got := TB("en", msg); !strings.Contains(got, "Advanced settings") {
		t.Fatalf("busy live port error is not translated: %q", got)
	}
}

func TestNewLiveManagerStartsWithSafeDefaults(t *testing.T) {
	c := &Core{dataDir: t.TempDir()}
	m := NewLiveManager(c)
	s := m.Settings()
	if !s.AutoLayout || !s.Team {
		t.Fatalf("new manager defaults lost: autoLayout=%v team=%v", s.AutoLayout, s.Team)
	}
	if s.SchemaVersion != liveSettingsSchemaVersion {
		t.Fatalf("schemaVersion = %d, want %d", s.SchemaVersion, liveSettingsSchemaVersion)
	}
}

func TestLegacyLiveSettingsZeroStructCorruptionMigratesOnce(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "live.json")
	legacy := `{"sourceKind":"live","source":"OBS Virtual Camera","port":8765,"fps":10,"autoLayout":false,"team":false,"offsetX":0,"offsetY":0}`
	if err := os.WriteFile(path, []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}

	c := &Core{dataDir: dir}
	m := NewLiveManager(c)
	m.loadSettings()
	s := m.Settings()
	if !s.AutoLayout || !s.Team {
		t.Fatalf("legacy corruption not repaired: autoLayout=%v team=%v", s.AutoLayout, s.Team)
	}
	if s.SchemaVersion != liveSettingsSchemaVersion {
		t.Fatalf("schemaVersion = %d, want %d", s.SchemaVersion, liveSettingsSchemaVersion)
	}

	var disk LiveSettings
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &disk); err != nil {
		t.Fatal(err)
	}
	if !disk.AutoLayout || !disk.Team || disk.SchemaVersion != liveSettingsSchemaVersion {
		t.Fatalf("migration was not persisted: %+v", disk)
	}

	// The migration is one-shot: a user who explicitly turns both off after
	// v2 must keep false across reloads.
	s.AutoLayout = false
	s.Team = false
	if _, err := m.SaveSettings(s); err != nil {
		t.Fatal(err)
	}
	again := NewLiveManager(c)
	again.loadSettings()
	got := again.Settings()
	if got.AutoLayout || got.Team {
		t.Fatalf("v2 explicit false was overwritten: autoLayout=%v team=%v", got.AutoLayout, got.Team)
	}
	if got.SchemaVersion != liveSettingsSchemaVersion {
		t.Fatalf("schemaVersion after reload = %d, want %d", got.SchemaVersion, liveSettingsSchemaVersion)
	}
}

func TestLegacyLiveSettingsExplicitOffsetsAreNotOverwritten(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "live.json")
	legacy := `{"sourceKind":"live","source":"OBS Virtual Camera","autoLayout":false,"team":false,"offsetX":16,"offsetY":0}`
	if err := os.WriteFile(path, []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	c := &Core{dataDir: dir}
	m := NewLiveManager(c)
	m.loadSettings()
	s := m.Settings()
	if s.AutoLayout || s.Team {
		t.Fatalf("legacy file with explicit offsets must stay conservative: autoLayout=%v team=%v", s.AutoLayout, s.Team)
	}
	if s.OffsetX != 16 || s.OffsetY != 0 {
		t.Fatalf("offsets changed: %d,%d", s.OffsetX, s.OffsetY)
	}
	if s.SchemaVersion != liveSettingsSchemaVersion {
		t.Fatalf("schemaVersion = %d, want %d", s.SchemaVersion, liveSettingsSchemaVersion)
	}
}

func TestLiveSettingsSchemaVersionPreservesExplicitFalse(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "live.json")
	body := `{"schemaVersion":2,"sourceKind":"live","source":"OBS Virtual Camera","autoLayout":false,"team":false,"offsetX":0,"offsetY":0}`
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	c := &Core{dataDir: dir}
	m := NewLiveManager(c)
	m.loadSettings()
	s := m.Settings()
	if s.AutoLayout || s.Team {
		t.Fatalf("v2 explicit false was overwritten: autoLayout=%v team=%v", s.AutoLayout, s.Team)
	}
	if s.SchemaVersion != liveSettingsSchemaVersion {
		t.Fatalf("schemaVersion = %d", s.SchemaVersion)
	}
}

func TestStopReplayClearsStaleHealth(t *testing.T) {
	c := &Core{dataDir: t.TempDir()}
	m := NewLiveManager(c)
	s := defaultLiveSettings()
	s.SourceKind = "file"
	s.File = "/tmp/replay.mkv"
	m.settings = s
	sess := &liveSession{
		sourceKind: "file",
		source:     s.File,
		port:       8765,
		done:       make(chan struct{}),
	}
	close(sess.done)
	m.mu.Lock()
	m.session = sess
	m.state = liveRunning
	m.startedAt = time.Now()
	m.health = &LiveHealth{Active: true, Kills: 9, Deaths: 1, BattleID: 42}
	m.mu.Unlock()

	if err := m.Stop(); err != nil {
		t.Fatal(err)
	}
	st := m.Status()
	if st.Health != nil {
		t.Fatalf("replay health lingered after Stop: %+v", st.Health)
	}
	if st.Error != "" || st.Running || st.State != liveStopped {
		t.Fatalf("replay status lingered after Stop: %+v", st)
	}
}

func TestStatusErrorIdentifiesLastSourceKind(t *testing.T) {
	m := &LiveManager{state: liveError, lastError: "replay exploded", lastSourceKind: "file"}
	s := defaultLiveSettings()
	s.File = "/tmp/replay.mkv"
	st := m.statusLocked(s)
	if st.SourceKind != "file" {
		t.Fatalf("error SourceKind = %q, want file", st.SourceKind)
	}
	if st.Error != "replay exploded" {
		t.Fatalf("error text lost: %q", st.Error)
	}
	m.state = liveStopped
	m.lastError = ""
	st = m.statusLocked(s)
	if st.SourceKind != "live" || st.Error != "" {
		t.Fatalf("clean stopped status kept stale error kind/error: %+v", st)
	}
}
