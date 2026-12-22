package main

import (
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
)

type testCoreOptions struct {
	resourcesDir string
	runtimeView  *RuntimeView
}

// testCore builds the smallest Core the native view needs: temp folders, one
// profile, and the managers, without the app loop or a real runtime.
func testCore(t *testing.T) *Core {
	t.Helper()
	return newTestCoreFromOptions(t, testCoreOptions{})
}

func newTestCoreFromOptions(t *testing.T, opts testCoreOptions) *Core {
	t.Helper()
	dir := t.TempDir()
	c := &Core{
		dataDir:      dir,
		resourcesDir: opts.resourcesDir,
		profiles:     map[string]*Profile{},
		settings: Settings{
			LoginMode: LoginModeExternal,
			Language:  LanguageZhCN,
		},
		stopCh: make(chan struct{}),
	}
	if opts.runtimeView != nil {
		view := *opts.runtimeView
		c.runtimeOverride = func() RuntimeView { return view }
	}
	c.logs = NewLogStore()
	c.runtime = NewRuntimeManager(c)
	c.runner = NewRunner(c)
	c.login = NewLoginFlow(c)
	c.live = NewLiveManager(c)
	c.replay = newReplayManager(c)
	c.ui = NewAppUI(c, &Service{core: c})
	c.SetUISink(c.ui.Receive)
	return c
}

func TestNativeProfilesViewRenders(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	c.ui.history.Set(syntheticHistory())
	c.ui.historyLoading.Set(false)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 760)
	if !tt.HasText("账号") {
		t.Fatal("accounts heading is missing")
	}
	if !tt.HasText("实时工具") {
		t.Fatal("live tools section label is missing")
	}
	if !tt.HasText("Ada") {
		t.Fatal("profile name is missing")
	}
	if !tt.HasText("新建 Profile") {
		t.Fatal("new profile button is missing")
	}
}

func TestNativeEmptyStateCentersInMainPane(t *testing.T) {
	for _, size := range []struct{ width, height float32 }{{880, 600}, {1120, 760}, {1440, 900}} {
		t.Run(fmt.Sprintf("%.0fx%.0f", size.width, size.height), func(t *testing.T) {
			c := testCore(t)
			tt := ui.NewTester(c.ui.viewRoot, size.width, size.height)
			nodes := tt.AccessAll()
			bounds := func(role ui.AccessRole, key string) ui.Rect {
				t.Helper()
				name := T(c.ui.lang, key, nil)
				for _, n := range nodes {
					r := n.Bounds
					// The sidebar also has a New Profile button.
					if n.Role != role || n.Name != name || r.Center().X < sidebarWidth {
						continue
					}
					if n.Offscreen || r.Empty() || r.X < sidebarWidth || r.X+r.W > size.width ||
						r.Y < 0 || r.Y+r.H > size.height {
						t.Errorf("%s outside main pane: %+v", key, r)
					}
					return r
				}
				t.Fatalf("missing %s in main pane", key)
				return ui.Rect{}
			}
			checkCenter := func(label string, x float32) {
				t.Helper()
				want := (sidebarWidth + size.width) / 2
				if delta := x - want; delta < -2 || delta > 2 {
					t.Errorf("%s center = %.1f, want %.1f", label, x, want)
				}
			}
			checkCenter("title", bounds(ui.RoleText, "nav.emptyTitle").Center().X)
			checkCenter("hint", bounds(ui.RoleText, "nav.emptyHint").Center().X)
			create := bounds(ui.RoleButton, "nav.newProfile")
			load := bounds(ui.RoleButton, "nav.importConfig")
			checkCenter("actions", (create.X+load.X+load.W)/2)
			tt.ClickAt(create.Center())
			if !tt.HasText(T(c.ui.lang, "modal.createHint", nil)) {
				t.Fatal("main pane New Profile button did not open the dialog")
			}
		})
	}
}

func TestNativeLiveViewRenders(t *testing.T) {
	c := testCore(t)
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 760)
	if !tt.HasText("实时识别") && !tt.HasText("实时识别 与 OBS") {
		// the page itself must have its start control even if the settings
		// are still loading
		if !tt.HasText("开始") {
			t.Fatal("live page did not render")
		}
	}
}

// TestNativeRenderScreenshot writes a PNG so a reviewer can look at the
// window without running the app.
func syntheticHistory() *HistoryView {
	now := time.Now().UTC().Format(time.RFC3339)
	ratio := 0.5245
	score := 100
	return &HistoryView{
		Total: 3,
		Items: []BattleRecord{
			{
				ID: "a", Kind: "VS", PlayedAt: now, Mode: "BANKARA",
				Rule: "Splat Zones", Stage: "Scorch Gorge", Result: "WIN",
				Duration: 185, Kills: 9, Deaths: 3, Assists: 2, Specials: 4,
				Weapon: "Splattershot", WeaponID: "", Awards: []string{"Splatfest"},
				MyTeam: BattleTeam{Judgement: "WIN", PaintRatio: &ratio, Players: []BattlePlayer{
					{Name: "Ada", IsMyself: true, Weapon: "Splattershot", Kills: 9, Deaths: 3, Assists: 2, Specials: 4, Paint: 980},
				}},
				OtherTeams: []BattleTeam{{Judgement: "LOSE", PaintRatio: &ratio, Players: []BattlePlayer{
					{Name: "Rival", Weapon: "Splat Roller", Kills: 4, Deaths: 6, Paint: 720},
				}}},
			},
			{ID: "b", Kind: "VS", PlayedAt: now, Mode: "X_MATCH", Rule: "Tower Control",
				Stage: "Museum d'Alfonsino", Result: "LOSE", Duration: 210, Kills: 4, Deaths: 7,
				Weapon: "Splash-o-matic", MyTeam: BattleTeam{Judgement: "LOSE", Score: &score}},
			{ID: "c", Kind: "COOP", PlayedAt: now, Mode: "REGULAR", Result: "CLEARED",
				Cleared: true, GoldenEggs: 42, PowerEggs: 1200, Grade: "Eggsecutive VP",
				Boss: "Horrorboros", Waves: 3, MyTeam: BattleTeam{},
				Members: []CoopMember{{Name: "Ada", Weapon: "Splattershot", GoldenEggs: 18, PowerEggs: 500, Rescues: 2, Defeated: 30}}},
		},
	}
}

