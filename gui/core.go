package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

const (
	closeActionTray = "tray"
	closeActionQuit = "quit"
)

// normalizeCloseAction keeps the user's explicit quit choice and treats any
// missing or unknown value as the historic minimize-to-tray behavior.
func normalizeCloseAction(value string) string {
	if value == closeActionQuit {
		return closeActionQuit
	}
	return closeActionTray
}

// Core owns the profiles, the scheduler and the runtime.
type Core struct {
	mu       sync.RWMutex
	dataDir  string
	profiles map[string]*Profile
	order    []string

	settingsMu sync.RWMutex
	settings   Settings

	win  *mygo.Window
	tray atomic.Pointer[mygo.Tray]

	// Native UI observers receive the same changes the web pages used to get
	// through mygo events. AppUI applies them on the main thread.
	uiSinkMu sync.RWMutex
	uiSink   func(kind string, payload any)
	ui       *AppUI

	runtime *RuntimeManager
	runner  *Runner
	logs    *LogStore
	login   *LoginFlow
	live    *LiveManager
	replay  *LiveManager
	// Only the initial script/model installation touches shared files.
	liveInstallMu sync.Mutex
	liveStartMu   sync.RWMutex

	stopCh   chan struct{}
	stopOnce sync.Once
	// quitApp is a test seam for the application quit request.
	quitApp func()
	wg      sync.WaitGroup

	splatMu  sync.Mutex
	splatWin map[string]*mygo.Window

	// repairFn is a test seam for the elevated directory repair. Production
	// uses repairDataDirElevated.
	repairFn func(context.Context, string) (RepairResult, error)

	// Test seams. resourcesDir overrides mygo.PathResources so tests never
	// read build artifacts from a local gui/resources directory; runtimeOverride
	// supplies a fixed RuntimeView without probing PATH or installing bundles.
	resourcesDir    string
	runtimeOverride func() RuntimeView
}

func NewCore() *Core {
	dataDir, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		log.Fatalf("无法获取用户数据目录: %v", err)
	}
	c := &Core{
		dataDir:  dataDir,
		profiles: map[string]*Profile{},
		settings: Settings{
			LoginMode:   defaultLoginMode(),
			Language:    LanguageSystem,
			CloseAction: closeActionTray,
		},
		stopCh:   make(chan struct{}),
		splatWin: map[string]*mygo.Window{},
	}
	c.logs = NewLogStore()
	c.logs.SetObserver(func(entry LogEntry) { c.emit("log", entry) })
	c.runtime = NewRuntimeManager(c)
	c.runner = NewRunner(c)
	c.login = NewLoginFlow(c)
	c.live = NewLiveManager(c)
	c.replay = newReplayManager(c)
	c.ui = NewAppUI(c, &Service{core: c})
	c.SetUISink(c.ui.Receive)
	return c
}

// SetUISink installs the native UI observer, replacing the mygo event pages.
func (c *Core) SetUISink(fn func(kind string, payload any)) {
	c.uiSinkMu.Lock()
	c.uiSink = fn
	c.uiSinkMu.Unlock()
}

func (c *Core) emit(kind string, payload any) {
	if c == nil {
		return
	}
	c.uiSinkMu.RLock()
	fn := c.uiSink
	c.uiSinkMu.RUnlock()
	if fn != nil {
		fn(kind, payload)
	}
}

func (c *Core) DataDir() string { return c.dataDir }

// resourceRoot resolves the directory bundled resources are read from. Tests
// can pin it to an empty temp directory to stay independent of local builds.
func (c *Core) resourceRoot() (string, error) {
	if c != nil && c.resourcesDir != "" {
		return c.resourcesDir, nil
	}
	return mygo.App.Path(mygo.PathResources)
}

func (c *Core) ProfilesDir() string { return filepath.Join(c.dataDir, "profiles") }

func (c *Core) settingsPath() string { return filepath.Join(c.dataDir, "settings.json") }

