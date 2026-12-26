package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"testing"
	"time"
)

// The test binary doubles as a tiny local analyzer when launched from the
// fixture's private resources directory. This exercises real process startup,
// polling, shutdown and failure on Windows too, without camera access, shell
// scripts, downloads or a system installation of Deno and FFmpeg.
func TestMain(m *testing.M) {
	if os.Getenv("S3SI_TEST_ANALYZER") != os.Args[0] {
		os.Exit(m.Run())
	}
	if len(os.Args) == 2 && (os.Args[1] == "-version" || os.Args[1] == "--version") {
		fmt.Println("fixture version 1")
		return
	}
	if err := runFixtureAnalyzer(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func runFixtureAnalyzer(args []string) error {
	arg := func(flag string) string {
		if i := slices.Index(args, flag); i >= 0 && i+1 < len(args) {
			return args[i+1]
		}
		return ""
	}
	file := arg("--file") != ""
	if arg("--host") != "127.0.0.1" || arg("--port") == "" || arg("--port") == strconv.Itoa(liveDefaultPort) ||
		file == (arg("--source") != "") || file == (arg("--layout-file") != "") ||
		file != slices.Contains(args, "--no-realtime") || slices.Contains(args, "--loop") ||
		slices.Contains(args, "--replay-layout-file") || slices.Contains(args, "--lan") {
		return fmt.Errorf("incorrect test analyzer arguments %q", args)
	}
	mode, score, obs := "live", 3, 1
	if file {
		mode, score, obs = "file", 8, 0
	}
	// The PID lets the test identify a restarted sibling even on a reused port.
	health, _ := json.Marshal(map[string]any{
		"mode": mode, "clients": 1, "obs_clients": obs,
		"state": map[string]any{"active": true, "battle_id": os.Getpid(), "kills": score},
	})
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(health) })
	time.AfterFunc(90*time.Second, func() { os.Exit(1) })
	return http.ListenAndServe("127.0.0.1:"+arg("--port"), mux)
}

func parallelLiveFixture(t *testing.T) (*Service, LiveSettings) {
	t.Helper()
	c := &Core{dataDir: t.TempDir(), resourcesDir: t.TempDir(), logs: NewLogStore()}
	c.live = NewLiveManager(c)
	c.replay = newReplayManager(c)
	c.live.cameraPermissionOverride = func(bool) error { return nil }
	c.replay.cameraPermissionOverride = func(bool) error { return fmt.Errorf("replay requested camera access") }
	svc := &Service{core: c}
	write := func(path string, content []byte) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, content, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	helper := filepath.Join(c.resourcesDir, "bin", "deno")
	if runtime.GOOS == "windows" {
		helper += ".exe"
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	binary, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	write(helper, binary)
	t.Setenv("S3SI_TEST_ANALYZER", helper)
	t.Setenv("GORACE", "atexit_sleep_ms=0")
	writeFixtureManifest(t, c.resourcesDir)
	write(c.live.liveScript(), []byte("// fixture"))
	s := defaultLiveSettings()
	s.File = filepath.Join(c.dataDir, "recording.mkv")
	write(s.File, []byte("fixture"))
	s.Source, s.FFmpegPath = "fixture-camera", helper
	s.Port, err = pickReplayPort(liveDefaultPort)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SaveLiveSettings(s); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = svc.StopReplay()
		_ = svc.StopLive()
	})
	return svc, s
}