func TestNativeHistoryRowsAndDetail(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	c.ui.history.Set(syntheticHistory())
	c.ui.historyLoading.Set(false)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if err := tt.Click("战绩"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText("真格区域") && !tt.HasText("真格塔楼") {
		t.Fatalf("battle rows missing: %q", tt.Texts())
	}
	if err := tt.Click("真格区域"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText("击杀") || !tt.HasText("斯普拉射击枪") {
		t.Fatalf("battle detail missing: %q", tt.Texts())
	}
}

func TestNativeRenderScreenshot(t *testing.T) {
	if os.Getenv("S3SI_NATIVE_SHOT") == "" {
		t.Skip("set S3SI_NATIVE_SHOT=dir to write screenshots")
	}
	dir := os.Getenv("S3SI_NATIVE_SHOT")
	c := testCore(t)
	empty := ui.NewTester(c.ui.viewRoot, 1120, 760)
	if err := writePNG(filepath.Join(dir, "empty.png"), empty.Image()); err != nil {
		t.Fatal(err)
	}
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	c.ui.history.Set(syntheticHistory())
	c.ui.historyLoading.Set(false)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 760)
	if err := writePNG(filepath.Join(dir, "profiles.png"), tt.Image()); err != nil {
		t.Fatal(err)
	}
	tall := ui.NewTester(c.ui.viewRoot, 1120, 1100)
	if err := writePNG(filepath.Join(dir, "profiles-tall.png"), tall.Image()); err != nil {
		t.Fatal(err)
	}
	dark := ui.NewTester(c.ui.viewRoot, 1120, 760)
	dark.SetDark(true)
	dark.Frame()
	if err := writePNG(filepath.Join(dir, "profiles-dark.png"), dark.Image()); err != nil {
		t.Fatal(err)
	}
	if p, ok := c.ui.selectedProfile(); ok {
		c.ui.dismissQuickSetup(p.ID)
	}
	console := ui.NewTester(c.ui.viewRoot, 1120, 760)
	if err := writePNG(filepath.Join(dir, "console.png"), console.Image()); err != nil {
		t.Fatal(err)
	}
	views := c.ui.profiles.Peek()
	views[0].Running = true
	c.ui.profiles.Set(views)
	c.ui.upload.Set(map[string]UploadProgress{
		views[0].ID: {
			ProfileID: views[0].ID, Phase: uploadPhaseUploadingStatInk,
			Target: uploadTargetStatInk, Current: 12, Total: 40, Percent: 30, Active: true,
		},
	})
	upload := ui.NewTester(c.ui.viewRoot, 1120, 760)
	if err := writePNG(filepath.Join(dir, "console-upload.png"), upload.Image()); err != nil {
		t.Fatal(err)
	}
	views[0].Running = false
	c.ui.profiles.Set(views)
	c.ui.upload.Set(map[string]UploadProgress{})
	settings := defaultLiveSettings()
	c.ui.liveSettings.Set(&settings)
	info := LiveInfo{
		Platform: "darwin", Supported: true, DenoPath: "/usr/local/bin/deno",
		DenoVersion: "deno 2.9.8", FFmpegPath: "/usr/local/bin/ffmpeg",
		FFmpegVersion: "ffmpeg 6.0", ModelsReady: true, ModelsBytes: 24 << 20,
		ModelsTotal: 24 << 20, RuntimeRoot: "/tmp/runtime", ScriptVersion: "live-1",
		Port: 8765, PortAvailable: true,
	}
	c.ui.liveInfo.Set(&info)
	c.ui.overlayHTML = "<html><body>overlay</body></html>"
	c.ui.view.Set(viewLive)
	tt2 := ui.NewTester(c.ui.viewRoot, 1120, 760)
	if err := writePNG(filepath.Join(dir, "live.png"), tt2.Image()); err != nil {
		t.Fatal(err)
	}
	liveTall := ui.NewTester(c.ui.viewRoot, 1120, 1100)
	if err := writePNG(filepath.Join(dir, "live-tall.png"), liveTall.Image()); err != nil {
		t.Fatal(err)
	}
	lanSettings := defaultLiveSettings()
	lanSettings.LanCompanion = true
	lanSettings.LanIP = "192.168.1.23"
	lanSettings.LanToken = "ABCD2345"
	c.ui.liveSettings.Set(&lanSettings)
	info.LanIPs = []string{"192.168.1.23", "10.0.0.5"}
	c.ui.liveInfo.Set(&info)
	c.ui.liveStatus.Set(&LiveStatus{
		State: liveRunning, Running: true, Port: 8765, CompanionActive: true,
	})
	lanTall := ui.NewTester(c.ui.viewRoot, 1120, 1400)
	if err := writePNG(filepath.Join(dir, "live-lan.png"), lanTall.Image()); err != nil {
		t.Fatal(err)
	}
	c.ui.liveSettings.Set(&settings)
	c.ui.liveStatus.Set(&LiveStatus{State: liveStopped})

	c.ui.view.Set(viewProfiles)
	tt3 := ui.NewTester(c.ui.viewRoot, 1120, 760)
	if err := tt3.Click("设置"); err != nil {
		t.Fatal(err)
	}
	if err := writePNG(filepath.Join(dir, "settings.png"), tt3.Image()); err != nil {
		t.Fatal(err)
	}
	c.ui.history.Set(syntheticHistory())
	c.ui.historyLoading.Set(false)
	if err := tt3.Click("战绩"); err != nil {
		t.Fatal(err)
	}
	tt3.Frame()
	if err := writePNG(filepath.Join(dir, "battles.png"), tt3.Image()); err != nil {
		t.Fatal(err)
	}
	if err := tt3.Click("概览"); err != nil {
		t.Fatal(err)
	}
	if p, ok := c.ui.selectedProfile(); ok {
		c.ui.openDiagnostics(p.ID)
	}
	tt3.Frame()
	if err := writePNG(filepath.Join(dir, "diagnostics.png"), tt3.Image()); err != nil {
		t.Fatal(err)
	}
	c.ui.diagnosticsOpen.Set(false)
	c.ui.shortcutsOpen.Set(true)
	tt3.Frame()
	if err := writePNG(filepath.Join(dir, "shortcuts.png"), tt3.Image()); err != nil {
		t.Fatal(err)
	}
	c.ui.shortcutsOpen.Set(false)
	if err := tt3.Click("设置与更新"); err != nil {
		t.Fatal(err)
	}
	if err := writePNG(filepath.Join(dir, "update.png"), tt3.Image()); err != nil {
		t.Fatal(err)
	}
	c.ui.updateOpen.Set(false)
	tt3.Frame()

	c.ui.createOpen.Set(true)
	tt3.Frame()
	if err := writePNG(filepath.Join(dir, "create.png"), tt3.Image()); err != nil {
		t.Fatal(err)
	}
	c.ui.createOpen.Set(false)

	if profile, ok := c.ui.selectedProfile(); ok {
		c.ui.consentFor = &profile
		c.ui.consentOpen.Set(true)
		tt3.Frame()
		if err := writePNG(filepath.Join(dir, "consent.png"), tt3.Image()); err != nil {
			t.Fatal(err)
		}
		c.ui.consentOpen.Set(false)

		c.ui.loginFor = profile.ID
		c.ui.loginState.Set(&LoginUpdate{
			ProfileID: profile.ID,
			State:     "waiting",
			Message:   "等待登录",
			Mode:      LoginModeExternal,
		})
		c.ui.loginOpen.Set(true)
		tt3.Frame()
		if err := writePNG(filepath.Join(dir, "login.png"), tt3.Image()); err != nil {
			t.Fatal(err)
		}
		c.ui.loginOpen.Set(false)

		c.ui.deleteFor = &profile
		c.ui.deleteOpen.Set(true)
		tt3.Frame()
		if err := writePNG(filepath.Join(dir, "delete.png"), tt3.Image()); err != nil {
			t.Fatal(err)
		}
		c.ui.deleteOpen.Set(false)
	}
}

func writePNG(path string, img image.Image) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return png.Encode(f, img)
}

func TestNativeProfileStatusUpdates(t *testing.T) {
	c := testCore(t)
	profile, err := c.CreateProfile("Ada")
	if err != nil {
		t.Fatal(err)
	}
	c.ui.dismissQuickSetup(profile.ID)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 760)
	if !tt.HasText("尚未登录") {
		t.Fatalf("status console missing: %q", tt.Texts())
	}
	if err := c.SetEnabled(profile.ID, false); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if !tt.HasText("已暂停") {
		t.Fatalf("paused status did not update: %q", tt.Texts())
	}
}

func TestNativeTabsAndDialogs(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	c.ui.history.Set(syntheticHistory())
	c.ui.historyLoading.Set(false)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 760)

	if err := tt.Click("新建 Profile"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText("创建") {
		t.Fatalf("create dialog did not open: %q", tt.Texts())
	}
	if err := tt.Click("取消"); err != nil {
		t.Fatal(err)
	}

	if err := tt.Click("设置"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText("上传间隔") {
		t.Fatalf("settings tab did not render: %q", tt.Texts())
	}

	if err := tt.Click("战绩"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText("来自本机导出的对战文件") {
		t.Fatalf("battles tab did not render: %q", tt.Texts())
	}

	if err := tt.Click("更多"); err != nil {
		t.Fatal(err)
	}
	menu := tt.Menu()
	found := false
	for _, item := range menu {
		if item == "诊断与日志" {
			found = true
		}
	}
	if !found {
		t.Fatalf("profile menu missing diagnostics: %v", menu)
	}
	tt.CloseMenu()
	tt.Frame()

	if err := tt.Click("实时识别"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText("启动") {
		t.Fatalf("live page did not render: %q", tt.Texts())
	}
}

func TestNativeUpdateDialog(t *testing.T) {
	c := testCore(t)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 760)
	if err := tt.Click("设置与更新"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText("设置与更新") {
		t.Fatalf("update dialog did not open: %q", tt.Texts())
	}
	if !tt.HasText("GUI 版本") || !tt.HasText("检查 GUI 更新") {
		t.Fatalf("update controls missing: %q", tt.Texts())
	}
	for _, gone := range []string{"s3si.ts 更新", "有更新", "立即更新"} {
		if tt.HasText(gone) {
			t.Fatalf("kernel self-update UI leaked %q: %q", gone, tt.Texts())
		}
	}
}

// TestNativeViewFuzz drives the views through a deterministic mix of tab
// switches, dialogs, viewport sizes and themes. It replaces the old Chromium
// property fuzzer: the point is that no sequence of ordinary UI actions
// panics, leaks a raw key or leaves the window without its workspace.
func TestNativeViewFuzz(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	c.ui.history.Set(syntheticHistory())
	c.ui.historyLoading.Set(false)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 760)
	rng := rand.New(rand.NewSource(7))
	widths := []float32{880, 960, 1120, 1280}
	heights := []float32{600, 700, 760, 820}
	for step := 0; step < 200; step++ {
		switch rng.Intn(10) {
		case 0:
			_ = tt.Click("设置")
		case 1:
			_ = tt.Click("日志")
		case 2:
			_ = tt.Click("概览")
		case 3:
			_ = tt.Click("实时识别")
		case 4:
			_ = tt.Click("Ada")
		case 5:
			_ = tt.Click("新建 Profile")
			tt.Key(0, ui.KeyEscape)
		case 6:
			_ = tt.Click("设置与更新")
			tt.Key(0, ui.KeyEscape)
		case 7:
			tt.Resize(widths[rng.Intn(len(widths))], heights[rng.Intn(len(heights))])
		case 8:
			tt.SetDark(rng.Intn(2) == 0)
		case 9:
			tt.Advance(120 * time.Millisecond)
		}
		if !tt.HasText("账号") {
			t.Fatalf("step %d: sidebar disappeared: %q", step, tt.Texts())
		}
	}
}

func TestNativeQuickSetupDismissPersists(t *testing.T) {
	c := testCore(t)
	profile, err := c.CreateProfile("Ada")
	if err != nil {
		t.Fatal(err)
	}
	tt := ui.NewTester(c.ui.viewRoot, 1120, 760)
	if !tt.HasText("快速开始（3 步）") {
		t.Fatalf("quick setup missing: %q", tt.Texts())
	}
	if err := tt.Click("跳过指引"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if tt.HasText("快速开始（3 步）") {
		t.Fatal("quick setup did not close")
	}
	data, err := os.ReadFile(c.ui.uiStatePath())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), profile.ID) {
		t.Fatalf("dismissed profile not saved: %s", data)
	}
	again := NewAppUI(c, &Service{core: c})
	if !again.dismissed[profile.ID] {
		t.Fatal("dismissal did not load from disk")
	}
}

func TestNativeShortcutsWithoutPalette(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	tt := ui.NewTester(c.ui.viewRoot, 1120, 760)
	if tt.HasText("命令") {
		t.Fatalf("command palette button should be removed: %q", tt.Texts())
	}
	tt.Key(ui.Shift, ui.KeySlash)
	tt.Frame()
	if !tt.HasText("键盘快捷键") {
		t.Fatalf("shortcut sheet missing: %q", tt.Texts())
	}
	if tt.HasText("打开命令面板") {
		t.Fatalf("palette shortcut row should be removed: %q", tt.Texts())
	}
}

func TestNativeReplayCardShowsOnlyWhileRunning(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	settings := defaultLiveSettings()
	settings.SourceKind = "file"
	settings.File = "/tmp/battle.mp4"
	c.ui.liveSettings.Set(&settings)
	info := LiveInfo{
		Platform: "darwin", Supported: true, FFmpegPath: "/usr/local/bin/ffmpeg",
		DenoPath: "/usr/local/bin/deno", ScriptVersion: "live-1", PortAvailable: true,
	}
	c.ui.liveInfo.Set(&info)
	status := LiveStatus{
		State: liveRunning, Running: true, SourceKind: "file",
		ReplayURL: "http://127.0.0.1:8765/player", Port: 8765, UptimeSeconds: 5,
	}
	c.ui.replayStatus.Set(&status)
	c.ui.liveTab.Set(liveTabReplay)
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if !tt.HasText("录像回放分析") || !tt.HasText("在浏览器中打开播放器") {
		t.Fatalf("replay tab missing: %q", tt.Texts())
	}
	status.State = liveStopped
	status.Running = false
	c.ui.replayStatus.Set(&status)
	tt.Frame()
	if tt.HasText("在浏览器中打开播放器") {
		t.Fatalf("replay player did not hide after stop: %q", tt.Texts())
	}
}

func TestNativeUploadProgressShowsPhaseAndCount(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	views := c.ui.profiles.Peek()
	views[0].Running = true
	c.ui.profiles.Set(views)
	c.ui.dismissed[views[0].ID] = true
	c.ui.dismissVersion.Set(c.ui.dismissVersion.Peek() + 1)
	c.ui.upload.Set(map[string]UploadProgress{
		views[0].ID: {
			ProfileID: views[0].ID, Phase: uploadPhaseUploadingStatInk,
			Target: uploadTargetStatInk, Current: 1, Total: 5, Percent: 20, Active: true,
		},
	})
	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if !tt.HasText("正在上传对战到 stat.ink") {
		t.Fatalf("upload headline missing: %q", tt.Texts())
	}
	if !tt.HasText("第 1 / 5 场（20%）") {
		t.Fatalf("upload counter missing: %q", tt.Texts())
	}
	if !tt.HasText("1/5") {
		t.Fatalf("sidebar upload counter missing: %q", tt.Texts())
	}
}

func TestNativeLanCompanionCard(t *testing.T) {
	c := testCore(t)
	settings := defaultLiveSettings()
	settings.LanCompanion = true
	settings.LanIP = "192.168.1.23"
	settings.LanToken = "ABCD2345"
	c.ui.liveSettings.Set(&settings)
	info := LiveInfo{LanIPs: []string{"192.168.1.23"}}
	c.ui.liveInfo.Set(&info)
	status := LiveStatus{
		State: liveRunning, Running: true, Port: 8765, CompanionActive: true,
	}
	c.ui.liveStatus.Set(&status)
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 1400)
	if !tt.HasText("局域网副屏") {
		t.Fatalf("LAN card missing: %q", tt.Texts())
	}
	if !tt.HasText("http://192.168.1.23:8765/companion?t=ABCD2345") {
		t.Fatalf("companion URL missing: %q", tt.Texts())
	}
	if !tt.HasText("扫码打开副屏") {
		t.Fatalf("QR caption missing: %q", tt.Texts())
	}
}