func (c *Core) loadSettings() {
	data, err := os.ReadFile(c.settingsPath())
	if err != nil {
		return
	}
	var s Settings
	if err := json.Unmarshal(data, &s); err != nil {
		log.Printf("读取设置失败: %v", err)
		return
	}
	c.settingsMu.Lock()
	if s.LoginMode == "" {
		s.LoginMode = defaultLoginMode()
	}
	if s.Language == "" {
		s.Language = LanguageSystem
	}
	s.CloseAction = normalizeCloseAction(s.CloseAction)
	c.settings = s
	c.settingsMu.Unlock()
}

// Serialize read, edit and save. A failed write must leave the last saved
// preference in effect, including the action taken when the window closes.
func (c *Core) updateSettings(edit func(*Settings)) error {
	c.settingsMu.Lock()
	defer c.settingsMu.Unlock()
	next := c.settings
	edit(&next)
	if err := writeJSONAtomic(c.settingsPath(), next, 0o600); err != nil {
		return withRepairPermissionHint(err)
	}
	c.settings = next
	return nil
}

func (c *Core) Settings() Settings {
	c.settingsMu.RLock()
	s := c.settings
	c.settingsMu.RUnlock()
	s.CloseAction = normalizeCloseAction(s.CloseAction)
	return s
}

// CloseAction is "tray" (default) or "quit".
func (c *Core) CloseAction() string {
	return normalizeCloseAction(c.Settings().CloseAction)
}

func (c *Core) SetCloseAction(action string) error {
	if err := c.updateSettings(func(s *Settings) { s.CloseAction = normalizeCloseAction(action) }); err != nil {
		return err
	}
	c.broadcastRuntime()
	return nil
}

// Quit cleanly shuts down background work, the live server and the tray, then
// asks the application to exit.
func (c *Core) Quit() {
	quitting.Store(true)
	c.Stop()
	if c.quitApp != nil {
		c.quitApp()
		return
	}
	mygo.App.Quit()
}

// LoginMode is an app-wide preference: the same browser choice applies to
// every profile on this machine.
func (c *Core) LoginMode() string {
	c.settingsMu.RLock()
	mode := c.settings.LoginMode
	c.settingsMu.RUnlock()
	if mode == "" {
		return defaultLoginMode()
	}
	return mode
}

func (c *Core) SetLoginMode(mode string) error {
	mode, err := normalizeLoginMode(mode)
	if err != nil {
		return err
	}
	if err := c.updateSettings(func(s *Settings) { s.LoginMode = mode }); err != nil {
		return err
	}
	c.broadcastRuntime()
	return nil
}

// LanguagePreference is the stored choice: "system", "zh-CN", "ja" or "en".
func (c *Core) LanguagePreference() string {
	c.settingsMu.RLock()
	lang := c.settings.Language
	c.settingsMu.RUnlock()
	pref, err := normalizeLanguagePreference(lang)
	if err != nil {
		return LanguageSystem
	}
	return pref
}

// Language is the resolved interface language. It is independent from each
// profile's SplatNet data language (userLang).
func (c *Core) Language() string {
	return resolveUILanguage(c.LanguagePreference())
}

func (c *Core) SetLanguage(lang string) error {
	lang, err := normalizeLanguagePreference(lang)
	if err != nil {
		return err
	}
	if err := c.updateSettings(func(s *Settings) { s.Language = lang }); err != nil {
		return err
	}
	c.broadcastRuntime()
	c.rebuildTray()
	return nil
}