func TestLiveMaintenanceExcludesReplayAndIgnoresCanceledWork(t *testing.T) {
	svc, _ := parallelLiveFixture(t)
	live, replay := svc.core.live, svc.core.replay
	defer func() { _ = live.Stop() }()
	prepare := func(ctx context.Context) error {
		<-ctx.Done()
		return ctx.Err()
	}
	if err := live.prepareEnvironment(prepare); err != nil {
		t.Fatal(err)
	}
	if err := svc.StartLiveKind("file"); err == nil || svc.ReplayStatus().Running {
		t.Fatal("replay started while the shared components were being replaced")
	}
	old := live.prepareGen
	if err := live.Stop(); err != nil {
		t.Fatal(err)
	}
	if err := live.prepareEnvironment(prepare); err != nil {
		t.Fatal(err)
	}
	// A late success, error or crash from an old generation must be inert.
	live.resetToStopped(old, "old preparation finished")
	live.fail(old, fmt.Errorf("stale preparation failure"))
	if live.scheduleAutoRestart(time.Hour, old) {
		t.Fatal("old session rearmed auto-start")
	}
	if status := live.Status(); !status.Running || !status.EnvironmentOnly || status.State != livePreparing || status.Error != "" {
		t.Fatalf("stale completion affected new setup: %+v", status)
	}
	if err := live.Stop(); err != nil {
		t.Fatal(err)
	}
	replay.mu.Lock()
	replay.preparing = true
	replay.mu.Unlock()
	if err := live.prepareEnvironment(prepare); err == nil || live.Status().Running {
		t.Fatal("maintenance began while replay was starting")
	}
}

func TestChildExitCancelsHealthPollingWithoutStop(t *testing.T) {
	svc, settings := parallelLiveFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// A short-lived analyzer can finish without anyone calling Stop. Its
	// health poller must never follow another process that reuses the port.
	cmd := exec.CommandContext(ctx, settings.FFmpegPath, "--version")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	sess := &liveSession{sourceKind: "file", cmd: cmd, cancel: cancel, done: make(chan struct{})}
	svc.core.replay.session = sess
	svc.core.replay.monitor(sess)
	if ctx.Err() == nil {
		t.Fatal("health polling context survived the child process")
	}
}

