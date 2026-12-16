package main

import (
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

// testCore builds the smallest Core the native view needs: temp folders, one
// profile, and the managers, without the app loop or a real runtime.
func testCore(t *testing.T) *Core {
	t.Helper()
	dir := t.TempDir()
	c := &Core{
		dataDir:  dir,
		profiles: map[string]*Profile{},
		settings: Settings{
			LoginMode: LoginModeExternal,
			Language:  LanguageZhCN,
		},
		stopCh: make(chan struct{}),
	}
	c.logs = NewLogStore()
	c.runtime = NewRuntimeManager(c)
	c.runner = NewRunner(c)
	c.login = NewLoginFlow(c)
	c.live = NewLiveManager(c)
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
	c.ui.liveStatus.Set(&status)
	c.ui.liveTab.Set(liveTabReplay)
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if !tt.HasText("录像回放分析") || !tt.HasText("在浏览器中打开播放器") {
		t.Fatalf("replay tab missing: %q", tt.Texts())
	}
	status.State = liveStopped
	status.Running = false
	c.ui.liveStatus.Set(&status)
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

func TestNativeLayoutLingerControlAndDefaults(t *testing.T) {
	if got := defaultLayout().PostMatchLingerSec; got != overlayDefaultPostMatchLingerSec {
		t.Fatalf("default linger = %d, want %d", got, overlayDefaultPostMatchLingerSec)
	}
	c := testCore(t)
	settings := defaultLiveSettings()
	c.ui.liveSettings.Set(&settings)
	info := LiveInfo{Platform: "darwin", Supported: true}
	c.ui.liveInfo.Set(&info)
	c.ui.overlayHTML = "<html></html>"
	layout := defaultLayout()
	layout.PostMatchLingerSec = 22
	c.ui.layout.Set(layout)
	c.ui.layoutEdit.Set(true)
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
	if count("按原速播放") != 1 {
		t.Fatalf("realtime label repeated: %q", texts)
	}
}

func TestNativeLiveTabsSwitchAndKeepSourceKindInSync(t *testing.T) {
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
	if got := c.ui.liveSettings.Peek().SourceKind; got != "file" {
		t.Fatalf("source kind after selecting replay = %q, want file", got)
	}
	if !tt.HasText("录像回放分析") || !tt.HasText("开始分析并播放") {
		t.Fatalf("replay tab content missing: %q", tt.Texts())
	}
	if tt.HasText("启动直播") {
		t.Fatalf("replay tab must not show the head start CTA: %q", tt.Texts())
	}
	if err := tt.Click("直播面板"); err != nil {
		t.Fatal(err)
	}
	if got := c.ui.liveSettings.Peek().SourceKind; got != "live" {
		t.Fatalf("source kind after returning to dashboard = %q, want live", got)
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