func (c *Core) loadProfiles() {
	dir := c.ProfilesDir()
	_ = os.MkdirAll(dir, 0o700)
	entries, err := os.ReadDir(dir)
	if err != nil {
		log.Printf("读取 profiles 失败: %v", err)
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, e := range entries {
		if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		pdir := filepath.Join(dir, e.Name())
		// A profile that was created but not configured yet has only gui.json;
		// keep showing it after a restart instead of hiding it until login.
		_, guiErr := os.Stat(filepath.Join(pdir, "gui.json"))
		_, profileErr := os.Stat(filepath.Join(pdir, "profile.json"))
		if guiErr != nil && profileErr != nil {
			continue
		}
		p := newProfile(e.Name(), pdir, e.Name())
		if err := p.load(); err != nil {
			log.Printf("加载 profile %s 失败: %v", e.Name(), err)
			continue
		}
		c.profiles[p.ID] = p
		c.order = append(c.order, p.ID)
	}
	slices.SortFunc(c.order, func(a, b string) int {
		pa, pb := c.profiles[a], c.profiles[b]
		return pa.snapshotMeta().CreatedAt.Compare(pb.snapshotMeta().CreatedAt)
	})
}

func (c *Core) profile(id string) (*Profile, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	p, ok := c.profiles[id]
	return p, ok
}

func (c *Core) profileList() []*Profile {
	c.mu.RLock()
	defer c.mu.RUnlock()
	out := make([]*Profile, 0, len(c.order))
	for _, id := range c.order {
		if p, ok := c.profiles[id]; ok {
			out = append(out, p)
		}
	}
	return out
}

func (c *Core) Views() []ProfileView {
	ps := c.profileList()
	out := make([]ProfileView, 0, len(ps))
	for _, p := range ps {
		out = append(out, p.view())
	}
	return out
}

func (c *Core) broadcastProfiles() {
	c.emit("profiles", c.Views())
}

func (c *Core) broadcastUploadProgress(p UploadProgress) {
	c.emit("upload", p)
}

func (c *Core) notify(kind, msg string) {
	c.emit("notice", Notice{Kind: kind, Message: msg})
}

func (c *Core) CreateProfile(name string) (ProfileView, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		name = "新 Profile"
	}
	id := randomID(6)
	dir := filepath.Join(c.ProfilesDir(), id)
	p := newProfile(id, dir, name)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return ProfileView{}, err
	}
	if err := p.writeState(defaultStateMap()); err != nil {
		return ProfileView{}, err
	}
	// Give the user time to log in before the first automatic upload.
	next := time.Now().Add(10 * time.Minute)
	p.meta.NextRunAt = &next
	if err := p.saveMeta(); err != nil {
		return ProfileView{}, err
	}
	c.mu.Lock()
	c.profiles[id] = p
	c.order = append(c.order, id)
	c.mu.Unlock()
	c.broadcastProfiles()
	return p.view(), nil
}

func (c *Core) ImportProfile() (ProfileView, error) {
	parent := c.win
	lang := c.Language()
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:  parent,
		Title:   uiText(lang, "dialog.importProfileTitle"),
		Filters: []mygo.FileFilter{{Name: "JSON", Extensions: []string{"json"}}},
	})
	if err != nil {
		return ProfileView{}, err
	}
	if len(paths) == 0 {
		return ProfileView{}, errors.New("已取消")
	}
	src := paths[0]
	state, err := readJSONMap(src)
	if err != nil {
		return ProfileView{}, fmt.Errorf("不是有效的 profile.json: %w", err)
	}
	id := randomID(6)
	dir := filepath.Join(c.ProfilesDir(), id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return ProfileView{}, err
	}
	name := strings.TrimSuffix(filepath.Base(src), filepath.Ext(src))
	if name == "" || name == "profile" {
		name = uiText(lang, "dialog.defaultProfileName")
	}
	p := newProfile(id, dir, name)
	if jsonString(state, "cacheDir") == "" {
		state["cacheDir"] = "./cache"
	}
	if jsonString(state, "fileExportPath") == "" {
		state["fileExportPath"] = "./export"
	}
	if err := p.writeState(state); err != nil {
		return ProfileView{}, err
	}
	next := time.Now().Add(2 * time.Minute)
	p.meta.Exporters = []string{"stat.ink", "file"}
	if jsonString(state, "splashcatApiKey") != "" {
		p.meta.Exporters = append(p.meta.Exporters, "splashcat")
	}
	p.meta.NextRunAt = &next
	if err := p.saveMeta(); err != nil {
		return ProfileView{}, err
	}
	c.mu.Lock()
	c.profiles[id] = p
	c.order = append(c.order, id)
	c.mu.Unlock()
	c.broadcastProfiles()
	c.notify("success", "已导入 "+name)
	return p.view(), nil
}

func (c *Core) SaveProfile(in ProfileInput) (ProfileView, error) {
	p, ok := c.profile(in.ID)
	if !ok {
		return ProfileView{}, errors.New("profile 不存在")
	}
	// Settings stay editable while a run is active (especially a stat.ink API
	// key). Profile.apply merges the change into profile.json and remembers it
	// so the run's own writes do not clobber it.
	if err := p.apply(in); err != nil {
		return ProfileView{}, err
	}
	c.broadcastProfiles()
	return p.view(), nil
}

