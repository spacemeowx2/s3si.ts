package main

import (
	"bytes"
	"compress/gzip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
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
		"--file", `C:\clips\battle.mkv`, "--loop", "--no-realtime",
		"--offset", "4,-3", "--no-team", "--no-llm",
	} {
		if !slices.Contains(args, want) {
			t.Fatalf("args %q missing %q", args, want)
		}
	}
	if slices.Contains(args, "--auto-layout") {
		t.Fatalf("auto-layout should be off: %q", args)
	}
}

func TestNormalizeLiveSettings(t *testing.T) {
	s := normalizeLiveSettings(LiveSettings{Port: 1, FPS: 999, OffsetX: -999})
	if s.Port != liveDefaultPort || s.FPS != liveDefaultFPS || s.OffsetX != -400 {
		t.Fatalf("unexpected normalization: %+v", s)
	}
	if s.SourceKind != "live" || s.Source == "" || s.LLM {
		t.Fatalf("defaults not applied: %+v", s)
	}
}

func TestNormalizeOverlayLayout(t *testing.T) {
	in := OverlayLayout{
		Modules: OverlayModules{
			Score: OverlayModuleLayout{X: -9999, Y: 9999, Scale: 9, Visible: false},
			Team:  OverlayModuleLayout{X: 12, Y: -8, Scale: 1.234, Visible: true},
		},
	}
	out := normalizeOverlayLayout(in)
	if out.Version != overlayLayoutVersion {
		t.Fatalf("version = %d", out.Version)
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
	m.scheduleAutoRestart(time.Hour)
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
	want := "http://127.0.0.1:8765/player"
	if st.ReplayURL != want {
		t.Fatalf("file replay URL = %q, want %q", st.ReplayURL, want)
	}

	s.SourceKind = "live"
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