func TestLiveAndReplayProcessesRunIndependently(t *testing.T) {
	svc, settings := parallelLiveFixture(t)
	start := func(kind string) {
		t.Helper()
		if err := svc.StartLiveKind(kind); err != nil {
			t.Fatalf("start %s: %v", kind, err)
		}
	}
	wait := func(status func() LiveStatus, want string) LiveStatus {
		t.Helper()
		deadline := time.Now().Add(12 * time.Second)
		for {
			st := status()
			if st.State == want {
				return st
			}
			if st.State == liveError || time.Now().After(deadline) {
				t.Fatalf("waiting for %s, got %+v, live logs %v, replay logs %v",
					want, st, svc.LiveLogs(8), svc.core.replay.Logs(8))
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	checkBoth := func() (LiveStatus, LiveStatus) {
		t.Helper()
		live, replay := wait(svc.LiveStatus, liveRunning), wait(svc.ReplayStatus, liveRunning)
		obsURL := fmt.Sprintf("http://127.0.0.1:%d/", settings.Port)
		if !live.Running || live.Mode != "live" || live.Source != settings.Source || live.Port != settings.Port ||
			live.URL != obsURL || live.ReplayURL != "" || live.OBSClients != 1 || live.Health == nil || live.Health.Kills != 3 {
			t.Fatalf("incorrect live state %+v", live)
		}
		if !replay.Running || replay.Mode != "file" || replay.Source != settings.File || replay.Port == live.Port ||
			replay.URL != obsURL || replay.ReplayURL != fmt.Sprintf("http://127.0.0.1:%d/player", replay.Port) ||
			replay.OBSClients != 0 || replay.Health == nil || replay.Health.Kills != 8 ||
			replay.Health.BattleID == live.Health.BattleID || replay.LogPath == live.LogPath {
			t.Fatalf("incorrect replay state %+v", replay)
		}
		return live, replay
	}
	unchanged := func(before, after LiveStatus) {
		t.Helper()
		if !after.Running || after.State != liveRunning || before.Port != after.Port || after.Health == nil ||
			before.Health.BattleID != after.Health.BattleID || before.Health.Kills != after.Health.Kills {
			t.Fatalf("sibling was interrupted: %+v -> %+v", before, after)
		}
		// A status snapshot alone could still look healthy during the poll interval.
		conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", after.Port), time.Second)
		if err != nil {
			t.Fatal(err)
		}
		_ = conn.Close()
	}
	cleared := func(st LiveStatus) {
		t.Helper()
		if st.Running || st.Health != nil || st.ReplayURL != "" || st.OBSClients != 0 || st.Clients != 0 {
			t.Fatalf("stale server or HUD: %+v", st)
		}
	}
	crash := func(m *LiveManager) {
		t.Helper()
		m.mu.Lock()
		session := m.session
		m.mu.Unlock()
		if session == nil || session.cmd == nil || session.cmd.Process == nil {
			t.Fatal("no active fixture child")
		}
		if err := session.cmd.Process.Kill(); err != nil {
			t.Fatal(err)
		}
	}

	// Exercise overlapping preflight, installation and startup from cold state.
	started := make(chan error, 2)
	for _, kind := range []string{"file", "live"} {
		go func() { started <- svc.StartLiveKind(kind) }()
	}
	if first, second := <-started, <-started; first != nil || second != nil {
		t.Fatalf("concurrent startup: %v, %v", first, second)
	}
	live, first := checkBoth()

	// The file picker can return a path that disappeared while the dialog
	// was open. Keep both children intact until the replacement is usable.
	settings.File = filepath.Join(svc.core.dataDir, "next.mkv")
	if _, err := svc.SaveLiveSettings(settings); err != nil {
		t.Fatal(err)
	}
	if err := svc.replaceReplay(); err == nil {
		t.Fatal("accepted a missing replacement")
	}
	unchanged(first, svc.ReplayStatus())
	unchanged(live, svc.LiveStatus())
	if err := os.WriteFile(settings.File, []byte("second recording"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := svc.replaceReplay(); err != nil {
		t.Fatal(err)
	}
	_, next := checkBoth()
	if first.Health.BattleID == next.Health.BattleID {
		t.Fatal("file change kept the old analyzer")
	}
	unchanged(live, svc.LiveStatus())

	if err := svc.StopReplay(); err != nil {
		t.Fatal(err)
	}
	cleared(svc.ReplayStatus())
	unchanged(live, svc.LiveStatus())
	start("file")
	_, replay := checkBoth()
	unchanged(live, svc.LiveStatus())
	if err := svc.StopLive(); err != nil {
		t.Fatal(err)
	}
	cleared(svc.LiveStatus())
	unchanged(replay, svc.ReplayStatus())
	start("live")
	live, _ = checkBoth()
	unchanged(replay, svc.ReplayStatus())

	// A real child exiting outside Stop must only fail its own manager.
	svc.core.replay.mu.Lock()
	dir := svc.core.replay.session.remuxDir
	env := svc.core.replay.session.cmd.Env
	svc.core.replay.mu.Unlock()
	if dir == "" || !slices.Contains(env, "S3SI_REMUX_DIR="+dir) {
		t.Fatal("replay did not receive a private remux directory")
	}
	if err := os.WriteFile(filepath.Join(dir, "replay.mp4"), []byte("remux"), 0600); err != nil {
		t.Fatal(err)
	}
	crash(svc.core.replay)
	cleared(wait(svc.ReplayStatus, liveError))
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("replay cache survived process death: %v", err)
	}
	if _, err := os.Stat(settings.File); err != nil {
		t.Fatalf("source recording lost: %v", err)
	}
	unchanged(live, svc.LiveStatus())
	start("file")
	_, replay = checkBoth()
	crash(svc.core.live)
	cleared(wait(svc.LiveStatus, liveError))
	unchanged(replay, svc.ReplayStatus())
	start("live")
	checkBoth()
	if got := svc.LiveSettings(); got.Port != settings.Port || got.SourceKind != "live" || got.Source != settings.Source {
		t.Fatalf("saved live source changed: %+v", got)
	}
}