func (c *Core) DeleteProfile(id string) error {
	return c.deleteProfile(id, mygo.Shell.TrashItem)
}

func (c *Core) deleteProfile(id string, trash func(string) error) error {
	p, ok := c.profile(id)
	if !ok {
		return errors.New("profile 不存在")
	}
	if !p.runMu.TryLock() {
		return errBusy
	}
	defer p.runMu.Unlock()
	// Drain pending writes before moving the folder. Stale references held
	// by the scheduler and views must not recreate it after a successful move.
	p.applyMu.Lock()
	defer p.applyMu.Unlock()
	p.stateMu.Lock()
	p.metaMu.Lock()
	alreadyDeleted := p.deleted.Swap(true)
	p.metaMu.Unlock()
	p.stateMu.Unlock()
	if alreadyDeleted {
		return errors.New("profile 不存在")
	}
	if err := trash(p.Dir); err != nil {
		p.deleted.Store(false)
		return fmt.Errorf("删除失败: %w", err)
	}
	c.mu.Lock()
	delete(c.profiles, id)
	c.order = slices.DeleteFunc(c.order, func(s string) bool { return s == id })
	c.mu.Unlock()
	c.broadcastProfiles()
	return nil
}

func (c *Core) SetEnabled(id string, enabled bool) error {
	p, ok := c.profile(id)
	if !ok {
		return errors.New("profile 不存在")
	}
	if err := p.setEnabled(enabled, false); err != nil {
		return err
	}
	c.broadcastProfiles()
	return nil
}

func (c *Core) RunNow(id string) error {
	p, ok := c.profile(id)
	if !ok {
		return errors.New("profile 不存在")
	}
	if p.running.Load() {
		return errors.New("这个 profile 正在上传")
	}
	if reason := p.uploadError(); reason != "" {
		return errors.New(reason)
	}
	go func() {
		if err := c.runner.Run(id, "manual", false); err != nil && !errors.Is(err, errBusy) {
			c.notify("error", err.Error())
		}
	}()
	return nil
}

// RepairDataDir requires idle analyzers, fixes the data directory's ownership,
// ACLs and stale temp files, then proves the current non-elevated user can
// write and atomically replace files there.
func (c *Core) RepairDataDir(ctx context.Context) (RepairResult, error) {
	c.liveStartMu.Lock()
	defer c.liveStartMu.Unlock()
	for _, manager := range []*LiveManager{c.live, c.replay} {
		if manager != nil && manager.Status().Running {
			return RepairResult{}, errors.New("修复前请先停止正在运行的直播识别和录像回放")
		}
	}
	repair := c.repairFn
	if repair == nil {
		repair = repairDataDirElevated
	}
	res, err := repair(ctx, c.dataDir)
	if err != nil {
		res.OK = false
		return res, err
	}
	probePath := filepath.Join(c.dataDir, ".s3si-repair-probe")
	if err := writeFileAtomic(probePath, []byte("ok"), 0o600); err != nil {
		res.OK = false
		res.Message = err.Error()
		return res, withRepairPermissionHint(fmt.Errorf("数据目录写入自检失败: %w", err))
	}
	if err := os.Remove(probePath); err != nil && !os.IsNotExist(err) {
		res.OK = false
		res.Message = err.Error()
		return res, withRepairPermissionHint(fmt.Errorf("数据目录删除自检失败: %w", err))
	}
	for _, manager := range []*LiveManager{c.live, c.replay} {
		if manager == nil {
			continue
		}
		if _, err := os.Stat(manager.layoutPath()); err == nil {
			if _, err := manager.SaveLayout(manager.Layout()); err != nil {
				res.OK = false
				res.Message = err.Error()
				return res, withRepairPermissionHint(fmt.Errorf("布局文件写入自检失败: %w", err))
			}
			res.LayoutVerified = true
		}
	}
	if c.live != nil {
		if _, err := c.live.ensureScripts(true); err != nil {
			res.OK = false
			res.Message = err.Error()
			return res, withRepairPermissionHint(err)
		}
		c.live.refreshModels()
		c.live.broadcast()
	}
	res.OK = true
	if res.Message == "" {
		res.Message = "已修复数据目录权限"
	}
	return res, nil
}

