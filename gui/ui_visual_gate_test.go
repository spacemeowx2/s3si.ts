package main

import (
	"bytes"
	"encoding/json"
	"image/png"
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

// nativeVisualGateTime is the fixed clock the FeatureMap screenshots freeze at,
// the same epoch the web renderer used, so a baseline and an after capture show
// the same relative times.
const nativeVisualGateTime = int64(1768000000000)

type nativeVisualScenario struct {
	ID      string `json:"id"`
	State   string `json:"state"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Feature string `json:"featureId"`
}

type nativeGateUpload struct {
	phase   string
	target  string
	current int
	total   int
	message string
}

var nativeGateUploads = map[string]nativeGateUpload{
	"upload:auth": {
		phase: uploadPhaseAuth, target: uploadTargetNintendo,
	},
	"upload:fetching": {
		phase: uploadPhaseFetching, target: uploadTargetSplatnet,
	},
	"upload:checking": {
		phase: uploadPhaseChecking, target: uploadTargetSplatnet,
	},
	"upload:exporting_file": {
		phase: uploadPhaseExportingFile, target: uploadTargetFile,
		current: 4, total: 12, message: "2026-01-10T00-00-00.json",
	},
	"upload:uploading_stat_ink": {
		phase: uploadPhaseUploadingStatInk, target: uploadTargetStatInk,
		current: 7, total: 12, message: "https://stat.ink/@inkling",
	},
	"upload:uploading_coop": {
		phase: uploadPhaseUploadingCoop, target: uploadTargetStatInk,
		current: 2, total: 4, message: "https://stat.ink/@inkling/salmon",
	},
}

// S3SI_VISUAL_GATE_ISOLATED marks a visual-gate capture run. The Go test
// always uses an empty resource root, and verify/ui-regression.ts sets this
// variable so any regression that reintroduces a local resource dependency is
// easy to spot in CI logs and tests.
const visualGateIsolatedEnv = "S3SI_VISUAL_GATE_ISOLATED"

func gateRuntimeView() RuntimeView {
	return RuntimeView{
		ShellVersion: "0.11.2", DenoVersion: "deno 2.9.8",
		Language: LanguageZhCN, LanguagePreference: "system",
		DataDir: "/Users/demo/.local/share/s3si",
	}
}

// isolateVisualGateResources pins the process-wide mygo resource root to an
// empty temp directory. Production code reads resources through
// Core.resourceRoot(), which the isolated gate Core also pins, so this is a
// second line of defence against any future direct mygo.App.Path call.
func isolateVisualGateResources(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	old, _ := mygo.App.Path(mygo.PathResources)
	mygo.App.SetPath(mygo.PathResources, dir)
	t.Cleanup(func() { mygo.App.SetPath(mygo.PathResources, old) })
	return dir
}

// isolatedVisualGateCore builds a gate Core that cannot see local
// gui/resources/live or gui/resources/bundle build output and never probes
// PATH or the user's installed runtime.
func isolatedVisualGateCore(t *testing.T) *Core {
	t.Helper()
	view := gateRuntimeView()
	return newTestCoreFromOptions(t, testCoreOptions{
		resourcesDir: t.TempDir(),
		runtimeView:  &view,
	})
}

// TestNativeVisualGate renders the FeatureMap visual scenarios with ui.Tester.
// verify/ui-regression.ts sets the environment variables, writes the scenario
// manifest, and compares the PNGs against a native baseline when the base ref
// has one. Every scenario runs against an empty resource root with a fixed
// runtime view, so local build artifacts can never change the baseline.
func TestNativeVisualGate(t *testing.T) {
	outDir := os.Getenv("S3SI_NATIVE_SHOT")
	manifest := os.Getenv("S3SI_NATIVE_GATE")
	if outDir == "" || manifest == "" {
		t.Skip("set S3SI_NATIVE_SHOT and S3SI_NATIVE_GATE to capture native screenshots")
	}
	raw, err := os.ReadFile(manifest)
	if err != nil {
		t.Fatal(err)
	}
	var scenarios []nativeVisualScenario
	if err := json.Unmarshal(raw, &scenarios); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatal(err)
	}
	isolateVisualGateResources(t)
	for _, scenario := range scenarios {
		t.Run(scenario.ID, func(t *testing.T) {
			c := isolatedVisualGateCore(t)
			tt := applyNativeGateScenario(t, c, scenario)
			path := filepath.Join(outDir, scenario.ID+".after.png")
			if err := writePNG(path, tt.Image()); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// applyNativeGateScenario populates c with the fixed state for one visual gate
// scenario and returns the rendered ui.Tester.
func applyNativeGateScenario(t *testing.T, c *Core, scenario nativeVisualScenario) *ui.Tester {
	t.Helper()
	c.ui.appInfo.Version = "0.11.2"
	c.ui.runtime.Set(gateRuntimeView())
	if scenario.State == "profile:empty" {
		// Render the initial view before seeding any profile or history.
		tt := ui.NewTester(c.ui.viewRoot, float32(scenario.Width), float32(scenario.Height))
		if !tt.HasText(T(c.ui.lang, "nav.emptyTitle", nil)) {
			t.Fatal("first launch did not show the empty profiles pane")
		}
		return tt
	}
	settings := defaultLiveSettings()
	c.ui.liveSettings.Set(&settings)
	profile := gateProfile()
	c.ui.profiles.Set([]ProfileView{profile})
	c.ui.selectProfileInitial(profile.ID)
	c.ui.dismissed[profile.ID] = true
	c.ui.now.Set(nativeVisualGateTime)
	history := syntheticHistory()
	for i := range history.Items {
		history.Items[i].PlayedAt = "2026-01-10T01:30:00Z"
	}
	c.ui.history.Set(history)
	c.ui.historyLoading.Set(false)
	info := LiveInfo{
		Platform: "darwin", Supported: true,
		DenoPath: "/usr/local/bin/deno", DenoVersion: "deno 2.9.8",
		FFmpegPath: "/usr/local/bin/ffmpeg", FFmpegVersion: "ffmpeg 6.0",
		ModelsReady: true, ModelsBytes: 24 << 20, ModelsTotal: 24 << 20,
		RuntimeRoot: "/tmp/runtime", ScriptVersion: "live-1",
		Port: 8765, PortAvailable: true,
	}
	baseHealth := &LiveHealth{
		Active: true, Status: "smooth", FramesTotal: 300,
		Kills: 4, Deaths: 2, AliveSelf: 3, AliveEnemy: 2,
		TeamKills: 12, TeamDeaths: 9, Scene: "battle",
		Context: "battle", HMM: "battle", BattleT: 120, Timer: 120,
		HasTimer: true, FPSActual: 10, TargetFPS: 10,
	}
	liveStatus := func() *LiveStatus {
		return &LiveStatus{
			State: liveRunning, Running: true, Port: 8765,
			SourceKind: "live", Source: "OBS Virtual Camera",
			UptimeSeconds: 120, Health: baseHealth,
		}
	}

	switch scenario.State {
	case "live:dashboard":
		settings.SourceKind = "live"
		settings.Source = "OBS Virtual Camera"
		c.ui.liveSettings.Set(&settings)
		c.ui.liveStatus.Set(liveStatus())
	case "live:setup":
		settings.SourceKind = "live"
		settings.Source = "OBS Virtual Camera"
		c.ui.liveSettings.Set(&settings)
		c.ui.liveStatus.Set(&LiveStatus{State: liveStopped, SourceKind: "live", Source: "OBS Virtual Camera"})
		info.FFmpegPath = ""
		info.FFmpegDownloadable = true
		info.FFmpegDownloadSize = 18_400_000
	case "live:entry":
		settings.Source = "OBS Virtual Camera"
		c.ui.liveSettings.Set(&settings)
		st := liveStatus()
		st.OBSClients = 1
		st.Health = &LiveHealth{Status: "smooth", EntryState: "waiting_timer", FramesTotal: 135, FPSActual: 10, TargetFPS: 10}
		c.ui.liveStatus.Set(st)
		hidden := defaultOverlayLayout()
		for _, m := range overlayModuleRefs(&hidden) {
			m.Visible = false
		}
		c.ui.liveEditor.layout.Set(hidden)
	case "live:replay":
		settings.SourceKind = "live"
		settings.Source = "OBS Virtual Camera"
		c.ui.liveStatus.Set(liveStatus())
		settings.File = "/Users/demo/Videos/battle_2026-01-10.mp4"
		settings.Loop = true
		c.ui.liveSettings.Set(&settings)
		c.ui.liveTab.Set(liveTabReplay)
		c.ui.replayStatus.Set(&LiveStatus{State: liveStopped, SourceKind: "file"})
	case "live:replay-running":
		settings.SourceKind = "file"
		settings.File = "/Users/demo/Videos/battle_2026-01-10.mp4"
		settings.Loop = true
		c.ui.liveSettings.Set(&settings)
		c.ui.liveTab.Set(liveTabReplay)
		status := liveStatus()
		status.SourceKind = "file"
		status.Source = settings.File
		status.Port = 18766
		status.ReplayURL = "http://127.0.0.1:18766/player?session=demo"
		c.ui.replayStatus.Set(status)
	case "live:language":
		// The Live guide renders the game-UI language picker from settings.
		settings.SourceKind = "live"
		settings.Source = "OBS Virtual Camera"
		c.ui.liveSettings.Set(&settings)
		c.ui.liveStatus.Set(liveStatus())
		c.ui.editLiveConf.Set(true)
	case "live:capture":
		status := liveStatus()
		status.Health = &LiveHealth{
			Active: true, Status: "dropping", Reason: "capture",
			CaptureDroppedFrames: 1546, CaptureDropsRecent: 42,
			FramesTotal: 300, FPSActual: 10, TargetFPS: 10,
			Kills: 4, Deaths: 2, AliveSelf: 3, AliveEnemy: 2,
			TeamKills: 12, TeamDeaths: 9, Scene: "battle",
			Context: "battle", HMM: "battle", BattleT: 120, Timer: 120, HasTimer: true,
		}
		c.ui.liveStatus.Set(status)
		info.FFmpegPath = ""
		info.FFmpegDownloadable = true
		info.FFmpegDownloadSize = 18_400_000
	case "live:waiting":
		status := liveStatus()
		status.Health = &LiveHealth{
			Active: true, Status: "waiting", FramesTotal: 0,
			FPSActual: 0, TargetFPS: 10,
		}
		c.ui.liveStatus.Set(status)
		info.FFmpegPath = ""
		info.FFmpegDownloadable = true
		info.FFmpegDownloadSize = 18_400_000
	case "live:lagging":
		status := liveStatus()
		status.Health = &LiveHealth{
			Active: true, Status: "lagging", Reason: "stall",
			LastFrameAgeMs: 2400, FPSActual: 4, TargetFPS: 10,
			Kills: 4, Deaths: 2, AliveSelf: 3, AliveEnemy: 2,
			TeamKills: 12, TeamDeaths: 9, Scene: "battle",
			Context: "battle", HMM: "battle", BattleT: 120, Timer: 120, HasTimer: true,
		}
		c.ui.liveStatus.Set(status)
		info.FFmpegPath = ""
		info.FFmpegDownloadable = true
		info.FFmpegDownloadSize = 18_400_000
	case "live:layout", "live:replay-layout":
		overlay, err := os.ReadFile(filepath.Join("..", "video-analyzer", "live_next", "overlay.html"))
		if err != nil {
			t.Fatal(err)
		}
		c.ui.overlayHTML = string(overlay)
		if scenario.State == "live:replay-layout" {
			c.ui.liveTab.Set(liveTabReplay)
			c.ui.replayEditor.expanded.Set(true)
		} else {
			c.ui.liveTab.Set(liveTabLayout)
			c.ui.liveEditor.expanded.Set(true)
			layout := defaultOverlayLayout()
			layout.ChartStyle = overlayChartStyleClassic
			c.ui.liveEditor.layout.Set(layout)
		}
		c.ui.liveStatus.Set(liveStatus())
	case "live:recent", "live:feedback":
		c.ui.liveStatus.Set(liveStatus())
		c.ui.liveTab.Set(liveTabMatches)
		c.ui.matches.Set(gateRecentMatches())
		c.ui.matchesLoading.Set(false)
		if scenario.State == "live:feedback" {
			match := gateRecentMatches()[0]
			c.ui.feedbackMatch.Set(&match)
		}
	case "support:dialog":
		// The send-logs dialog: live page behind it, empty note.
		c.ui.liveStatus.Set(liveStatus())
		c.ui.supportOpen.Set(true)
	case "settings:match-data", "settings:modal":
		c.ui.matchData.Set(MatchDataSettings{
			ExperienceProgramConsent: "accepted",
			RecordingDir:             "~/Videos/Splatoon",
		})
		c.ui.updateOpen.Set(true)
	case "profile:overview":
		c.ui.tab.Set(tabOverview)
	case "profile:battles":
		c.ui.history.Set(history)
		c.ui.historyLoading.Set(false)
		c.ui.tab.Set(tabBattles)
	case "consent:first-run":
		c.ui.experienceOpen.Set(true)
	case "history":
		c.ui.tab.Set(tabBattles)
	default:
		upload, ok := nativeGateUploads[scenario.State]
		if !ok {
			t.Fatalf("unknown visual gate state %q", scenario.State)
		}
		running := profile
		running.Running = true
		c.ui.profiles.Set([]ProfileView{running})
		percent := 0
		if upload.total > 0 {
			percent = upload.current * 100 / upload.total
		}
		c.ui.upload.Set(map[string]UploadProgress{
			profile.ID: {
				ProfileID: profile.ID,
				Phase:     upload.phase,
				Target:    upload.target,
				Current:   upload.current,
				Total:     upload.total,
				Percent:   percent,
				Message:   upload.message,
				Active:    true,
			},
		})
		c.ui.tab.Set(tabOverview)
	}
	c.ui.liveInfo.Set(&info)
	switch scenario.State {
	case "live:dashboard", "live:setup", "live:replay", "live:replay-running", "live:replay-layout",
		"live:recent", "live:feedback", "live:language", "live:capture",
		"live:entry", "live:waiting", "live:lagging", "live:layout", "support:dialog":
		c.ui.view.Set(viewLive)
	default:
		c.ui.view.Set(viewProfiles)
	}

	width, height := float32(scenario.Width), float32(scenario.Height)
	if width <= 0 {
		width = 1280
	}
	if height <= 0 {
		height = 860
	}
	tt := ui.NewTester(c.ui.viewRoot, width, height)
	switch scenario.State {
	case "live:replay-layout":
		if !tt.HasText("录像布局") || !tt.HasText("全部重置") || tt.HasText("在浏览器中编辑") {
			t.Fatalf("expected the dedicated replay layout editor: %q", tt.Texts())
		}
	case "live:recent":
		scrollTestLabelToTop(tt, "最近对局", ui.Point{X: 800, Y: 500}, 150)
	}
	return tt
}

func nativeGatePNG(t *testing.T, c *Core, scenario nativeVisualScenario) []byte {
	t.Helper()
	tt := applyNativeGateScenario(t, c, scenario)
	var buf bytes.Buffer
	if err := png.Encode(&buf, tt.Image()); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// TestVisualGateIsolationIgnoresWorkspaceResources proves the visual gate is
// hermetic even when a developer's workspace contains built gui/resources/live
// and gui/resources/bundle artifacts. The polluted resources match what the
// unisolated runtime would read (overlay HTML, live manifest/models, bundle),
// while the isolated gate Core must produce byte-identical screenshots to a
// clean empty resource directory and must not probe/install any runtime.
func TestVisualGateIsolationIgnoresWorkspaceResources(t *testing.T) {
	t.Setenv(visualGateIsolatedEnv, "1")

	polluted := t.TempDir()
	write := func(rel, body string) {
		t.Helper()
		path := filepath.Join(polluted, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	const overlayMarker = "<!-- local workspace overlay build artifact -->"
	write("live/video-analyzer/live_next/overlay.html", overlayMarker)
	write("live/manifest.json", `{"version":"local-dirty","files":{}}`)
	write("live/models.json", `[]`)
	write("bundle/s3si.js", `// local workspace uploader bundle`+"\n")
	write("bundle/login-daemon.js", `// local workspace login daemon`+"\n")
	write("bundle/manifest.json", `{"version":"0.6.2","files":{}}`)
	// A local fetched Deno binary would be picked up by an unisolated resolveDeno.
	write("bin/deno", "#!/bin/sh\necho 'deno 9.9.9'\n")
	_ = os.Chmod(filepath.Join(polluted, "bin", "deno"), 0o755)

	oldRes, _ := mygo.App.Path(mygo.PathResources)
	mygo.App.SetPath(mygo.PathResources, polluted)
	t.Cleanup(func() { mygo.App.SetPath(mygo.PathResources, oldRes) })
	t.Setenv("PATH", "")

	// Sanity check: the fixture really is visible to an unisolated Core.
	leakyView := gateRuntimeView()
	leaky := newTestCoreFromOptions(t, testCoreOptions{runtimeView: &leakyView})
	if leaky.ui.overlayHTML != overlayMarker {
		t.Fatalf("polluted resources fixture was not read by unisolated core: %q", leaky.ui.overlayHTML)
	}

	scenarios := []nativeVisualScenario{
		{ID: "gui.first-launch", State: "profile:empty", Width: 1120, Height: 760, Feature: "gui.profiles"},
		{ID: "gui.replay-layout", State: "live:replay-layout", Width: 1120, Height: 980, Feature: "gui.live-layout"},
		{ID: "gui.live-layout-chart", State: "live:layout", Width: 1280, Height: 860, Feature: "gui.live-layout"},
		{ID: "gui.live-recent", State: "live:recent", Width: 1280, Height: 860, Feature: "gui.live-workspace"},
		{ID: "gui.live-capture-drops", State: "live:capture", Width: 1280, Height: 860, Feature: "gui.live-workspace"},
		{ID: "gui.support-logs-dialog", State: "support:dialog", Width: 1280, Height: 860, Feature: "gui.support-logs"},
		{ID: "gui.settings-match-data", State: "settings:match-data", Width: 1280, Height: 860, Feature: "gui.settings"},
		{ID: "gui.experience-consent", State: "consent:first-run", Width: 1280, Height: 860, Feature: "gui.settings"},
	}
	for _, scenario := range scenarios {
		t.Run(scenario.ID, func(t *testing.T) {
			isolated := isolatedVisualGateCore(t)
			if isolated.ui.overlayHTML != "" {
				t.Fatalf("isolated gate read workspace overlay HTML: %q", isolated.ui.overlayHTML)
			}
			if html, err := isolated.live.OverlayHTML(); err == nil || html != "" {
				t.Fatalf("isolated OverlayHTML() read workspace resources: html=%q err=%v", html, err)
			}
			if isolated.ui.runtime.Peek().DataDir != "/Users/demo/.local/share/s3si" {
				t.Fatalf("runtime view was not injected: %+v", isolated.ui.runtime.Peek())
			}
			if _, err := os.Stat(filepath.Join(isolated.DataDir(), "runtime")); !os.IsNotExist(err) {
				t.Fatalf("isolated gate probed/installed a runtime under its data dir: %v", err)
			}
			got := nativeGatePNG(t, isolated, scenario)

			cleanGlobal := t.TempDir()
			oldForSub, _ := mygo.App.Path(mygo.PathResources)
			mygo.App.SetPath(mygo.PathResources, cleanGlobal)
			defer mygo.App.SetPath(mygo.PathResources, oldForSub)
			want := nativeGatePNG(t, isolatedVisualGateCore(t), scenario)
			if !bytes.Equal(got, want) {
				t.Fatal("isolated visual gate screenshot differs between polluted and empty workspace resources")
			}
		})
	}
}

func scrollTestLabelToTop(tt *ui.Tester, label string, point ui.Point, targetY float32) {
	for i := 0; i < 10; i++ {
		tt.Frame()
		rect, ok := tt.Find(label)
		if !ok {
			return
		}
		if rect.Y <= targetY {
			return
		}
		tt.Scroll(point, 0, rect.Y-targetY)
	}
}

func gateRecentMatches() []RecentMatch {
	truth := &MatchTruth{
		Stage: "Scorch Gorge", Rule: "Splat Zones", Weapon: "Splattershot",
		Result: "WIN", Kills: 14, Deaths: 4, Assists: 3,
	}
	return []RecentMatch{
		{
			SampleID: "sample-aligned", StartedAt: "2026-01-10T01:00:00Z",
			BattleID: 41, Recognized: MatchCounts{Kills: 12, Deaths: 4, Assists: 3},
			TeamKills: 17, TeamDeaths: 9, Telemetry: "sent", Truth: truth,
			Diffs: []MatchFieldDiff{
				{Field: "kills", Local: 12, Truth: 14, Delta: -2},
				{Field: "deaths", Local: 4, Truth: 4, Match: true},
				{Field: "assists", Local: 3, Truth: 3, Match: true},
			},
		},
		{
			SampleID: "sample-exact", StartedAt: "2026-01-10T00:40:00Z",
			BattleID: 40, Recognized: MatchCounts{Kills: 7, Deaths: 6, Assists: 1},
			TeamKills: 11, TeamDeaths: 12, Telemetry: "exact",
			Truth: &MatchTruth{
				Stage: "Museum d'Alfonsino", Rule: "Tower Control",
				Weapon: "Splash-o-matic", Result: "LOSE", Kills: 7, Deaths: 6, Assists: 1,
			},
			Diffs: []MatchFieldDiff{
				{Field: "kills", Local: 7, Truth: 7, Match: true},
				{Field: "deaths", Local: 6, Truth: 6, Match: true},
				{Field: "assists", Local: 1, Truth: 1, Match: true},
			},
		},
		{
			SampleID: "sample-pending", StartedAt: "2026-01-10T00:20:00Z",
			BattleID: 39, Recognized: MatchCounts{Kills: 9, Deaths: 2, Assists: 4},
			TeamKills: 20, TeamDeaths: 5, Telemetry: "pending",
		},
	}
}

func gateProfile() ProfileView {
	return ProfileView{
		ID: "prof-main", Name: "Main Inkling", Enabled: true,
		IntervalMinutes: 30, Exporters: []string{"stat.ink", "file"},
		HasSessionToken: true, HasGToken: true, NxapiConsent: true,
		LastRunAt: "2026-01-10T01:55:00Z", LastSuccessAt: "2026-01-10T01:55:00Z",
		NextRunAt: "2026-01-10T02:25:00Z", LastUploaded: 12,
		ProfileSizeLabel: "128 KB",
	}
}