func TestNativeLanCompanionRestartHintInBothDirections(t *testing.T) {
	c := testCore(t)
	settings := defaultLiveSettings()
	// Turning off while the running session still serves the companion used
	// to hit the disabled-card early return and hide the restart hint.
	settings.LanCompanion = false
	settings.LanIP = "192.168.1.23"
	settings.LanToken = "ABCD2345"
	c.ui.liveSettings.Set(&settings)
	c.ui.liveInfo.Set(&LiveInfo{LanIPs: []string{"192.168.1.23"}})
	c.ui.liveStatus.Set(&LiveStatus{
		State: liveRunning, Running: true, SourceKind: "live",
		Port: 8765, CompanionActive: true,
	})
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 1400)
	if !tt.HasText("更改局域网副屏设置需重启直播后生效") {
		t.Fatalf("restart hint missing while turning companion off: %q", tt.Texts())
	}

	// Enabling while the running session never bound --lan must warn too.
	settings.LanCompanion = true
	c.ui.liveSettings.Set(&settings)
	c.ui.liveStatus.Set(&LiveStatus{
		State: liveRunning, Running: true, SourceKind: "live",
		Port: 8765, CompanionActive: false,
	})
	tt.Frame()
	if !tt.HasText("更改局域网副屏设置需重启直播后生效") {
		t.Fatalf("restart hint missing while turning companion on: %q", tt.Texts())
	}

	// A file replay session is not live capture: no restart hint there.
	c.ui.liveStatus.Set(&LiveStatus{
		State: liveRunning, Running: true, SourceKind: "file",
		Port: 8765, CompanionActive: false,
	})
	tt.Frame()
	if tt.HasText("更改局域网副屏设置需重启直播后生效") {
		t.Fatalf("restart hint shown for file replay: %q", tt.Texts())
	}
}

func TestNativeLayoutLingerControlAndDefaults(t *testing.T) {
	if got := defaultOverlayLayout().PostMatchLingerSec; got != overlayDefaultPostMatchLingerSec {
		t.Fatalf("default linger = %d, want %d", got, overlayDefaultPostMatchLingerSec)
	}
	c := testCore(t)
	settings := defaultLiveSettings()
	c.ui.liveSettings.Set(&settings)
	info := LiveInfo{Platform: "darwin", Supported: true}
	c.ui.liveInfo.Set(&info)
	c.ui.overlayHTML = "<html></html>"
	layout := defaultOverlayLayout()
	layout.PostMatchLingerSec = 22
	c.ui.liveEditor.layout.Set(layout)
	c.ui.liveEditor.expanded.Set(true)
	c.ui.liveTab.Set(liveTabLayout)
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 1200)
	if !tt.HasText("对局结束后保留") {
		t.Fatalf("linger control missing: %q", tt.Texts())
	}
	if !tt.HasText("结算后继续显示本局面板的秒数；0 表示立即收起") {
		t.Fatalf("linger hint missing: %q", tt.Texts())
	}
}