// CancelRun stops the active upload for a profile. It is a no-op when nothing
// is running so the UI can call it defensively.
func (c *Core) CancelRun(id string) error {
	p, ok := c.profile(id)
	if !ok {
		return errors.New("profile 不存在")
	}
	if !p.running.Load() {
		return nil
	}
	p.cancelRun()
	return nil
}

func (c *Core) RunAll() {
	for _, p := range c.profileList() {
		if !p.snapshotMeta().Enabled || p.running.Load() || p.uploadError() != "" {
			continue
		}
		id := p.ID
		go func() {
			_ = c.runner.Run(id, "manual", false)
		}()
	}
}

func (c *Core) SetAllEnabled(enabled bool) {
	var failures []error
	for _, p := range c.profileList() {
		if err := p.setEnabled(enabled, true); err != nil {
			failures = append(failures, err)
		}
	}
	c.broadcastProfiles()
	if err := errors.Join(failures...); err != nil {
		c.notify("error", err.Error())
		return
	}
	c.notify("info", map[bool]string{true: "已恢复托盘暂停的自动上传", false: "已暂停自动上传"}[enabled])
}

func (c *Core) SetNxapiConsent(id string) error {
	p, ok := c.profile(id)
	if !ok {
		return errors.New("profile 不存在")
	}
	state, err := p.readState()
	if err != nil {
		return err
	}
	state["nxapiConsent"] = true
	if err := p.writeState(state); err != nil {
		return err
	}
	c.broadcastProfiles()
	return nil
}

func (c *Core) Start() {
	c.loadSettings()
	c.loadProfiles()
	// Load live.json before the UI starts its async state reads, then seed the
	// native UI synchronously before its first frame so a zero LiveSettings
	// snapshot can never overwrite the saved consent or layout choices.
	c.live.Init()
	c.ui.SyncLiveSettings()

	if runtime.GOOS == "darwin" {
		mygo.App.SetMenu(mygo.NewMenu([]*mygo.MenuItem{
			{Role: mygo.RoleAppMenu},
			{Role: mygo.RoleEditMenu},
			{Role: mygo.RoleWindowMenu},
		}))
	}

	if err := c.runtime.Ensure(); err != nil {
		log.Printf("运行时初始化失败: %v", err)
	}

	// Seed the native UI before its first frame so it opens on the stored
	// profiles instead of an empty state that is replaced a moment later.
	c.broadcastProfiles()
	c.broadcastRuntime()
	c.createWindow()
	c.ui.Start()
	c.createTray()
	c.startScheduler()
}

func (c *Core) createWindow() {
	// MyGo derives the macOS titlebar room from the traffic lights, so center
	// them in the same 44px row the Windows/Linux titlebar uses.
	var trafficLights *mygo.Point
	if runtime.GOOS == "darwin" {
		trafficLights = &mygo.Point{X: 20, Y: 16}
	}
	win := mygo.NewWindow(mygo.WindowOptions{
		Title:                "s3si",
		Width:                1120,
		Height:               760,
		MinWidth:             880,
		MinHeight:            600,
		StateKey:             "main",
		TitleBarStyle:        mygo.TitleBarHidden,
		TitleBarHeight:       44,
		TrafficLightPosition: trafficLights,
		BackgroundColor:      "light-dark(#f3f5f9, #0c0e13)",
		Content:              ui.View(c.ui.viewRoot),
	})
	win.OnClose(func(e *mygo.CloseEvent) {
		if quitting.Load() {
			return
		}
		e.PreventDefault()
		c.closeMainWindow(win)
	})
	c.win = win
	c.ui.attach(win)
}

func (c *Core) closeMainWindow(win interface {
	Hide()
	Minimize()
}) {
	if c.CloseAction() == closeActionQuit {
		c.Quit()
		return
	}
	if c.tray.Load() == nil {
		// A missing system tray must not strand the running app.
		win.Minimize()
		return
	}
	win.Hide()
}

// rebuildWindow recreates the main window so every label follows a newly
// chosen interface language. Signals that hold app state survive on AppUI.
func (c *Core) rebuildWindow() {
	old := c.win
	c.win = nil
	if old != nil {
		old.Destroy()
	}
	c.createWindow()
	if c.win != nil {
		c.win.Show()
		c.win.Focus()
	}
	c.broadcastProfiles()
	c.broadcastRuntime()
}

func (c *Core) createTray() {
	lang := c.Language()
	tray, err := mygo.NewTray(mygo.TrayOptions{
		Icon:           trayIcon,
		IconIsTemplate: true,
		ToolTip:        "s3si",
		Menu: mygo.NewMenu([]*mygo.MenuItem{
			{Label: uiText(lang, "tray.show"), Click: func(*mygo.MenuItem, *mygo.Window) { c.ShowMain() }},
			{Label: uiText(lang, "tray.runAll"), Click: func(*mygo.MenuItem, *mygo.Window) { go c.RunAll() }},
			mygo.Separator(),
			{Label: uiText(lang, "tray.pauseAll"), Click: func(*mygo.MenuItem, *mygo.Window) { go c.SetAllEnabled(false) }},
			{Label: uiText(lang, "tray.resumeAll"), Click: func(*mygo.MenuItem, *mygo.Window) { go c.SetAllEnabled(true) }},
			mygo.Separator(),
			{Role: mygo.RoleQuit},
		}),
	})
	if err != nil {
		log.Printf("托盘图标创建失败: %v", err)
		return
	}
	tray.OnClick(c.ShowMain)
	c.tray.Store(tray)
}

// rebuildTray recreates the tray menu so its labels follow the interface
// language. Existing tray items cannot be renamed in place.
func (c *Core) rebuildTray() {
	if tray := c.tray.Swap(nil); tray != nil {
		tray.Destroy()
	}
	c.createTray()
}

func (c *Core) ShowMain() {
	if c.win == nil {
		return
	}
	c.win.Show()
	c.win.Focus()
}

func (c *Core) startScheduler() {
	c.wg.Add(1)
	go func() {
		defer c.wg.Done()
		t := time.NewTicker(time.Second)
		defer t.Stop()
		for {
			select {
			case <-c.stopCh:
				return
			case now := <-t.C:
				c.schedule(now)
			}
		}
	}()
}

func (c *Core) schedule(now time.Time) {
	for _, p := range c.profileList() {
		m := p.snapshotMeta()
		if !m.Enabled || p.running.Load() {
			continue
		}
		if p.setupError() != "" {
			// Don't launch s3si.ts without an exporter key: it would prompt on
			// stdin. Clear the countdown so the UI shows that setup is needed.
			if m.NextRunAt != nil {
				p.updateMeta(func(mm *ProfileMeta) { mm.NextRunAt = nil })
			}
			continue
		}
		if m.NextRunAt == nil {
			n := now.Add(30 * time.Second)
			p.updateMeta(func(mm *ProfileMeta) { mm.NextRunAt = &n })
			continue
		}
		if now.Before(*m.NextRunAt) {
			continue
		}
		if !p.hasCredentials() {
			n := now.Add(time.Minute)
			p.updateMeta(func(mm *ProfileMeta) { mm.NextRunAt = &n })
			continue
		}
		id := p.ID
		go func() {
			if err := c.runner.Run(id, "schedule", false); err != nil && !errors.Is(err, errBusy) {
				log.Printf("定时上传 %s 失败: %v", id, err)
			}
		}()
	}
}

func (c *Core) broadcastRuntime() {
	c.emit("runtime", c.runtime.Info())
}

func (c *Core) Stop() {
	c.stopOnce.Do(func() {
		close(c.stopCh)
		for _, p := range c.profileList() {
			p.cancelRun()
		}
		c.login.CancelAll()
		c.runner.StopAll()
		if c.ui != nil {
			c.ui.Stop()
		}
		_ = c.live.Stop()
		if c.replay != nil {
			_ = c.replay.Stop()
		}
		if tray := c.tray.Swap(nil); tray != nil {
			tray.Destroy()
		}
	})
	c.wg.Wait()
}