func waitForLayout(t *testing.T, c *Core, want func(OverlayLayout) bool) OverlayLayout {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		got := c.live.Layout()
		if want(got) {
			return got
		}
		if time.Now().After(deadline) {
			t.Fatalf("overlay-layout.json not persisted in time: %+v", got)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestNativeLayoutCompactAndResetKeepModulesVisible(t *testing.T) {
	c := testCore(t)
	settings := defaultLiveSettings()
	c.ui.liveSettings.Set(&settings)
	info := LiveInfo{Platform: "darwin", Supported: true}
	c.ui.liveInfo.Set(&info)
	c.ui.overlayHTML = "<html></html>"
	c.ui.liveTab.Set(liveTabLayout)
	c.ui.liveEditor.expanded.Set(true)
	c.ui.view.Set(viewLive)

	custom := defaultOverlayLayout()
	custom.PostMatchLingerSec = 27
	custom.ChartStyle = overlayChartStyleClassic
	custom.Modules.Score = OverlayModuleLayout{X: 40, Y: -15, Scale: 1.4, Visible: false}
	custom.Modules.Team = OverlayModuleLayout{X: 8, Scale: 1.2, Visible: false}
	custom.Modules.Victims.Visible = false
	custom.Modules.Chart.Visible = false
	custom.Modules.Multi.Visible = false
	c.ui.liveEditor.layout.Set(custom)

	tt := ui.NewTester(c.ui.viewRoot, 1120, 1600)
	if err := tt.Click("紧凑模式"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	compact := c.ui.liveEditor.layout.Peek()
	if !compact.Modules.Score.Visible || compact.Modules.Score.Scale != 0.9 ||
		compact.Modules.Score.X != 0 || compact.Modules.Score.Y != 0 {
		t.Fatalf("compact score = %+v, want visible scale 0.9 at origin", compact.Modules.Score)
	}
	if !compact.Modules.Team.Visible || compact.Modules.Team.Scale != 0.9 {
		t.Fatalf("compact team = %+v, want visible scale 0.9", compact.Modules.Team)
	}
	if !compact.Modules.Victims.Visible || compact.Modules.Victims.Scale != 0.85 {
		t.Fatalf("compact victims = %+v, want visible scale 0.85", compact.Modules.Victims)
	}
	if !compact.Modules.Multi.Visible || compact.Modules.Multi.Scale != 1 {
		t.Fatalf("compact multi = %+v, want visible scale 1", compact.Modules.Multi)
	}
	if compact.Modules.Chart.Visible {
		t.Fatalf("compact chart = %+v, want hidden", compact.Modules.Chart)
	}
	if compact.PostMatchLingerSec != 27 || compact.ChartStyle != overlayChartStyleClassic {
		t.Fatalf("compact dropped preferences: linger=%d style=%q", compact.PostMatchLingerSec, compact.ChartStyle)
	}
	for _, label := range []string{"K/D 计数", "队伍状态", "击倒列表", "连杀提示"} {
		if !tt.Checked(label) {
			t.Fatalf("compact unchecked %q", label)
		}
	}
	if tt.Checked("K/D 曲线") {
		t.Fatal("compact left the chart checkbox checked")
	}
	waitForLayout(t, c, func(got OverlayLayout) bool {
		return got.Modules.Score.Visible && got.Modules.Score.Scale == 0.9 &&
			got.Modules.Multi.Visible && !got.Modules.Chart.Visible &&
			got.PostMatchLingerSec == 27 && got.ChartStyle == overlayChartStyleClassic
	})

	if err := tt.Click("全部重置"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	reset := c.ui.liveEditor.layout.Peek()
	for name, mod := range map[string]OverlayModuleLayout{
		"score":   reset.Modules.Score,
		"team":    reset.Modules.Team,
		"victims": reset.Modules.Victims,
		"chart":   reset.Modules.Chart,
		"multi":   reset.Modules.Multi,
	} {
		if !mod.Visible || mod.X != 0 || mod.Y != 0 || mod.Scale != 1 {
			t.Fatalf("reset %s = %+v, want visible at 0,0 scale 1", name, mod)
		}
	}
	if reset.PostMatchLingerSec != overlayDefaultPostMatchLingerSec ||
		reset.ChartStyle != overlayDefaultChartStyle {
		t.Fatalf("reset defaults = linger %d style %q", reset.PostMatchLingerSec, reset.ChartStyle)
	}
	for _, label := range []string{"K/D 计数", "队伍状态", "击倒列表", "K/D 曲线", "连杀提示"} {
		if !tt.Checked(label) {
			t.Fatalf("reset unchecked %q", label)
		}
	}
	waitForLayout(t, c, func(got OverlayLayout) bool {
		return got.Modules.Score.Visible && got.Modules.Team.Visible &&
			got.Modules.Victims.Visible && got.Modules.Chart.Visible &&
			got.Modules.Multi.Visible &&
			got.PostMatchLingerSec == overlayDefaultPostMatchLingerSec &&
			got.ChartStyle == overlayDefaultChartStyle
	})
}

func TestNativeSettingsCloseActionSelector(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	c.ui.updateOpen.Set(true)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if !tt.HasText("关闭主窗口时") {
		t.Fatalf("close action section missing: %q", tt.Texts())
	}
	if !tt.HasText("最小化到托盘") {
		t.Fatalf("default close action choice missing: %q", tt.Texts())
	}
}

func TestNativeProfileSettingsProgressiveDisclosure(t *testing.T) {
	c := testCore(t)
	p := gateProfile()
	p.Exporters = []string{"file"}
	p.StatInkApiKey = ""
	p.SplashcatApiKey = ""
	c.ui.profiles.Set([]ProfileView{p})
	c.ui.selectProfileInitial(p.ID)
	c.ui.selected.Set(p.ID)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if err := tt.Click("设置"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText("导出目标") || !tt.HasText("本地文件") {
		t.Fatalf("export targets missing: %q", tt.Texts())
	}
	if tt.Checked("stat.ink") || tt.Checked("Splashcat") || !tt.Checked("本地文件") {
		t.Fatalf("initial switches: stat.ink=%v splashcat=%v file=%v",
			tt.Checked("stat.ink"), tt.Checked("Splashcat"), tt.Checked("本地文件"))
	}
	// A file-only profile has no key clutter: neither API key row is built
	// until its target is switched on.
	if tt.HasText("API Key") || tt.HasText("获取 API Key ↗") || tt.HasText("显示") {
		t.Fatalf("key fields shown before enabling a target: %q", tt.Texts())
	}

	if err := tt.Click("stat.ink"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText("API Key") || !tt.HasText("获取 API Key ↗") {
		t.Fatalf("stat.ink key row did not reveal: %q", tt.Texts())
	}
	if tt.HasText("Splashcat 仅支持英文数据，已自动锁定为 English") {
		t.Fatalf("splashcat note shown while splashcat is off: %q", tt.Texts())
	}
	if err := tt.Click("显示"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText("隐藏") {
		t.Fatalf("key visibility toggle did not switch to hide: %q", tt.Texts())
	}
	if err := tt.Click("stat.ink"); err != nil {
		t.Fatal(err)
	}
	if tt.HasText("API Key") || tt.HasText("隐藏") {
		t.Fatalf("stat.ink key row did not collapse after toggling off: %q", tt.Texts())
	}

	if err := tt.Click("Splashcat"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText("Splashcat 仅支持英文数据，已自动锁定为 English") {
		t.Fatalf("splashcat language note missing while enabled: %q", tt.Texts())
	}
	if err := tt.Click("Splashcat"); err != nil {
		t.Fatal(err)
	}
	if tt.HasText("Splashcat 仅支持英文数据，已自动锁定为 English") {
		t.Fatalf("splashcat language note stayed after toggling off: %q", tt.Texts())
	}
	assertNoSignalWarnings(t, tt)
}

func TestQuickSetupFileOnlyDoesNotClaimAPIKey(t *testing.T) {
	c := testCore(t)
	p := gateProfile()
	p.HasGToken = false
	p.Exporters = []string{"file"}
	p.StatInkApiKey = ""
	p.SetupError = ""
	c.ui.profiles.Set([]ProfileView{p})
	c.ui.selectProfileInitial(p.ID)
	c.ui.selected.Set(p.ID)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if !tt.HasText("仅导出到本地文件，无需 API Key") {
		t.Fatalf("file-only quick setup step missing: %q", tt.Texts())
	}
	if tt.HasText("API Key 已填写") {
		t.Fatalf("file-only profile falsely claims an API key: %q", tt.Texts())
	}
	done, needsKey := quickSetupKeyState(p)
	if !done || needsKey {
		t.Fatalf("file-only state = done %v, needsKey %v", done, needsKey)
	}
	p.SetupError = "请选择一个导出目标"
	if done, _ := quickSetupKeyState(p); done {
		t.Fatal("profile with no exporters must not complete step 2")
	}
}

func TestNativeRestoresLiveViewWhenProfileListArrives(t *testing.T) {
	c := testCore(t)
	profile, err := c.CreateProfile("Ada")
	if err != nil {
		t.Fatal(err)
	}
	// Simulate a previous session that closed on the Live workspace.
	if err := writeJSONAtomic(c.ui.uiStatePath(), uiState{
		View: viewLive, Tab: tabOverview, ProfileID: profile.ID,
	}, 0o600); err != nil {
		t.Fatal(err)
	}
	again := NewAppUI(c, &Service{core: c})
	if again.view.Peek() != viewLive {
		t.Fatalf("restored view = %q, want %q", again.view.Peek(), viewLive)
	}
	// The first profile broadcast can carry a list whose selected id is stale;
	// picking the default must keep the restored workspace.
	again.selected.Set("stale-profile")
	again.applyProfiles([]ProfileView{profile})
	if again.view.Peek() != viewLive {
		t.Fatalf("profile broadcast changed view to %q", again.view.Peek())
	}
	if again.selected.Peek() != profile.ID {
		t.Fatalf("selected = %q, want %q", again.selected.Peek(), profile.ID)
	}
	data, err := os.ReadFile(again.uiStatePath())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"view": "live"`) {
		t.Fatalf("ui-state lost the live view: %s", data)
	}
}

func TestNativeFileReplayHasNoNestedLabelsOrCards(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	settings := defaultLiveSettings()
	settings.SourceKind = "file"
	c.ui.liveSettings.Set(&settings)
	info := LiveInfo{
		Platform: "darwin", Supported: true, FFmpegPath: "/usr/local/bin/ffmpeg",
		DenoPath: "/usr/local/bin/deno", ScriptVersion: "live-1", PortAvailable: true,
	}
	c.ui.liveInfo.Set(&info)
	c.ui.liveTab.Set(liveTabReplay)
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 1100)
	texts := tt.Texts()
	count := func(label string) int {
		n := 0
		for _, text := range texts {
			if text == label {
				n++
			}
		}
		return n
	}
	if count("循环播放") != 1 {
		t.Fatalf("loop label repeated: %q", texts)
	}
	if count("按原速播放") != 0 {
		t.Fatalf("realtime toggle must be absent from replay card: %q", texts)
	}
}

func TestNativeLiveTabsSwitchWithoutMutatingSourceKind(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	settings := defaultLiveSettings()
	settings.SourceKind = "live"
	c.ui.liveSettings.Set(&settings)
	info := LiveInfo{
		Platform: "darwin", Supported: true, FFmpegPath: "/usr/local/bin/ffmpeg",
		DenoPath: "/usr/local/bin/deno", ScriptVersion: "live-1", PortAvailable: true,
		ModelsReady: true, ModelsBytes: 24 << 20, ModelsTotal: 24 << 20,
	}
	c.ui.liveInfo.Set(&info)
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 860)
	for _, label := range []string{"直播面板", "对局记录", "悬浮层布局", "录像回放"} {
		if !tt.HasText(label) {
			t.Fatalf("live tab %q missing: %q", label, tt.Texts())
		}
	}
	if err := tt.Click("录像回放"); err != nil {
		t.Fatal(err)
	}
	if got := c.ui.liveSettings.Peek().SourceKind; got != "live" {
		t.Fatalf("tab switch mutated source kind: got %q, want live", got)
	}
	if !tt.HasText("录像回放分析") || !tt.HasText("开始分析并播放") {
		t.Fatalf("replay tab content missing: %q", tt.Texts())
	}
	if tt.HasText("启动识别") {
		t.Fatalf("replay tab must not show the head start CTA: %q", tt.Texts())
	}
	if err := tt.Click("实时识别"); err != nil {
		t.Fatal(err)
	}
	if got := c.ui.liveSettings.Peek().SourceKind; got != "live" {
		t.Fatalf("returning to dashboard mutated source kind: got %q, want live", got)
	}
}

func TestNativeLiveConsoleUsesCleanLabels(t *testing.T) {
	c := testCore(t)
	settings := defaultLiveSettings()
	settings.Source = "OBS Virtual Camera"
	settings.SourceKind = "live"
	c.ui.liveSettings.Set(&settings)
	info := LiveInfo{
		Platform: "darwin", Supported: true, FFmpegPath: "/usr/local/bin/ffmpeg",
		DenoPath: "/usr/local/bin/deno", ScriptVersion: "live-1", PortAvailable: true,
		ModelsReady: true, ModelsBytes: 24 << 20, ModelsTotal: 24 << 20,
	}
	c.ui.liveInfo.Set(&info)
	c.ui.liveStatus.Set(&LiveStatus{
		State: liveRunning, Running: true, Port: 8765, SourceKind: "live",
		Source: "OBS Virtual Camera", UptimeSeconds: 120,
		Health: &LiveHealth{
			Active: true, Status: "smooth", FramesTotal: 300,
			Kills: 4, Deaths: 2, AliveSelf: 3, AliveEnemy: 2,
			TeamKills: 12, TeamDeaths: 9, Scene: "battle",
			Context: "hud", HMM: "live", BattleT: 120, Timer: 120,
			HasTimer: true, FPSActual: 10, TargetFPS: 10,
		},
	})
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1280, 860)
	for _, label := range []string{
		"个人击杀 / 阵亡", "队伍击杀 / 阵亡", "当前存活（我 / 敌）", "本局用时",
		"对局识别中 · 个人 K/D 4/2", "环境与画面源已就绪",
		"本局个人表现", "全队实时累计", "人数优势 +1", "当前对局时长",
	} {
		if !tt.HasText(label) {
			t.Fatalf("dashboard label %q missing: %q", label, tt.Texts())
		}
	}
	for _, leaked := range []string{
		"battle · battle", "hud · live", "2:00 · battle",
		"读取 8 人顶部 HUD 与地图图标", "修改配置 修改配置", "对局进行中", "等待下一局",
	} {
		if tt.HasText(leaked) {
			t.Fatalf("dashboard leaked internal text %q: %q", leaked, tt.Texts())
		}
	}
}

func TestExperienceConsentPersistsAndNeverReprompts(t *testing.T) {
	c := testCore(t)
	if _, err := c.live.SetExperienceProgramConsent("accepted"); err != nil {
		t.Fatal(err)
	}
	reloaded := NewLiveManager(c)
	reloaded.loadSettings()
	if got := reloaded.MatchDataSettings().ExperienceProgramConsent; got != experienceConsentAccepted {
		t.Fatalf("accepted consent did not persist: %q", got)
	}
	if _, err := reloaded.SetExperienceProgramConsent("declined"); err != nil {
		t.Fatal(err)
	}
	again := NewLiveManager(c)
	again.loadSettings()
	if got := again.MatchDataSettings().ExperienceProgramConsent; got != experienceConsentDeclined {
		t.Fatalf("declined consent did not persist: %q", got)
	}

	uiState := NewAppUI(c, &Service{core: c})
	uiState.applyMatchData(MatchDataSettings{ExperienceProgramConsent: experienceConsentUnset}, true)
	if !uiState.experienceOpen.Peek() {
		t.Fatal("first-run consent did not prompt")
	}
	uiState.experienceOpen.Set(false)
	// Opening Settings only refreshes data; it must not re-open the alert.
	uiState.applyMatchData(MatchDataSettings{ExperienceProgramConsent: experienceConsentUnset}, false)
	if uiState.experienceOpen.Peek() {
		t.Fatal("unset consent re-prompted after dismissal")
	}
	for _, consent := range []string{experienceConsentAccepted, experienceConsentDeclined} {
		fresh := NewAppUI(c, &Service{core: c})
		fresh.applyMatchData(MatchDataSettings{ExperienceProgramConsent: consent}, true)
		if fresh.experienceOpen.Peek() {
			t.Fatalf("%s consent prompted again", consent)
		}
	}
}

func assertNoSignalWarnings(t *testing.T, tt *ui.Tester) {
	t.Helper()
	if got := tt.Untracked(); len(got) != 0 {
		t.Fatalf("mygo: reads a signal outside any binding: %v", got)
	}
}

func readyLiveInfo() LiveInfo {
	return LiveInfo{
		Platform: "darwin", Supported: true, FFmpegPath: "/usr/local/bin/ffmpeg",
		FFmpegVersion: "ffmpeg 6.0", DenoPath: "/usr/local/bin/deno",
		DenoVersion: "deno 2.9.8", ModelsReady: true, ModelsBytes: 24 << 20,
		ModelsTotal: 24 << 20, RuntimeRoot: "/tmp/runtime", ScriptVersion: "live-1",
		Port: 8765, PortAvailable: true,
	}
}

func TestNativeLiveDashboardHandlesPersistedFileKindWithMissingModels(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	settings := defaultLiveSettings()
	settings.SourceKind = "file"
	settings.Source = "OBS Virtual Camera"
	settings.File = "/tmp/old-session-clip.mkv"
	c.ui.liveSettings.Set(&settings)
	info := readyLiveInfo()
	info.ModelsReady = false
	info.ModelsBytes = 0
	c.ui.liveInfo.Set(&info)
	c.ui.liveStatus.Set(&LiveStatus{State: liveStopped})
	c.ui.liveTab.Set(liveTabDashboard)
	c.ui.view.Set(viewLive)

	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if !tt.HasText("3 步接入向导") {
		t.Fatalf("dashboard wizard missing: %q", tt.Texts())
	}
	if !tt.HasText("还需要准备：识别模型") {
		t.Fatalf("missing-env pill missing: %q", tt.Texts())
	}
	if !tt.HasText("未启动 · 选择画面源后即可开始") {
		t.Fatalf("dashboard used stale replay subtitle: %q", tt.Texts())
	}
	if tt.HasText("未启动 · 选择录像后即可开始") {
		t.Fatalf("dashboard leaked replay subtitle: %q", tt.Texts())
	}
	if tt.HasText("请选择录像文件") {
		t.Fatalf("dashboard showed replay file-required text: %q", tt.Texts())
	}
	btn, ok := tt.AccessByRole(ui.RoleButton, "启动识别")
	if !ok {
		t.Fatalf("header start button missing: %q", tt.Texts())
	}
	if !btn.Disabled {
		t.Fatal("启动识别 must be disabled while models are missing")
	}
	if !strings.Contains(btn.Description, "还需要准备：识别模型") {
		t.Fatalf("启动识别 tooltip = %q, want missing-env hint", btn.Description)
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeLiveTabsClickThroughWithoutStaleModeBleed(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	settings := defaultLiveSettings()
	settings.SourceKind = "live"
	settings.Source = "OBS Virtual Camera"
	settings.File = "/tmp/clip.mkv"
	settings.Port = 8765
	c.ui.liveSettings.Set(&settings)
	info := readyLiveInfo()
	c.ui.liveInfo.Set(&info)
	c.ui.liveStatus.Set(&LiveStatus{State: liveStopped})
	c.ui.liveTab.Set(liveTabDashboard)
	c.ui.view.Set(viewLive)

	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if err := tt.Click("对局记录"); err != nil {
		t.Fatal(err)
	}
	if got := c.ui.liveTab.Peek(); got != liveTabMatches {
		t.Fatalf("tab = %q, want matches", got)
	}
	if !tt.HasText("最近对局") || !tt.HasText("未启动 · 选择画面源后即可开始") {
		t.Fatalf("matches tab content/header wrong: %q", tt.Texts())
	}
	if _, ok := tt.AccessByRole(ui.RoleButton, "启动识别"); !ok {
		t.Fatalf("start CTA missing on matches tab: %q", tt.Texts())
	}

	if err := tt.Click("悬浮层布局"); err != nil {
		t.Fatal(err)
	}
	if got := c.ui.liveTab.Peek(); got != liveTabLayout {
		t.Fatalf("tab = %q, want layout", got)
	}
	if !tt.HasText("自由调整各模块的位置与大小") || !tt.HasText("未启动 · 选择画面源后即可开始") {
		t.Fatalf("layout tab content/header wrong: %q", tt.Texts())
	}
	if _, ok := tt.AccessByRole(ui.RoleButton, "启动识别"); !ok {
		t.Fatalf("start CTA missing on layout tab: %q", tt.Texts())
	}

	if err := tt.Click("录像回放"); err != nil {
		t.Fatal(err)
	}
	if got := c.ui.liveTab.Peek(); got != liveTabReplay {
		t.Fatalf("tab = %q, want replay", got)
	}
	if !tt.HasText("开始分析并播放") || !tt.HasText("未启动 · 选择录像后即可开始") {
		t.Fatalf("replay tab content/header wrong: %q", tt.Texts())
	}
	if _, ok := tt.AccessByRole(ui.RoleButton, "启动识别"); ok || tt.HasText("启动识别") {
		t.Fatalf("replay tab must hide header start CTA: %q", tt.Texts())
	}

	if err := tt.Click("实时识别"); err != nil {
		t.Fatal(err)
	}
	if got := c.ui.liveTab.Peek(); got != liveTabDashboard {
		t.Fatalf("tab = %q, want dashboard", got)
	}
	if !tt.HasText("环境与画面源已就绪") || !tt.HasText("未启动 · 选择画面源后即可开始") {
		t.Fatalf("dashboard content/header wrong after returning: %q", tt.Texts())
	}
	if tt.HasText("开始分析并播放") || tt.HasText("未启动 · 选择录像后即可开始") {
		t.Fatalf("dashboard kept replay content after returning: %q", tt.Texts())
	}
	btn, ok := tt.AccessByRole(ui.RoleButton, "启动识别")
	if !ok {
		t.Fatalf("start CTA missing after returning to dashboard: %q", tt.Texts())
	}
	if btn.Disabled {
		t.Fatalf("start CTA should be enabled with ready env and a source; tooltip=%q", btn.Description)
	}
	if got := c.ui.liveSettings.Peek().SourceKind; got != "live" {
		t.Fatalf("SourceKind after returning to dashboard = %q, want live", got)
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeLiveStartUsesLiveKindWithoutOverwritingPersistedSourceKind(t *testing.T) {
	c := testCore(t)
	c.ui.started = true // no window: drop async event broadcasts instead of racing UI signals
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	settings := defaultLiveSettings()
	settings.SourceKind = "file"
	settings.Source = "OBS Virtual Camera"
	settings.Port = 8765
	settings.FFmpegPath = filepath.Join(dir, "missing-ffmpeg")
	c.ui.liveSettings.Set(&settings)
	info := readyLiveInfo()
	c.ui.liveInfo.Set(&info)
	c.ui.liveStatus.Set(&LiveStatus{State: liveStopped})
	c.ui.liveTab.Set(liveTabDashboard)
	c.ui.view.Set(viewLive)

	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	btn, ok := tt.AccessByRole(ui.RoleButton, "启动识别")
	if !ok || btn.Disabled {
		t.Fatalf("启动识别 should be enabled with ready env and source: ok=%v disabled=%v tip=%q", ok, btn.Disabled, btn.Description)
	}
	observed := make(chan error, 1)
	c.ui.svc.beforeStartLive = func(kind string) {
		var disk LiveSettings
		data, err := os.ReadFile(filepath.Join(c.DataDir(), "live.json"))
		if err != nil {
			observed <- err
			return
		}
		if err := json.Unmarshal(data, &disk); err != nil {
			observed <- err
			return
		}
		if disk.SourceKind != "file" {
			observed <- &startObserveError{msg: "live.json before StartLiveKind = sourceKind=" + disk.SourceKind + ", want persisted file"}
			return
		}
		if mgr := c.live.Settings(); mgr.SourceKind != "file" {
			observed <- &startObserveError{msg: "manager settings before StartLiveKind = sourceKind=" + mgr.SourceKind}
			return
		}
		if kind != "live" {
			observed <- &startObserveError{msg: "StartLiveKind kind = " + kind + ", want live"}
			return
		}
		observed <- nil
	}
	if err := tt.Click("启动识别"); err != nil {
		t.Fatal(err)
	}
	if got := c.ui.liveSettings.Peek().SourceKind; got != "file" {
		t.Fatalf("starting live capture mutated visible persisted SourceKind to %q", got)
	}
	select {
	case err := <-observed:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("StartLiveKind was not called")
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeReplayStartUsesFileKindWithoutOverwritingPersistedSourceKind(t *testing.T) {
	c := testCore(t)
	c.ui.started = true // no window: drop async event broadcasts instead of racing UI signals
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	clip := filepath.Join(dir, "battle.mkv")
	if err := os.WriteFile(clip, []byte("fake video"), 0o600); err != nil {
		t.Fatal(err)
	}
	settings := defaultLiveSettings()
	settings.SourceKind = "live"
	settings.Source = "OBS Virtual Camera"
	settings.Port = 8765
	settings.FFmpegPath = filepath.Join(dir, "missing-ffmpeg")
	c.ui.liveSettings.Set(&settings)
	info := readyLiveInfo()
	c.ui.liveInfo.Set(&info)
	c.ui.liveStatus.Set(&LiveStatus{State: liveStopped})
	c.ui.view.Set(viewLive)

	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if err := tt.Click("录像回放"); err != nil {
		t.Fatal(err)
	}
	if err := tt.Focus("录像文件"); err != nil {
		t.Fatal(err)
	}
	tt.Type(clip)
	if got := c.ui.liveSettings.Peek().File; got != clip {
		t.Fatalf("file input did not update settings: %q", got)
	}

	observed := make(chan error, 1)
	c.ui.svc.beforeStartLive = func(kind string) {
		var disk LiveSettings
		data, err := os.ReadFile(filepath.Join(c.DataDir(), "live.json"))
		if err != nil {
			observed <- err
			return
		}
		if err := json.Unmarshal(data, &disk); err != nil {
			observed <- err
			return
		}
		if disk.SourceKind != "live" || disk.File != clip {
			observed <- &startObserveError{msg: "live.json before StartLiveKind = sourceKind=" + disk.SourceKind + " file=" + disk.File}
			return
		}
		mgr := c.live.Settings()
		if mgr.SourceKind != "live" || mgr.File != clip {
			observed <- &startObserveError{msg: "manager settings before StartLiveKind = sourceKind=" + mgr.SourceKind + " file=" + mgr.File}
			return
		}
		if kind != "file" {
			observed <- &startObserveError{msg: "StartLiveKind kind = " + kind + ", want file"}
			return
		}
		observed <- nil
	}
	if err := tt.Click("开始分析并播放"); err != nil {
		t.Fatal(err)
	}
	if got := c.ui.liveSettings.Peek().SourceKind; got != "live" {
		t.Fatalf("starting replay mutated visible persisted SourceKind to %q", got)
	}
	select {
	case err := <-observed:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("StartLiveKind was not called")
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeLiveTabsStayIsolatedWhileIdle(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	settings := defaultLiveSettings()
	settings.SourceKind = "live"
	settings.Source = "OBS Virtual Camera"
	settings.File = "/tmp/replay-secret.mkv"
	c.ui.liveSettings.Set(&settings)
	info := readyLiveInfo()
	c.ui.liveInfo.Set(&info)
	c.ui.liveStatus.Set(&LiveStatus{State: liveStopped})
	c.ui.liveTab.Set(liveTabDashboard)
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)

	if err := tt.Click("录像回放"); err != nil {
		t.Fatal(err)
	}
	if got := c.ui.liveSettings.Peek().SourceKind; got != "live" {
		t.Fatalf("opening replay tab mutated source kind to %q", got)
	}
	if err := tt.Click("实时识别"); err != nil {
		t.Fatal(err)
	}
	if got := c.ui.liveSettings.Peek().SourceKind; got != "live" {
		t.Fatalf("returning to dashboard mutated source kind to %q", got)
	}
	if tt.HasText("replay-secret.mkv") {
		t.Fatalf("dashboard leaked replay filename: %q", tt.Texts())
	}
	if !tt.HasText("未启动 · 选择画面源后即可开始") {
		t.Fatalf("dashboard lost live idle subtitle: %q", tt.Texts())
	}
	if !strings.Contains(strings.Join(tt.Texts(), "\n"), "OBS Virtual Camera") {
		t.Fatalf("dashboard lost live capture source: %q", tt.Texts())
	}

	// A persisted file kind must not couple the dashboard either.
	fileSettings := settings
	fileSettings.SourceKind = "file"
	c.ui.liveSettings.Set(&fileSettings)
	tt.Frame()
	if got := c.ui.liveSettings.Peek().SourceKind; got != "file" {
		t.Fatalf("dashboard mutated persisted source kind to %q", got)
	}
	if tt.HasText("replay-secret.mkv") || tt.HasText("未启动 · 选择录像后即可开始") {
		t.Fatalf("dashboard leaked replay state with persisted file kind: %q", tt.Texts())
	}
	if !tt.HasText("未启动 · 选择画面源后即可开始") {
		t.Fatalf("dashboard subtitle wrong with persisted file kind: %q", tt.Texts())
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeLiveDashboardIsolatesRunningReplay(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	settings := defaultLiveSettings()
	settings.SourceKind = "live"
	settings.Source = "OBS Virtual Camera"
	settings.File = "/tmp/replay-secret.mkv"
	c.ui.liveSettings.Set(&settings)
	info := readyLiveInfo()
	c.ui.liveInfo.Set(&info)
	c.ui.replayStatus.Set(&LiveStatus{
		State: liveRunning, Running: true, SourceKind: "file",
		Source: settings.File, ReplayURL: "http://127.0.0.1:8765/player",
		Port: 8765, UptimeSeconds: 5,
		Health: &LiveHealth{
			Active: true, Status: "smooth", Kills: 9, Deaths: 1,
			TeamKills: 20, TeamDeaths: 12, AliveSelf: 3, AliveEnemy: 2,
			Scene: "battle", BattleT: 120, Timer: 120, HasTimer: true,
		},
	})
	c.ui.liveTab.Set(liveTabDashboard)
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1280, 900)

	for _, want := range []string{"启动识别", "未启动 · 选择画面源后即可开始"} {
		if !tt.HasText(want) {
			t.Fatalf("dashboard missing %q for running replay: %q", want, tt.Texts())
		}
	}
	for _, leaked := range []string{"停止回放", "前往录像回放", "replay-secret.mkv", "个人击杀 / 阵亡", "对局识别中", "正在分析录像"} {
		if tt.HasText(leaked) {
			t.Fatalf("dashboard leaked replay content %q: %q", leaked, tt.Texts())
		}
	}
	if !strings.Contains(strings.Join(tt.Texts(), "\n"), "OBS Virtual Camera") {
		t.Fatalf("dashboard did not keep live capture source: %q", tt.Texts())
	}
	preview, ok := tt.AccessByRole(ui.RoleButton, "浏览器预览")
	if !ok || !preview.Disabled {
		t.Fatalf("live preview must be disabled while replay runs: ok=%v disabled=%v", ok, preview.Disabled)
	}
	start, ok := tt.AccessByRole(ui.RoleButton, "启动识别")
	if !ok || start.Disabled {
		t.Fatalf("启动识别 must stay enabled while replay runs: ok=%v disabled=%v", ok, start.Disabled)
	}
	if strings.Contains(start.Description, "录像回放") {
		t.Fatalf("启动识别 tooltip leaked replay status = %q", start.Description)
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeLiveDashboardDoesNotSpinStartLiveWhileReplayPrepares(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	settings := defaultLiveSettings()
	settings.SourceKind = "live"
	settings.Source = "OBS Virtual Camera"
	settings.File = "/tmp/replay-secret.mkv"
	c.ui.liveSettings.Set(&settings)
	info := readyLiveInfo()
	c.ui.liveInfo.Set(&info)
	c.ui.replayStatus.Set(&LiveStatus{
		State: livePreparing, Running: true, SourceKind: "file",
		Source: settings.File, Port: 8765,
	})
	c.ui.liveTab.Set(liveTabDashboard)
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1280, 900)

	start, ok := tt.AccessByRole(ui.RoleButton, "启动识别")
	if !ok {
		t.Fatalf("启动识别 button missing while replay prepares: %q", tt.Texts())
	}
	if start.Disabled {
		t.Fatal("启动识别 must be enabled while replay prepares")
	}
	if tt.HasText("启动中…") {
		t.Fatalf("启动识别 spun as starting while only the replay prepares: %q", tt.Texts())
	}
	if strings.Contains(start.Description, "录像回放") {
		t.Fatalf("启动识别 tooltip leaked replay status = %q", start.Description)
	}
	if tt.HasText("停止回放") {
		t.Fatalf("dashboard must not control the replay: %q", tt.Texts())
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeReplayTabIsolatesRunningLiveCapture(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	settings := defaultLiveSettings()
	settings.SourceKind = "file"
	settings.Source = "OBS Virtual Camera"
	settings.File = "/tmp/replay-secret.mkv"
	c.ui.liveSettings.Set(&settings)
	info := readyLiveInfo()
	c.ui.liveInfo.Set(&info)
	c.ui.liveStatus.Set(&LiveStatus{
		State: liveRunning, Running: true, SourceKind: "live",
		Source: "OBS Virtual Camera", Port: 8765, UptimeSeconds: 5,
		Health: &LiveHealth{Active: true, Status: "smooth", Kills: 2, Deaths: 1},
	})
	c.ui.liveTab.Set(liveTabReplay)
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)

	for _, want := range []string{"停止识别", "前往直播面板"} {
		if tt.HasText(want) {
			t.Fatalf("replay tab exposes %q for running live capture: %q", want, tt.Texts())
		}
	}
	start, ok := tt.AccessByRole(ui.RoleButton, "开始分析并播放")
	if !ok {
		t.Fatalf("replay start button missing: %q", tt.Texts())
	}
	if start.Disabled {
		t.Fatal("开始分析并播放 must stay enabled while live capture runs")
	}
	if strings.Contains(start.Description, "直播") {
		t.Fatalf("replay start tooltip leaked live status = %q", start.Description)
	}
	if tt.HasText("在浏览器中打开播放器") || tt.HasText("录像回放正在运行") {
		t.Fatalf("replay card mounted during live capture: %q", tt.Texts())
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeLiveDashboardHidesStoppedReplayError(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	settings := defaultLiveSettings()
	settings.SourceKind = "live"
	settings.Source = "OBS Virtual Camera"
	settings.File = "/tmp/replay-secret.mkv"
	c.ui.liveSettings.Set(&settings)
	info := readyLiveInfo()
	c.ui.liveInfo.Set(&info)
	c.ui.replayStatus.Set(&LiveStatus{
		State: liveError, Running: false, SourceKind: "file",
		Error: "replay exploded secret",
	})
	c.ui.liveTab.Set(liveTabDashboard)
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)

	if tt.HasText("replay exploded secret") {
		t.Fatalf("dashboard leaked replay error: %q", tt.Texts())
	}
	if !tt.HasText("未启动 · 选择画面源后即可开始") {
		t.Fatalf("dashboard error state leaked replay status: %q", tt.Texts())
	}
	if !tt.HasText("未启动") {
		t.Fatalf("dashboard stopped card lost idle state badge: %q", tt.Texts())
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeAppUISyncsLiveSettingsWithoutReplayAutoJump(t *testing.T) {
	c := testCore(t)
	settings := defaultLiveSettings()
	settings.SourceKind = "file"
	settings.File = "/tmp/clip.mkv"
	if _, err := c.live.SaveSettings(settings); err != nil {
		t.Fatal(err)
	}
	a := NewAppUI(c, &Service{core: c})
	if got := a.liveTab.Peek(); got != liveTabDashboard {
		t.Fatalf("new UI auto-jumped to tab %q, want dashboard", got)
	}
	cur := a.liveSettings.Peek()
	if cur == nil || !cur.AutoLayout || !cur.Team || cur.SchemaVersion != liveSettingsSchemaVersion || cur.SourceKind != "file" {
		t.Fatalf("AppUI did not seed live settings synchronously: %+v", cur)
	}
	settings.SourceKind = "live"
	settings.AutoLayout = false
	settings.Team = false
	if _, err := c.live.SaveSettings(settings); err != nil {
		t.Fatal(err)
	}
	a.SyncLiveSettings()
	cur = a.liveSettings.Peek()
	if cur == nil || cur.SourceKind != "live" || cur.AutoLayout || cur.Team {
		t.Fatalf("SyncLiveSettings did not apply manager state synchronously: %+v", cur)
	}
	if a.portDraft.Peek() != intString(cur.Port) {
		t.Fatalf("portDraft = %q, want %q", a.portDraft.Peek(), intString(cur.Port))
	}
}

type startObserveError struct{ msg string }

func (e *startObserveError) Error() string { return e.msg }

func TestNativeReplayShowsMissingEnvironmentNotice(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	settings := defaultLiveSettings()
	settings.SourceKind = "file"
	settings.File = "/tmp/clip.mkv"
	c.ui.liveSettings.Set(&settings)
	info := readyLiveInfo()
	info.FFmpegPath = ""
	info.FFmpegVersion = ""
	info.ModelsReady = false
	info.ModelsBytes = 0
	c.ui.liveInfo.Set(&info)
	c.ui.liveStatus.Set(&LiveStatus{State: liveStopped})
	c.ui.liveTab.Set(liveTabReplay)
	c.ui.view.Set(viewLive)

	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if !tt.HasText("还缺少运行环境") {
		t.Fatalf("replay missing-env notice missing: %q", tt.Texts())
	}
	if !tt.HasText("还需要准备：ffmpeg、识别模型") {
		t.Fatalf("replay missing-env list wrong: %q", tt.Texts())
	}
	if _, ok := tt.AccessByRole(ui.RoleButton, "一键准备"); !ok {
		t.Fatalf("one-click prepare button missing: %q", tt.Texts())
	}
	btn, ok := tt.AccessByRole(ui.RoleButton, "开始分析并播放")
	if !ok {
		t.Fatalf("replay start button missing: %q", tt.Texts())
	}
	if !strings.Contains(btn.Description, "还需要准备：ffmpeg、识别模型") {
		t.Fatalf("replay start tooltip = %q", btn.Description)
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeLiveMoreMenuModalsOpenAndClose(t *testing.T) {
	c := testCore(t)
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	settings := defaultLiveSettings()
	settings.SourceKind = "live"
	settings.Source = "OBS Virtual Camera"
	c.ui.liveSettings.Set(&settings)
	info := readyLiveInfo()
	c.ui.liveInfo.Set(&info)
	c.ui.liveStatus.Set(&LiveStatus{State: liveStopped})
	c.ui.liveLogs.Set([]LogEntry{})
	c.ui.view.Set(viewLive)

	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if err := tt.Click("更多"); err != nil {
		t.Fatal(err)
	}
	menu := tt.Menu()
	hasAdvanced, hasLogs := false, false
	for _, item := range menu {
		if item == "高级设置" {
			hasAdvanced = true
		}
		if item == "实时日志" {
			hasLogs = true
		}
	}
	if !hasAdvanced || !hasLogs {
		t.Fatalf("live more menu missing items: %v", menu)
	}
	if err := tt.ChooseMenuItem("高级设置"); err != nil {
		t.Fatal(err)
	}
	if !c.ui.liveAdvOpen.Peek() {
		t.Fatal("高级设置 dialog did not open")
	}
	if !tt.HasText("高级设置与技术诊断") || !tt.HasText("准备检查") {
		t.Fatalf("高级设置 dialog content missing: %q", tt.Texts())
	}
	if err := tt.Click("关闭"); err != nil {
		t.Fatal(err)
	}
	if c.ui.liveAdvOpen.Peek() {
		t.Fatal("高级设置 dialog did not close")
	}

	if err := tt.Click("更多"); err != nil {
		t.Fatal(err)
	}
	if err := tt.ChooseMenuItem("实时日志"); err != nil {
		t.Fatal(err)
	}
	if !c.ui.liveLogsOpen.Peek() {
		t.Fatal("实时日志 dialog did not open")
	}
	if !tt.HasText("模型下载、ffmpeg 与识别进程的输出。") || !tt.HasText("还没有日志。") {
		t.Fatalf("实时日志 dialog content missing: %q", tt.Texts())
	}
	if err := tt.Click("关闭"); err != nil {
		t.Fatal(err)
	}
	if c.ui.liveLogsOpen.Peek() {
		t.Fatal("实时日志 dialog did not close")
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeSettingsRowsStackAtStandardWindowSizes(t *testing.T) {
	for _, size := range []struct{ width, height float32 }{{1120, 900}, {1120, 760}} {
		c := testCore(t)
		c.ui.started = true
		c.ui.runtime.Set(RuntimeView{
			ShellVersion: "0.11.3", Language: LanguageZhCN,
			LanguagePreference: LanguageSystem, DataDir: c.DataDir(),
		})
		c.ui.matchData.Set(MatchDataSettings{ExperienceProgramConsent: experienceConsentAccepted})
		c.ui.view.Set(viewProfiles)
		tt := ui.NewTester(c.ui.viewRoot, size.width, size.height)
		if err := tt.Click("设置与更新"); err != nil {
			t.Fatal(err)
		}
		language, ok := tt.Find("界面语言")
		if !ok {
			t.Fatalf("%.0fx%.0f: language row missing", size.width, size.height)
		}
		closeAction, ok := tt.Find("关闭主窗口时")
		if !ok {
			t.Fatalf("%.0fx%.0f: close action row missing", size.width, size.height)
		}
		if closeAction.X != language.X || closeAction.Y <= language.Y {
			t.Fatalf("%.0fx%.0f: preference rows are not stacked vertically: language=%+v close=%+v",
				size.width, size.height, language, closeAction)
		}
		if err := tt.Click("关闭"); err != nil {
			t.Fatalf("%.0fx%.0f: close button unreachable: %v", size.width, size.height, err)
		}
	}
}

func clickScrolling(t *testing.T, tt *ui.Tester, label string, viewport ui.Point, dy float32) {
	t.Helper()
	for i := 0; i < 16; i++ {
		if err := tt.Click(label); err == nil {
			return
		}
		tt.Scroll(viewport, 0, dy)
	}
	if err := tt.Click(label); err != nil {
		t.Fatal(err)
	}
}

func TestNativeUpdateDialogControlsAndNoReprompt(t *testing.T) {
	c := testCore(t)
	c.ui.started = true // no window: drop async event broadcasts instead of racing UI signals
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	c.ui.runtime.Set(RuntimeView{
		ShellVersion: "0.11.3", DenoVersion: "deno 2.9.8",
		Language: LanguageZhCN, LanguagePreference: LanguageSystem,
		DataDir: c.DataDir(),
	})
	c.ui.matchData.Set(MatchDataSettings{
		ExperienceProgramConsent: experienceConsentAccepted,
		RecordingDir:             "",
	})
	c.ui.view.Set(viewProfiles)

	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if err := tt.Click("设置与更新"); err != nil {
		t.Fatal(err)
	}
	if !c.ui.updateOpen.Peek() {
		t.Fatal("设置与更新 dialog did not open")
	}
	for _, want := range []string{
		"界面语言", "本机录像目录（选填）", "参与体验改进计划",
		"技术详情（运行环境）", "关于与更新",
		"修复安装与权限", "修复权限", "修复数据目录权限与残留文件",
	} {
		if !tt.HasText(want) {
			t.Fatalf("settings dialog missing %q: %q", want, tt.Texts())
		}
	}
	if tt.HasText(c.DataDir()) || tt.HasText("deno 2.9.8") {
		t.Fatalf("技术详情 should start collapsed: %q", tt.Texts())
	}
	if !tt.Checked("参与体验改进计划") {
		t.Fatal("experience toggle should reflect accepted consent")
	}

	// Language selector opens and closes cleanly.
	if _, ok := tt.AccessByRole(ui.RolePopUpButton, "界面语言"); !ok {
		t.Fatalf("language selector missing from accessibility tree: %+v", tt.AccessAll())
	}
	if err := tt.Click("跟随系统"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText("English") || !tt.HasText("日本語") {
		t.Fatalf("language options did not show: %q", tt.Texts())
	}
	tt.Key(0, ui.KeyEscape)
	if tt.HasText("日本語") {
		t.Fatalf("language options stayed after Escape: %q", tt.Texts())
	}

	// Recording directory input accepts typing and submits.
	field, ok := tt.AccessByRole(ui.RoleTextField, "本机录像目录（选填）")
	if !ok {
		t.Fatalf("recording dir input missing from accessibility tree: %+v", tt.AccessAll())
	}
	tt.ClickAt(ui.Point{X: field.Bounds.Center().X, Y: field.Bounds.Center().Y})
	tt.Type("/tmp/s3si-recordings")
	tt.Key(0, ui.KeyEnter)
	if got, ok := tt.AccessByRole(ui.RoleTextField, "本机录像目录（选填）"); !ok || got.Value != "/tmp/s3si-recordings" {
		t.Fatalf("recording dir input value = %q, ok=%v", got.Value, ok)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		if got := c.live.MatchDataSettings().RecordingDir; got == "/tmp/s3si-recordings" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("recording dir was not saved: %+v", c.live.MatchDataSettings())
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Collapsed technical details open and close; scroll the settings list
	// when taller fonts push them below the fold.
	dialogViewport := ui.Point{X: 560, Y: 450}
	clickScrolling(t, tt, "技术详情（运行环境）", dialogViewport, 120)
	if !tt.HasText("数据目录") || !tt.HasText(c.DataDir()) || !tt.HasText("deno 2.9.8") {
		t.Fatalf("technical details did not expand: %q", tt.Texts())
	}
	clickScrolling(t, tt, "技术详情（运行环境）", dialogViewport, -120)
	if tt.HasText(c.DataDir()) || tt.HasText("deno 2.9.8") {
		t.Fatalf("technical details did not collapse: %q", tt.Texts())
	}

	// Opening settings must never re-prompt for an undecided consent.
	c.ui.applyMatchData(MatchDataSettings{ExperienceProgramConsent: experienceConsentUnset}, false)
	if c.ui.experienceOpen.Peek() {
		t.Fatal("settings re-prompted the experience consent dialog")
	}

	clickScrolling(t, tt, "关闭", dialogViewport, -120)
	if c.ui.updateOpen.Peek() {
		t.Fatal("设置与更新 dialog did not close")
	}
	assertNoSignalWarnings(t, tt)

	// Reopen with the saved state to exercise the experience toggle without
	// the test harness's missing-window post holding busy true.
	c.ui.matchData.Set(c.live.MatchDataSettings())
	if err := tt.Click("设置与更新"); err != nil {
		t.Fatal(err)
	}
	if !tt.Checked("参与体验改进计划") {
		t.Fatal("reopened settings lost the accepted experience toggle")
	}
	if err := tt.Click("参与体验改进计划"); err != nil {
		t.Fatal(err)
	}
	if tt.Checked("参与体验改进计划") {
		t.Fatal("experience toggle did not turn off")
	}
	deadline = time.Now().Add(2 * time.Second)
	for {
		if got := c.live.MatchDataSettings().ExperienceProgramConsent; got == experienceConsentDeclined {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("experience consent not saved: %+v", c.live.MatchDataSettings())
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := tt.Click("关闭"); err != nil {
		t.Fatal(err)
	}
	if c.ui.updateOpen.Peek() {
		t.Fatal("设置与更新 dialog did not close after toggle")
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeRepairDataDirButton(t *testing.T) {
	c := testCore(t)
	c.resourcesDir = t.TempDir()
	writeFixtureManifest(t, c.resourcesDir)
	c.ui.started = true // no window: drop async event broadcasts instead of racing UI signals
	if _, err := c.CreateProfile("Ada"); err != nil {
		t.Fatal(err)
	}
	c.ui.runtime.Set(RuntimeView{
		ShellVersion: "0.11.2", DenoVersion: "deno 2.9.8",
		Language: LanguageZhCN, LanguagePreference: LanguageSystem,
		DataDir: c.DataDir(),
	})
	c.ui.matchData.Set(MatchDataSettings{
		ExperienceProgramConsent: experienceConsentAccepted,
	})
	c.ui.view.Set(viewProfiles)

	called := make(chan string, 1)
	c.repairFn = func(_ context.Context, dataDir string) (RepairResult, error) {
		called <- dataDir
		return RepairResult{OK: true, StoppedProcesses: 1, CleanedTempFiles: 2}, nil
	}
	// Wait for the script/model refresh before cleaning up the test directory.
	liveEvents := make(chan struct{}, 4)
	c.SetUISink(func(kind string, _ any) {
		if kind == "live" {
			select {
			case liveEvents <- struct{}{}:
			default:
			}
		}
	})

	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if err := tt.Click("设置与更新"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText("修复安装与权限") || !tt.HasText("修复数据目录权限与残留文件") {
		t.Fatalf("repair row missing from settings: %q", tt.Texts())
	}
	if _, ok := tt.AccessByRole(ui.RoleButton, "修复权限"); !ok {
		t.Fatalf("repair button missing from accessibility tree: %q", tt.Texts())
	}
	if err := tt.Click("修复权限"); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-called:
		if got != c.DataDir() {
			t.Fatalf("RepairDataDir data dir = %q, want %q", got, c.DataDir())
		}
	case <-time.After(2 * time.Second):
		t.Fatal("repair button did not call RepairDataDir")
	}
	deadline := time.After(2 * time.Second)
	select {
	case <-liveEvents:
	case <-deadline:
		t.Fatal("RepairDataDir did not finish refreshing live state")
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeSidebarAndProfileTabsClickThrough(t *testing.T) {
	c := testCore(t)
	profile, err := c.CreateProfile("Main Inkling")
	if err != nil {
		t.Fatal(err)
	}
	c.ui.dismissQuickSetup(profile.ID)
	c.ui.history.Set(syntheticHistory())
	c.ui.historyLoading.Set(false)
	settings := defaultLiveSettings()
	settings.SourceKind = "live"
	settings.Source = "OBS Virtual Camera"
	c.ui.liveSettings.Set(&settings)
	info := readyLiveInfo()
	c.ui.liveInfo.Set(&info)
	c.ui.liveStatus.Set(&LiveStatus{State: liveStopped})
	c.ui.view.Set(viewProfiles)

	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if c.ui.liveNavActive() || !c.ui.profileRowActive(profile.ID) {
		t.Fatalf("initial sidebar active state: live=%v profile=%v",
			c.ui.liveNavActive(), c.ui.profileRowActive(profile.ID))
	}
	if err := tt.Click("实时识别"); err != nil {
		t.Fatal(err)
	}
	if c.ui.view.Peek() != viewLive || !c.ui.liveNavActive() || c.ui.profileRowActive(profile.ID) {
		t.Fatalf("after opening 实时识别: view=%q live=%v profile=%v",
			c.ui.view.Peek(), c.ui.liveNavActive(), c.ui.profileRowActive(profile.ID))
	}
	if !tt.HasText("直播面板") {
		t.Fatalf("live page missing tabs: %q", tt.Texts())
	}

	if err := tt.Click("Main Inkling"); err != nil {
		t.Fatal(err)
	}
	if c.ui.view.Peek() != viewProfiles || c.ui.liveNavActive() || !c.ui.profileRowActive(profile.ID) {
		t.Fatalf("after opening profile: view=%q live=%v profile=%v",
			c.ui.view.Peek(), c.ui.liveNavActive(), c.ui.profileRowActive(profile.ID))
	}
	for _, tc := range []struct {
		tab, want string
	}{
		{"概览", "快速开始（3 步）"},
		{"战绩", "来自本机导出的对战文件"},
		{"设置", "上传间隔"},
	} {
		if err := tt.Click(tc.tab); err != nil {
			t.Fatal(err)
		}
		if c.ui.tab.Peek() != tabCode(tc.tab) {
			t.Fatalf("tab after clicking %q = %q", tc.tab, c.ui.tab.Peek())
		}
		if c.ui.liveNavActive() || !c.ui.profileRowActive(profile.ID) {
			t.Fatalf("sidebar highlight after %q: live=%v profile=%v",
				tc.tab, c.ui.liveNavActive(), c.ui.profileRowActive(profile.ID))
		}
		if tc.tab != "概览" && !tt.HasText(tc.want) {
			t.Fatalf("%s tab content missing %q: %q", tc.tab, tc.want, tt.Texts())
		}
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeSidebarFooterSupportOpensDialog(t *testing.T) {
	c := testCore(t)
	profile, err := c.CreateProfile("Ada")
	if err != nil {
		t.Fatal(err)
	}
	c.ui.selected.Set(profile.ID)
	c.ui.view.Set(viewProfiles)

	tt := ui.NewTester(c.ui.viewRoot, 1120, 760)
	if _, ok := tt.AccessByRole(ui.RoleButton, "数据目录"); ok {
		t.Fatalf("sidebar footer still shows 数据目录 button: %q", tt.Texts())
	}
	if err := tt.Click("上传日志"); err != nil {
		t.Fatal(err)
	}
	if !c.ui.supportOpen.Peek() {
		t.Fatal("support dialog did not open from sidebar footer")
	}
	if c.ui.supportProfile != profile.ID {
		t.Fatalf("supportProfile from profile view = %q, want %q", c.ui.supportProfile, profile.ID)
	}
	if !tt.HasText("把日志发给开发者") {
		t.Fatalf("support dialog title missing: %q", tt.Texts())
	}
	if err := tt.Click("关闭"); err != nil {
		t.Fatal(err)
	}
	if c.ui.supportOpen.Peek() {
		t.Fatal("support dialog did not close")
	}

	c.ui.view.Set(viewLive)
	if err := tt.Click("上传日志"); err != nil {
		t.Fatal(err)
	}
	if !c.ui.supportOpen.Peek() {
		t.Fatal("support dialog did not open from live view")
	}
	if c.ui.supportProfile != "" {
		t.Fatalf("supportProfile from live view = %q, want empty", c.ui.supportProfile)
	}
	assertNoSignalWarnings(t, tt)
}

func tabCode(label string) string {
	switch label {
	case "战绩":
		return tabBattles
	case "设置":
		return tabSettings
	default:
		return tabOverview
	}
}
