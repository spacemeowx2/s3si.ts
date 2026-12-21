package main

import (
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/updater"
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

const (
	viewProfiles = "profiles"
	viewLive     = "live"

	tabOverview = "overview"
	tabBattles  = "battles"
	tabSettings = "settings"

	liveTabDashboard = "dashboard"
	liveTabMatches   = "matches"
	liveTabLayout    = "layout"
	liveTabReplay    = "replay"
)

// AppUI is the native UI of the main window. It owns the window's signals and
// the actions that call the Service; the Core pushes changes through a sink
// that AppUI applies on the main thread.
type AppUI struct {
	core *Core
	svc  *Service

	mu  sync.Mutex
	win *mygo.Window
	ctx *ui.Context
	// lang is the language this build of the view was made in. Changing it
	// rebuilds the window, which is simpler and cheaper than binding every
	// label to a language signal.
	lang string

	appInfo AppInfo

	profiles *ui.Signal[[]ProfileView]
	selected *ui.Signal[string]
	upload   *ui.Signal[map[string]UploadProgress]

	matches            *ui.Signal[[]RecentMatch]
	matchesLoading     *ui.Signal[bool]
	feedbackMatch      *ui.Signal[*RecentMatch]
	experienceOpen     *ui.Signal[bool]
	experiencePrompted bool
	matchData          *ui.Signal[MatchDataSettings]
	runtime            *ui.Signal[RuntimeView]
	view               *ui.Signal[string]
	tab                *ui.Signal[string]
	now                *ui.Signal[int64]

	logs       *ui.Signal[[]LogEntry]
	logProfile string

	history        *ui.Signal[*HistoryView]
	historyLoading *ui.Signal[bool]
	historyError   *ui.Signal[string]
	historyFor     string
	historyGen     int
	detail         *ui.Signal[*BattleRecord]

	diagnosticsOpen *ui.Signal[bool]
	diagnosticsFor  string
	supportOpen     *ui.Signal[bool]
	supportProfile  string
	shortcutsOpen   *ui.Signal[bool]

	dismissed      map[string]bool
	dismissVersion *ui.Signal[int]
	nav            uiState

	// live state shared by the Live page and the sidebar entry
	liveStatus           *ui.Signal[*LiveStatus]
	replayStatus         *ui.Signal[*LiveStatus]
	replayBusy           *ui.Signal[string]
	replayLogs           *ui.Signal[[]LogEntry]
	liveInfo             *ui.Signal[*LiveInfo]
	liveSettings         *ui.Signal[*LiveSettings]
	liveSources          *ui.Signal[[]LiveSource]
	liveLogs             *ui.Signal[[]LogEntry]
	liveBusy             *ui.Signal[string]
	sourcesBusy          *ui.Signal[bool]
	layout               *ui.Signal[OverlayLayout]
	overlayHTML          string
	layoutEdit           *ui.Signal[bool]
	liveTab              *ui.Signal[string]
	editLiveConf         *ui.Signal[bool]
	liveAdvOpen          *ui.Signal[bool]
	translationGuideOpen *ui.Signal[bool]
	liveLogsOpen         *ui.Signal[bool]
	updateReady          *ui.Signal[bool]
	layoutGen            *ui.Signal[int]
	layoutTries          int
	layoutWeb            *mygo.WebView
	replayWeb            *mygo.WebView
	replayURL            string
	portDraft            *ui.Signal[string]
	offsetXDraft         *ui.Signal[string]
	offsetYDraft         *ui.Signal[string]
	saveGen              int
	sourcesGen           int

	// dialogs
	createOpen  *ui.Signal[bool]
	newName     *ui.Signal[string]
	createBusy  *ui.Signal[bool]
	consentOpen *ui.Signal[bool]
	consentFor  *ProfileView

	loginOpen  *ui.Signal[bool]
	loginState *ui.Signal[*LoginUpdate]
	loginFor   string
	manualURL  *ui.Signal[string]
	manualBusy *ui.Signal[bool]

	deleteOpen *ui.Signal[bool]
	deleteFor  *ProfileView
	deleteBusy *ui.Signal[bool]
	updateOpen *ui.Signal[bool]

	started  bool
	stopCh   chan struct{}
	stopOnce sync.Once
}

type uiState struct {
	DismissedQuickSetup []string `json:"dismissedQuickSetup,omitempty"`
	View                string   `json:"view,omitempty"`
	Tab                 string   `json:"tab,omitempty"`
	ProfileID           string   `json:"profileId,omitempty"`
}

func NewAppUI(core *Core, svc *Service) *AppUI {
	a := &AppUI{
		core:    core,
		svc:     svc,
		appInfo: svc.AppInfo(),
		lang:    core.Language(),

		profiles: ui.NewSignalFunc[[]ProfileView](nil, nil),
		selected: ui.NewSignal(""),
		upload:   ui.NewSignalFunc(map[string]UploadProgress{}, nil),

		matches:        ui.NewSignalFunc[[]RecentMatch](nil, nil),
		matchesLoading: ui.NewSignal(true),
		feedbackMatch:  ui.NewSignal[*RecentMatch](nil),
		experienceOpen: ui.NewSignal(false),
		matchData:      ui.NewSignal(MatchDataSettings{}),
		runtime:        ui.NewSignal(svc.Runtime()),
		view:           ui.NewSignal(viewProfiles),
		tab:            ui.NewSignal(tabOverview),
		now:            ui.NewSignal(time.Now().UnixMilli()),

		logs: ui.NewSignalFunc[[]LogEntry](nil, nil),

		history:        ui.NewSignalFunc[*HistoryView](nil, nil),
		historyLoading: ui.NewSignal(false),
		historyError:   ui.NewSignal(""),
		detail:         ui.NewSignalFunc[*BattleRecord](nil, nil),

		diagnosticsOpen: ui.NewSignal(false),
		supportOpen:     ui.NewSignal(false),
		shortcutsOpen:   ui.NewSignal(false),

		dismissed:      map[string]bool{},
		dismissVersion: ui.NewSignal(0),

		liveStatus:           ui.NewSignalFunc[*LiveStatus](nil, nil),
		replayStatus:         ui.NewSignalFunc[*LiveStatus](nil, nil),
		replayLogs:           ui.NewSignalFunc[[]LogEntry](nil, nil),
		replayBusy:           ui.NewSignal(""),
		liveInfo:             ui.NewSignalFunc[*LiveInfo](nil, nil),
		liveSettings:         ui.NewSignalFunc[*LiveSettings](nil, nil),
		liveSources:          ui.NewSignalFunc[[]LiveSource](nil, nil),
		liveLogs:             ui.NewSignalFunc[[]LogEntry](nil, nil),
		liveBusy:             ui.NewSignal(""),
		sourcesBusy:          ui.NewSignal(false),
		layout:               ui.NewSignal(OverlayLayout{Version: 1}),
		layoutEdit:           ui.NewSignal(false),
		layoutGen:            ui.NewSignal(0),
		liveTab:              ui.NewSignal(liveTabDashboard),
		editLiveConf:         ui.NewSignal(false),
		liveAdvOpen:          ui.NewSignal(false),
		translationGuideOpen: ui.NewSignal(false),
		liveLogsOpen:         ui.NewSignal(false),
		updateReady:          ui.NewSignal(false),
		portDraft:            ui.NewSignal("8765"),
		offsetXDraft:         ui.NewSignal("0"),
		offsetYDraft:         ui.NewSignal("0"),

		createOpen:  ui.NewSignal(false),
		newName:     ui.NewSignal(""),
		createBusy:  ui.NewSignal(false),
		consentOpen: ui.NewSignal(false),

		loginOpen:  ui.NewSignal(false),
		loginState: ui.NewSignalFunc[*LoginUpdate](nil, nil),
		manualURL:  ui.NewSignal(""),
		manualBusy: ui.NewSignal(false),

		deleteOpen: ui.NewSignal(false),
		deleteBusy: ui.NewSignal(false),
		updateOpen: ui.NewSignal(false),

		stopCh: make(chan struct{}),
	}

	a.loadUIState()
	a.SyncLiveSettings()
	layout := svc.LiveLayout()
	a.layout.Set(normalizeLayout(layout))
	a.overlayHTML, _ = svc.LiveOverlayHTML()

	views := svc.Profiles()
	a.profiles.Set(views)
	navView, navTab, navProfile := a.loadedNav()
	if navView != "" {
		a.view.Set(navView)
	}
	if navTab != "" {
		a.tab.Set(navTab)
	}
	if navProfile == "" && len(views) > 0 {
		navProfile = views[0].ID
	}
	a.selectProfileInitial(navProfile)
	return a
}

// SyncLiveSettings seeds the live signals synchronously from the manager so
// the first frame already holds the real live.json values. The async refresh
// can arrive later; until then a UI save must never write a zero struct.
func (a *AppUI) SyncLiveSettings() {
	settings := a.svc.LiveSettings()
	a.liveSettings.Set(&settings)
	a.portDraft.Set(intString(settings.Port))
	a.offsetXDraft.Set(intString(settings.OffsetX))
	a.offsetYDraft.Set(intString(settings.OffsetY))
}

func (a *AppUI) attach(win *mygo.Window) {
	a.mu.Lock()
	a.win = win
	a.mu.Unlock()
}

// Start loads the slower state off the first frame and starts the clock that
// keeps relative times and the live uptime fresh.
func (a *AppUI) Start() {
	a.started = true
	status := a.svc.LiveStatus()
	a.liveStatus.Set(&status)
	replay := a.svc.ReplayStatus()
	a.replayStatus.Set(&replay)
	a.refreshLiveSettings()
	go a.loadLiveState(a.sourcesGen)
	go a.loadRecentMatches()
	go a.loadMatchData(true)
	go a.tick()

}

func (a *AppUI) Stop() {
	a.stopOnce.Do(func() { close(a.stopCh) })
}

func (a *AppUI) tick() {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-a.stopCh:
			return
		case now := <-t.C:
			a.post(func() {
				a.now.Set(now.UnixMilli())
				ready := guiUpdateAvailable()
				if a.updateReady.Peek() != ready {
					a.updateReady.Set(ready)
				}
			})
		}
	}
}

func (a *AppUI) loadLiveState(sourcesGen int) {
	info := a.svc.LiveInfo()
	logs := a.svc.LiveLogs(600)
	replayLogs := a.core.replay.Logs(600)
	layout := a.svc.LiveLayout()
	html, _ := a.svc.LiveOverlayHTML()
	var sources []LiveSource
	if info.Supported && info.FFmpegPath != "" {
		if list, err := a.svc.LiveSources(false); err == nil {
			sources = list
		}
	}
	a.post(func() {
		if sourcesGen == a.sourcesGen {
			a.liveInfo.Set(&info)
			a.liveSources.Set(sources)
		}
		a.liveLogs.Set(logs)
		a.replayLogs.Set(replayLogs)
		a.layout.Set(normalizeLayout(layout))
		a.overlayHTML = html
		a.layoutGen.Set(a.layoutGen.Peek() + 1)

	})
}

func (a *AppUI) post(fn func()) {
	a.mu.Lock()
	w := a.win
	a.mu.Unlock()
	if w == nil || w.IsDestroyed() {
		return
	}
	w.Update(fn)
}

// ------------------------------------------------------------------ events

// Receive applies a Core change on the main thread. Core calls it from any
// goroutine.
func (a *AppUI) Receive(kind string, payload any) {
	if !a.started {
		// Tests apply changes at once, with no window to post to.
		a.applyEvent(kind, payload)
		return
	}
	a.mu.Lock()
	w := a.win
	a.mu.Unlock()
	if w == nil || w.IsDestroyed() {
		return
	}
	a.post(func() { a.applyEvent(kind, payload) })
}

func (a *AppUI) applyEvent(kind string, payload any) {
	switch kind {
	case "profiles":
		views, _ := payload.([]ProfileView)
		a.applyProfiles(views)
	case "runtime":
		if v, ok := payload.(RuntimeView); ok {
			a.runtime.Set(v)
		}
	case "upload":
		if progress, ok := payload.(UploadProgress); ok {
			a.setUploadProgress(progress)
		}
	case "notice":
		if n, ok := payload.(Notice); ok {
			a.toast(n.Kind, TB(a.lang, n.Message), "")
		}
	case "log":
		if entry, ok := payload.(LogEntry); ok && entry.ProfileID == a.logProfile {
			ls := a.logs.Peek()
			if len(ls) >= 600 {
				ls = ls[len(ls)-599:]
			}
			a.logs.Set(append(ls[:len(ls):len(ls)], entry))
		}
	case "live":
		if status, ok := payload.(LiveStatus); ok {
			prev := a.liveStatus.Peek()
			prevActive := prev != nil && prev.SourceKind != "file" && prev.Health != nil && prev.Health.Active
			nextActive := status.Health != nil && status.Health.Active
			newBattle := prevActive && nextActive && prev.Health.BattleID != 0 && status.Health.BattleID != 0 && prev.Health.BattleID != status.Health.BattleID
			if prevActive && !nextActive || newBattle {
				// The analyzer stops emitting at the result screen; give the
				// exporter and aligner a moment before reading the match list.
				a.after(1200*time.Millisecond, a.loadRecentMatches)
			}
			a.liveStatus.Set(&status)
			if status.EnvironmentOnly && prev != nil && prev.Running && !status.Running {
				// Preserve edits made while downloads were in progress.
				if cur := a.liveSettings.Peek(); cur != nil {
					next := *cur
					next.FFmpegPath = a.svc.LiveSettings().FFmpegPath
					a.liveSettings.Set(&next)
				}
				a.loadLiveSources(true)
			}
			if prev == nil || prev.State != status.State {
				go a.refreshLiveInfo()
			}
		}
	case "replay":
		if status, ok := payload.(LiveStatus); ok {
			if status.State == liveRunning && status.Running {
				// The native view must exist before the signal mounts its surface.
				a.syncReplayWeb(status)
			} else {
				a.destroyReplayWeb()
			}
			a.replayStatus.Set(&status)
		}
	case "liveLog", "replayLog":
		if entry, ok := payload.(LogEntry); ok {
			logs := a.liveLogs
			if kind == "replayLog" {
				logs = a.replayLogs
			}
			ls := logs.Peek()
			if len(ls) >= 600 {
				ls = ls[len(ls)-599:]
			}
			logs.Set(append(ls[:len(ls):len(ls)], entry))
		}
	case "login":
		if update, ok := payload.(LoginUpdate); ok {
			a.applyLogin(update)
		}
	}
}

func (a *AppUI) applyProfiles(views []ProfileView) {
	a.profiles.Set(views)
	current := a.selected.Peek()
	found := false
	for _, p := range views {
		if p.ID == current {
			found = true
			break
		}
	}
	if !found {
		next := ""
		if len(views) > 0 {
			next = views[0].ID
		}
		// The profile list can arrive after loadedNav restored a non-profile
		// workspace; keep that workspace while filling in the default profile.
		a.selectProfileInitial(next)
		if a.view.Peek() == "" {
			a.view.Set(viewProfiles)
		}
		a.rememberNav()
		return
	}
	if current != "" {
		a.loadHistory(current)
	}
}

func (a *AppUI) applyLogin(update LoginUpdate) {
	a.loginState.Set(&update)
	switch update.State {
	case "waiting", "verifying":
		a.loginFor = update.ProfileID
		a.loginOpen.Set(true)
	case "success":
		a.loginFor = update.ProfileID
		a.manualURL.Set("")
		a.loginOpen.Set(true)
		a.toast("success", T(a.lang, "login.successToast", nil), "")
		a.after(1400*time.Millisecond, func() {
			if st := a.loginState.Peek(); st != nil && st.State == "success" {
				a.loginOpen.Set(false)
			}
		})
	case "canceled":
		a.toast("info", TB(a.lang, update.Message), "")
		a.after(600*time.Millisecond, func() {
			if st := a.loginState.Peek(); st != nil && st.State == "canceled" {
				a.loginOpen.Set(false)
			}
		})
	case "error":
		a.loginOpen.Set(true)
		a.toast("error", TB(a.lang, update.Message), "")
	}
}

func (a *AppUI) after(d time.Duration, fn func()) {
	if a.ctx != nil {
		a.ctx.After(d, fn)
	}
}

// ------------------------------------------------------------------ helpers

func (a *AppUI) profileByID(id string) (ProfileView, bool) {
	if id == "" {
		return ProfileView{}, false
	}
	for _, p := range a.profiles.Peek() {
		if p.ID == id {
			return p, true
		}
	}
	return ProfileView{}, false
}

func (a *AppUI) profilePeek(id string) (ProfileView, bool) { return a.profileByID(id) }

// profileLive finds a profile while reading the profiles signal, for property
// bindings and Show conditions that must follow a run's progress.
func (a *AppUI) profileLive(id string) (ProfileView, bool) {
	if id == "" {
		return ProfileView{}, false
	}
	for _, p := range a.profiles.Get() {
		if p.ID == id {
			return p, true
		}
	}
	return ProfileView{}, false
}

func (a *AppUI) selectedProfile() (ProfileView, bool) {
	return a.profileLive(a.selected.Peek())
}

func (a *AppUI) selectProfileInitial(id string) {
	a.selected.Set(id)
	a.logProfile = id
	a.historyFor = id
	if id == "" {
		a.logs.Set(nil)
		a.history.Set(nil)
		return
	}
	a.logs.Set(a.svc.Logs(id, 600))
	// A profile can be opened while its upload is already in flight; the
	// event stream only carries changes from here on.
	a.setUploadProgress(a.svc.UploadProgress(id))
	a.loadHistory(id)
}

func (a *AppUI) selectProfile(id string) {
	a.selectProfileInitial(id)
	a.view.Set(viewProfiles)
	a.rememberNav()
}

func (a *AppUI) selectTab(tab string) {
	a.tab.Set(tab)
	if tab == tabBattles {
		a.loadHistory(a.selected.Peek())
	}
	a.rememberNav()
}

func (a *AppUI) loadHistory(id string) {
	if id == "" {
		a.history.Set(nil)
		a.historyLoading.Set(false)
		a.historyError.Set("")
		return
	}
	// A view test may select a profile before a window exists. Starting the
	// async read then races the temp folder's cleanup and can recreate a file
	// after the test ends; the real window loads history from applyProfiles.
	a.mu.Lock()
	win := a.win
	a.mu.Unlock()
	if win == nil {
		return
	}
	a.historyGen++
	gen := a.historyGen
	a.historyFor = id
	a.historyLoading.Set(true)
	a.historyError.Set("")
	go func() {
		view, err := a.svc.History(id, 60)
		a.post(func() {
			if gen != a.historyGen || a.selected.Peek() != id {
				return
			}
			a.historyLoading.Set(false)
			if err != nil {
				a.historyError.Set(err.Error())
				return
			}
			a.history.Set(&view)
		})
	}()
}

func (a *AppUI) refreshHistory() { a.loadHistory(a.selected.Peek()) }

func (a *AppUI) activeTab() string { return a.tab.Peek() }

func (a *AppUI) toast(kind, title, description string) {
	typ := ""
	if kind == "error" {
		typ = "error"
	}
	timeout := 4200 * time.Millisecond
	if kind == "error" {
		timeout = 7000 * time.Millisecond
	}
	if a.ctx == nil {
		return
	}
	a.ctx.Post(func() {
		a.ctx.AddToast(ui.Toast{
			Title:       title,
			Description: description,
			Type:        typ,
			Timeout:     timeout,
		})
	})
}

func (a *AppUI) toastAction(kind, title, label string, fn func()) {
	typ := ""
	if kind == "error" {
		typ = "error"
	}
	if a.ctx == nil {
		return
	}
	a.ctx.Post(func() {
		a.ctx.AddToast(ui.Toast{
			Title:    title,
			Type:     typ,
			Action:   label,
			OnAction: fn,
			Timeout:  9 * time.Second,
		})
	})
}

func (a *AppUI) notify(kind, message string) {
	a.toast(kind, message, "")
}

func (a *AppUI) report(err error) {
	if err == nil {
		return
	}
	a.toast("error", TB(a.lang, err.Error()), "")
}

func (a *AppUI) uiStatePath() string {
	return filepath.Join(a.core.DataDir(), "ui-state.json")
}

func (a *AppUI) loadUIState() {
	data, err := os.ReadFile(a.uiStatePath())
	if err != nil {
		return
	}
	var state uiState
	if err := json.Unmarshal(data, &state); err != nil {
		return
	}
	a.nav = state
	for _, id := range state.DismissedQuickSetup {
		a.dismissed[id] = true
	}
}

func (a *AppUI) loadedNav() (view, tab, profile string) {
	switch a.nav.View {
	case viewLive:
		view = viewLive
	case viewProfiles:
		view = viewProfiles
	}
	switch a.nav.Tab {
	case tabBattles:
		tab = tabBattles
	case tabSettings:
		tab = tabSettings
	case tabOverview:
		tab = tabOverview
	}
	if a.nav.ProfileID != "" {
		for _, p := range a.profiles.Peek() {
			if p.ID == a.nav.ProfileID {
				profile = p.ID
				break
			}
		}
	}
	return
}

func (a *AppUI) rememberNav() {
	a.nav.View = a.view.Peek()
	a.nav.Tab = a.tab.Peek()
	a.nav.ProfileID = a.selected.Peek()
	ids := make([]string, 0, len(a.dismissed))
	for key := range a.dismissed {
		ids = append(ids, key)
	}
	sort.Strings(ids)
	a.nav.DismissedQuickSetup = ids
	_ = writeJSONAtomic(a.uiStatePath(), a.nav, 0o600)
}

func (a *AppUI) dismissQuickSetup(id string) {
	a.dismissed[id] = true
	a.dismissVersion.Set(a.dismissVersion.Peek() + 1)
	ids := make([]string, 0, len(a.dismissed))
	for key := range a.dismissed {
		ids = append(ids, key)
	}
	sort.Strings(ids)
	a.nav.DismissedQuickSetup = ids
	a.rememberNav()
}

func (a *AppUI) quickSetupVisible(p ProfileView) bool {
	a.dismissVersion.Get()
	if a.dismissed[p.ID] {
		return false
	}
	return (!p.HasGToken && p.TokenFile == "") || p.SetupError != ""
}

// profileStatus is the web UI's status ladder, in Go.
type profileStatusInfo struct {
	Tone   string
	Label  string
	Detail string
}

func (a *AppUI) setUploadProgress(progress UploadProgress) {
	if progress.ProfileID == "" {
		return
	}
	current := a.upload.Peek()
	next := make(map[string]UploadProgress, len(current)+1)
	for id, value := range current {
		next[id] = value
	}
	next[progress.ProfileID] = progress
	a.upload.Set(next)
}

// uploadFor returns the progress strip only while the tracker says the run is
// still in a counted phase; a finished run keeps its last snapshot, which the
// console shows through the normal status instead.
func (a *AppUI) uploadFor(id string) *UploadProgress {
	progress, ok := a.upload.Get()[id]
	if !ok || !progress.Active {
		return nil
	}
	return &progress
}

var uploadPhaseKeys = map[string]string{
	uploadPhaseAuth:             "upload.phase.auth",
	uploadPhaseFetching:         "upload.phase.fetching",
	uploadPhaseChecking:         "upload.phase.checking",
	uploadPhaseExportingFile:    "upload.phase.exporting_file",
	uploadPhaseUploadingStatInk: "upload.phase.uploading_stat_ink",
	uploadPhaseUploadingCoop:    "upload.phase.uploading_coop",
}

var uploadShortKeys = map[string]string{
	uploadPhaseAuth:             "upload.short.auth",
	uploadPhaseFetching:         "upload.short.fetching",
	uploadPhaseChecking:         "upload.short.checking",
	uploadPhaseExportingFile:    "upload.short.exporting_file",
	uploadPhaseUploadingStatInk: "upload.short.uploading_stat_ink",
	uploadPhaseUploadingCoop:    "upload.short.uploading_coop",
}

var uploadTargetKeys = map[string]string{
	uploadTargetNintendo: "upload.target.nintendo",
	uploadTargetSplatnet: "upload.target.splatnet",
	uploadTargetStatInk:  "upload.target.stat_ink",
	uploadTargetFile:     "upload.target.file",
}

var uploadDetailKeys = map[string]string{
	uploadPhaseAuth:             "upload.detail.auth",
	uploadPhaseFetching:         "upload.detail.fetching",
	uploadPhaseChecking:         "upload.detail.checking",
	uploadPhaseExportingFile:    "upload.detail.exporting_file",
	uploadPhaseUploadingStatInk: "upload.detail.uploading_stat_ink",
	uploadPhaseUploadingCoop:    "upload.detail.uploading_coop",
}

func (a *AppUI) uploadPhaseLabel(progress UploadProgress) string {
	key := uploadPhaseKeys[progress.Phase]
	if key == "" {
		key = "upload.phase.fetching"
	}
	return T(a.lang, key, nil)
}

func (a *AppUI) uploadTargetLabel(progress UploadProgress) string {
	key := uploadTargetKeys[progress.Target]
	if key == "" {
		return ""
	}
	return T(a.lang, key, nil)
}

func (a *AppUI) uploadHeadline(progress UploadProgress) string {
	phase := a.uploadPhaseLabel(progress)
	if progress.Total > 0 {
		return phase + " · " + T(a.lang, "upload.count", map[string]any{
			"current": progress.Current,
			"total":   progress.Total,
			"percent": progress.Percent,
		})
	}
	return phase + "…"
}

func (a *AppUI) uploadShortLabel(progress UploadProgress) string {
	if progress.Total > 0 {
		return intString(progress.Current) + "/" + intString(progress.Total)
	}
	key := uploadShortKeys[progress.Phase]
	if key == "" {
		key = "upload.short.fetching"
	}
	return T(a.lang, key, nil)
}

func (a *AppUI) uploadDetail(progress UploadProgress) string {
	message := strings.TrimSpace(progress.Message)
	if message != "" {
		if parsed, err := url.Parse(message); err == nil && (parsed.Scheme == "http" || parsed.Scheme == "https") {
			return parsed.Host + parsed.Path
		}
		return message
	}
	key := uploadDetailKeys[progress.Phase]
	if key == "" {
		key = "upload.detail.generic"
	}
	return T(a.lang, key, nil)
}

func (a *AppUI) profileStatus(p ProfileView) profileStatusInfo {
	switch {
	case p.Running:
		detail := T(a.lang, "status.uploading.detail", nil)
		if progress := a.uploadFor(p.ID); progress != nil {
			detail = a.uploadHeadline(*progress)
		}
		return profileStatusInfo{"run", T(a.lang, "status.uploading.label", nil), detail}
	case !p.Enabled:
		return profileStatusInfo{"idle", T(a.lang, "status.paused.label", nil), T(a.lang, "status.paused.detail", nil)}
	case !profileHasCredentials(p):
		return profileStatusInfo{"warn", T(a.lang, "status.notLoggedIn.label", nil), T(a.lang, "status.notLoggedIn.detail", nil)}
	case !p.HasGToken && p.TokenFile == "":
		return profileStatusInfo{"warn", T(a.lang, "status.waitingToken.label", nil), T(a.lang, "status.waitingToken.detail", nil)}
	case p.SetupError != "":
		return profileStatusInfo{"warn", T(a.lang, "status.waitingSetup.label", nil), TB(a.lang, p.SetupError)}
	case p.LastError != "":
		return profileStatusInfo{"error", T(a.lang, "status.lastFailed.label", nil), TB(a.lang, p.LastError)}
	case p.LastSuccessAt != "":
		return profileStatusInfo{"ok", T(a.lang, "status.ok.label", nil), T(a.lang, "status.ok.detail", nil)}
	default:
		return profileStatusInfo{"idle", T(a.lang, "status.ready.label", nil), T(a.lang, "status.ready.detail", nil)}
	}
}

func (a *AppUI) profileSubtitle(p ProfileView) string {
	status := a.profileStatus(p)
	now := time.UnixMilli(a.now.Get())
	switch {
	case status.Tone == "run":
		if progress := a.uploadFor(p.ID); progress != nil {
			return a.uploadShortLabel(*progress)
		}
		return T(a.lang, "nav.uploading", nil)
	case p.SetupError != "":
		return T(a.lang, "nav.waitingSetup", nil)
	case p.LastSuccessAt != "":
		return T(a.lang, "nav.lastUploadRelative", map[string]any{"time": fmtRelative(a.lang, p.LastSuccessAt, now)})
	default:
		return status.Label
	}
}

func (a *AppUI) liveNavSubtitle() string {
	status := a.liveStatus.Get()
	if status == nil {
		return T(a.lang, "live.navSubtitleIdle", nil)
	}
	if status.SourceKind != "file" && status.State == liveRunning && status.Health != nil && status.Health.Active {
		return T(a.lang, "live.navSubtitleActive", map[string]any{"kills": status.Health.Kills, "deaths": status.Health.Deaths})
	}
	if status.State == livePreparing || status.State == liveStarting {
		return a.liveStateLabel(status.State)
	}
	if status.Running {
		return T(a.lang, "live.navSubtitleRunning", map[string]any{"time": fmtLiveDuration(float64(status.UptimeSeconds))})
	}
	return a.liveStateLabel(status.State)
}

func (a *AppUI) liveStateLabel(state string) string {
	switch state {
	case livePreparing:
		return T(a.lang, "live.state.preparing", nil)
	case liveStarting:
		return T(a.lang, "live.state.starting", nil)
	case liveRunning:
		return T(a.lang, "live.state.running", nil)
	case liveReconnecting:
		return T(a.lang, "live.state.reconnecting", nil)
	case liveError:
		return T(a.lang, "live.state.error", nil)
	default:
		return T(a.lang, "live.state.stopped", nil)
	}
}

func (a *AppUI) liveTone(state string) string {
	switch state {
	case liveRunning:
		return "ok"
	case livePreparing, liveStarting:
		return "run"
	case liveReconnecting:
		return "warn"
	case liveError:
		return "error"
	default:
		return "idle"
	}
}

// ------------------------------------------------------------------ view

func (a *AppUI) viewRoot() {
	a.mu.Lock()
	a.lang = a.core.Language()
	a.ctx = ui.Current()
	ctx := a.ctx
	a.mu.Unlock()

	ctx.SetThemes(appLightTheme(), appDarkTheme())
	ctx.Root().Style(s.Background(s.Palette.Background))

	ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill)).Children(func() {
		backgroundGlow()
		a.titleBar()
		ui.Row().Style(s.Width(s.Fill), s.Grow(1), s.Align(s.Stretch)).Children(func() {
			a.sidebar()
			ui.Box().Style(styleMain).Children(func() { a.mainPane() })
		})
	})

	a.installShortcuts()
	a.dialogs()
}

// Base padding of the custom title bar, matching the React layout and the
// sidebar/main edges. The system controls' own room comes on top of it.
const (
	titleBarPadLeft  = 18
	titleBarPadRight = 10
)

// titleBarInsets returns the custom title bar's left and right padding for the
// room mygo reports for the system window controls. macOS draws its traffic
// lights on the left (TitleBar.Left), Windows draws three 46-DIP caption
// buttons on the right (TitleBar.Right = 138), and Linux reports whichever
// buttons gtk-decoration-layout places on either side. A zero bar (the
// Tester, or full screen where the controls hide) keeps just the base padding.
func titleBarInsets(bar ui.TitleBar) (left, right float32) {
	return bar.Left + titleBarPadLeft, bar.Right + titleBarPadRight
}

func (a *AppUI) titleBar() {
	bar := ui.Current().TitleBar()
	ui.Row().DragWindow().Style(s.Dynamic(func() s.Attr {
		b := bar.Get()
		left, right := titleBarInsets(b)
		return s.Of(
			s.Width(s.Fill), s.Height(44), s.NoShrink(true),
			s.Direction(s.Horizontal), s.Align(s.Center), s.Gap(16),
			s.Padding(0, right, 0, left),
			s.Background(s.Palette.Background),
			s.BorderWidth(0, 0, 1, 0), s.BorderColor(s.Palette.Border),
		)
	})).Children(func() {
		ui.Row().Style(s.Direction(s.Horizontal), s.Gap(9), s.Align(s.Center)).Children(func() {
			if src := loadAppIcon(); src != nil {
				ui.Image(src).Style(
					s.Width(24), s.Height(24), s.Radius(7),
					s.Shadow(s.BoxShadow{Y: 2, Blur: 8, Color: s.RGBA(18, 24, 40, 0.18)}),
				)
			}
			ui.Text("s3si").Style(s.FontSize(15), s.FontWeight(s.Bold), s.LetterSpacing(0.2))
			ui.Text(T(a.lang, "app.brandSub", nil)).Style(
				s.FontSize(11.5), s.TextColor(dimText()), s.PaddingLeft(9),
				s.BorderWidth(0, 0, 0, 1), s.BorderColor(s.Palette.BorderStrong),
				s.NoWrap(true),
			)
		})
		ui.Spacer()
		ui.Row().Style(styleRow).Children(func() {
			ui.Box().Style(s.Width(30), s.Height(30)).Children(func() {
				iconButton(T(a.lang, "app.settingsTitle", nil), iconSettings, a.openUpdate)
				ui.Show(func() bool { return a.updateReady.Get() }, func() {
					ui.Box().Style(
						s.Position(s.Absolute), s.Top(5), s.Right(5),
						s.Width(6), s.Height(6), s.Radius(3),
						s.Background(s.Palette.Accent),
						s.Shadow(s.BoxShadow{Spread: 2, Color: accentSoft()}),
					).IgnoreInput(true)
				})
			})
		})
	})
}

func (a *AppUI) sidebar() {
	ui.Column().Style(styleSidebar).Children(func() {
		// live tools section
		ui.Column().Style(s.Width(s.Fill), s.Gap(6)).Children(func() {
			sidebarSectionLabel(T(a.lang, "nav.sectionLive", nil))
			a.analyzerNavEntry(false)
			a.analyzerNavEntry(true)
		})

		// accounts section: count and import, then the profile list
		ui.Row().Style(
			s.Width(s.Fill), s.MarginTop(10), s.Padding(2, 8), s.Gap(8),
			s.Direction(s.Horizontal), s.Align(s.Center), s.Justify(s.SpaceBetween),
		).Children(func() {
			ui.Text(func() string {
				label := T(a.lang, "nav.sectionAccounts", nil)
				if count := len(a.profiles.Get()); count > 0 {
					return label + " · " + intString(count)
				}
				return label
			}).Style(
				s.FontSize(11.5), s.FontWeight(s.Semibold), s.LetterSpacing(0.55),
				s.TextColor(dimText()), s.NoWrap(true),
			)
			iconButton(T(a.lang, "nav.importTitle", nil), iconDownload, a.importProfile)
		})

		ui.ScrollView().Style(s.Grow(1), s.Width(s.Fill), s.Radius(8)).Children(func() {
			ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				ui.For(a.profiles, func(p ProfileView) string { return p.ID }, func(p ProfileView) {
					a.profileRow(p)
				})
				ui.Show(func() bool { return len(a.profiles.Get()) == 0 }, func() {
					ui.Column().Style(s.Padding(12), s.Gap(4)).Children(func() {
						ui.Text(T(a.lang, "nav.noProfilesTitle", nil)).Style(styleBold)
						ui.Text(T(a.lang, "nav.noProfilesHint", nil)).Style(styleSmallMuted)
					})
				})
			})
		})

		ui.Button("").Label(T(a.lang, "nav.newProfile", nil)).Style(
			s.Width(s.Fill), s.Height(40), s.Radius(12), s.Align(s.Center), s.Justify(s.Center),
			s.Background(s.Transparent), s.BorderWidth(1), s.BorderStyle(s.Dashed),
			s.BorderColor(s.Palette.BorderStrong),
			s.TextColor(s.Palette.TextMuted), s.FontSize(13), s.FontWeight(s.Semibold),
			s.Hover(s.Background(accentSoft()), s.BorderColor(s.LightDark(s.RGBA(255, 92, 141, 0.55), s.RGBA(255, 92, 141, 0.55))), s.TextColor(accentInk())),
		).OnClick(func() {
			a.newName.Set("")
			a.createOpen.Set(true)
		}).Children(func() {
			ui.Box().Style(
				s.Width(21), s.Height(21), s.Radius(6), s.Align(s.Center), s.Justify(s.Center),
				s.Background(s.Palette.SurfacePressed),
			).Children(func() { ui.Icon(iconPlus).Style(icon14) })
			ui.Text(T(a.lang, "nav.newProfile", nil))
		})

		ui.Row().Style(
			s.Width(s.Fill), s.Padding(8, 6, 0, 6), s.Direction(s.Horizontal), s.Align(s.Center), s.Justify(s.SpaceBetween),
			s.BorderWidth(1, 0, 0, 0), s.BorderColor(s.Palette.Border),
		).Children(func() {
			ui.Button("").Label(T(a.lang, "support.button", nil)).Style(styleTextButton, s.FontSize(11.5), s.TextColor(dimText())).OnClick(func() {
				profileID := ""
				if a.view.Peek() == viewProfiles {
					profileID = a.selected.Peek()
				}
				a.openSupport(profileID)
			}).Children(func() {
				ui.Icon(iconUpload).Style(icon14)
				ui.Text(T(a.lang, "support.button", nil))
			})
			if a.appInfo.Version != "" {
				ui.Text("v"+a.appInfo.Version).Style(s.FontSize(10.5), s.Font("monospace"), s.TextColor(dimText()))
			}
		})
	})
}

func sidebarSectionLabel(label string) ui.Element {
	return ui.Text(label).Style(
		s.FontSize(11.5), s.FontWeight(s.Semibold), s.LetterSpacing(0.55),
		s.TextColor(dimText()), s.Padding(2, 8, 0, 8), s.NoWrap(true),
	)
}

func (a *AppUI) liveNavActive() bool {
	return a.view.Get() == viewLive && a.liveTab.Get() != liveTabReplay
}

func (a *AppUI) profileRowActive(id string) bool {
	return a.view.Get() == viewProfiles && a.selected.Get() == id
}

func (a *AppUI) analyzerNavEntry(replay bool) {
	title, glyph, status := "live.navTitle", iconBroadcast, a.liveStatus
	selectPage, subtitle := a.selectLive, a.liveNavSubtitle
	if replay {
		title, glyph, status = "live.tabs.replay", iconPlay, a.replayStatus
		selectPage = func() { a.selectLiveTab(liveTabReplay); a.view.Set(viewLive); a.rememberNav(); go a.refreshLiveInfo() }
		subtitle = func() string {
			st := status.Get()
			if st == nil {
				return a.liveStateLabel(liveStopped)
			}
			if st.Running && st.State == liveRunning {
				return T(a.lang, "live.navSubtitleRunning", map[string]any{"time": fmtLiveDuration(float64(st.UptimeSeconds))})
			}
			return a.liveStateLabel(st.State)
		}
	}
	ui.Row().Style(
		s.Width(s.Fill), s.Padding(9, 10), s.Radius(12), s.Gap(11),
		s.Direction(s.Horizontal), s.Align(s.Center), s.Cursor(s.CursorPointer),
		s.Overflow(s.Clip),
		s.Dynamic(func() s.Attr {
			if a.view.Get() == viewLive && (a.liveTab.Get() == liveTabReplay) == replay {
				return s.Of(
					s.Background(s.Palette.Surface),
					s.BorderWidth(1), s.BorderColor(s.Palette.BorderStrong),
					cardShadow,
				)
			}
			return s.Of(s.Background(s.Transparent), s.BorderWidth(1), s.BorderColor(s.Transparent))
		}),
		s.Hover(s.Background(s.LightDark(s.RGBA(255, 255, 255, 0.65), s.RGBA(255, 255, 255, 0.06)))),
	).OnClick(selectPage).Children(func() {
		ui.Box().Style(
			s.Width(34), s.Height(34), s.Radius(10), s.Align(s.Center), s.Justify(s.Center),
			s.NoShrink(true), s.Background(accentSoft()),
		).Children(func() {
			ui.Icon(glyph).Style(icon16, s.TextColor(accentInk()))
		})
		ui.Column().Style(s.Gap(2), s.Grow(1), s.MinWidth(0)).Children(func() {
			ui.Text(T(a.lang, title, nil)).Style(s.FontSize(13), s.FontWeight(s.Semibold), s.NoWrap(true))
			ui.Text(subtitle).Style(
				s.FontSize(11), s.TextColor(dimText()), s.NoWrap(true), s.Ellipsis("…"),
			)
		})
		statusDotFunc(func() string {
			st := status.Get()
			if st == nil {
				return "idle"
			}
			return a.liveTone(st.State)
		})
	})
}
func (a *AppUI) profileRow(p ProfileView) {
	ui.Row().Style(
		s.Width(s.Fill), s.Padding(9, 10), s.Radius(12), s.Gap(11),
		s.Direction(s.Horizontal), s.Align(s.Center), s.Cursor(s.CursorPointer),
		s.Dynamic(func() s.Attr {
			if a.profileRowActive(p.ID) {
				return s.Of(
					s.Background(s.Palette.Surface),
					s.BorderWidth(1), s.BorderColor(s.Palette.BorderStrong),
					cardShadow,
				)
			}
			return s.Of(s.Background(s.Transparent), s.BorderWidth(1), s.BorderColor(s.Transparent))
		}),
		s.Hover(s.Background(s.LightDark(s.RGBA(255, 255, 255, 0.65), s.RGBA(255, 255, 255, 0.06)))),
	).OnClick(func() { a.selectProfile(p.ID) }).Children(func() {
		avatarFor(p)
		ui.Column().Style(s.Gap(2), s.Grow(1), s.MinWidth(0)).Children(func() {
			ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center), s.Gap(6)).Children(func() {
				ui.Text(p.Name).Style(s.FontSize(13.5), s.FontWeight(s.Semibold), s.NoWrap(true), s.Grow(1))
				ui.Dynamic(func() { statusDot(a.profileStatus(p).Tone) })
			})
			ui.Text(func() string { return a.profileSubtitle(p) }).Style(
				s.FontSize(11.5), s.TextColor(dimText()), s.NoWrap(true),
			)
		})
		if p.Running {
			ui.Spinner().Style(s.Width(14), s.Height(14), s.NoShrink(true))
		}
	})
}

func (a *AppUI) mainPane() {
	ui.Show(func() bool { return a.view.Get() == viewLive }, a.livePage, func() {
		ui.Dynamic(func() {
			id := a.selected.Get()
			p, ok := a.profileByID(id)
			if !ok {
				a.emptyState()
				return
			}
			a.profileWorkspace(p)
		})
	})
}

func (a *AppUI) selectLive() {
	if a.liveTab.Peek() == liveTabReplay {
		a.selectLiveTab(liveTabDashboard)
	}
	a.view.Set(viewLive)
	a.rememberNav()
	go a.refreshLiveInfo()
}

func (a *AppUI) emptyState() {
	ui.Column().Style(
		styleScroll, s.Align(s.Center), s.Justify(s.Center), s.Gap(2),
		s.Padding(32), s.MaxWidth(480), s.AlignSelf(s.Center),
		// The landing page is centered against the full window. The main pane
		// starts after the sidebar, so shift its painted center back by half that width.
		s.Translate(-sidebarWidth/2, 0),
	).Children(func() {
		emptyIllustration()
		ui.Text(T(a.lang, "nav.emptyTitle", nil)).Style(styleH1, s.MarginTop(22))
		ui.Text(T(a.lang, "nav.emptyHint", nil)).Style(
			s.FontSize(13), s.TextColor(s.Palette.TextMuted), s.TextAlign(s.Center), s.Wrap(true), s.MarginTop(10),
		)
		ui.Row().Style(styleRow, s.MarginTop(24)).Children(func() {
			ui.Button("").Label(T(a.lang, "nav.newProfile", nil)).Style(stylePrimaryButton).OnClick(func() {
				a.newName.Set("")
				a.createOpen.Set(true)
			}).Children(func() {
				ui.Icon(iconPlus).Style(icon16)
				ui.Text(T(a.lang, "nav.newProfile", nil))
			})
			ui.Button("").Label(T(a.lang, "nav.importConfig", nil)).Style(styleButton).OnClick(a.importProfile).Children(func() {
				ui.Icon(iconDownload).Style(icon16)
				ui.Text(T(a.lang, "nav.importConfig", nil))
			})
		})
	})
}

// ------------------------------------------------------------------ actions

func (a *AppUI) importProfile() {
	go func() {
		p, err := a.svc.ImportProfile()
		if err != nil {
			a.post(func() {
				if !isCancelError(err) {
					a.report(err)
				}
			})
			return
		}
		a.post(func() {
			a.selectProfile(p.ID)
			a.selectTab(tabOverview)
		})
	}()
}

func isCancelError(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return errors.Is(err, errLiveCanceled) || containsCancel(msg)
}

func containsCancel(msg string) bool {
	low := make([]rune, 0, len(msg))
	for _, r := range msg {
		if r >= 'A' && r <= 'Z' {
			r += 'a' - 'A'
		}
		low = append(low, r)
	}
	s := string(low)
	return containsFold(s, "cancel") || containsFold(s, "取消")
}

func containsFold(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

func (a *AppUI) openUpdate() {
	a.loadMatchData(false)
	a.updateOpen.Set(true)
}

func (a *AppUI) changeLanguage(pref string) {
	if !isLanguagePreference(pref) {
		return
	}
	go func() {
		err := a.svc.SetLanguage(pref)
		if err != nil {
			a.post(func() { a.report(err) })
			return
		}
		a.post(func() {
			a.toast("success", T(a.lang, "update.languageUpdated", nil), "")
			a.after(0, func() {
				if a.core != nil {
					a.core.rebuildWindow()
				}
			})
		})
	}()
}

func (a *AppUI) changeLoginMode(mode string) {
	go func() {
		if err := a.svc.SetLoginMode(mode); err != nil {
			a.post(func() { a.report(err) })
		} else {
			a.post(func() { a.toast("success", T(a.lang, "update.settingsSaved", nil), "") })
		}
	}()
}

func (a *AppUI) changeCloseAction(action string) {
	go func() {
		if err := a.svc.SetCloseAction(action); err != nil {
			a.post(func() { a.report(err) })
		} else {
			a.post(func() { a.toast("success", T(a.lang, "update.settingsSaved", nil), "") })
		}
	}()
}

func (a *AppUI) runProfileAction(fn func() error, success string) {
	go func() {
		err := fn()
		a.post(func() {
			if err != nil {
				a.report(err)
				return
			}
			if success != "" {
				a.toast("success", success, "")
			}
		})
	}()
}

func intString(v int) string {
	if v == 0 {
		return "0"
	}
	neg := v < 0
	if neg {
		v = -v
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func (a *AppUI) toggleProfileEnabled(id string) {
	p, ok := a.profileLive(id)
	if !ok {
		return
	}
	a.setProfileEnabled(id, !p.Enabled, true)
}

func (a *AppUI) setProfileEnabled(id string, enabled bool, undo bool) {
	views := a.profiles.Peek()
	for i := range views {
		if views[i].ID == id {
			views[i].Enabled = enabled
			break
		}
	}
	a.profiles.Set(views)
	go func() {
		err := a.svc.SetEnabled(id, enabled)
		a.post(func() {
			if err != nil {
				views := a.profiles.Peek()
				for i := range views {
					if views[i].ID == id {
						views[i].Enabled = !enabled
						break
					}
				}
				a.profiles.Set(views)
				a.report(err)
				return
			}
			if !undo {
				return
			}
			message := T(a.lang, "nav.pausedToast", nil)
			if enabled {
				message = T(a.lang, "nav.resumedToast", nil)
			}
			a.toastAction("success", message, T(a.lang, "common.undo", nil), func() {
				a.setProfileEnabled(id, !enabled, false)
			})
		})
	}()
}

func (a *AppUI) anyModal() bool {
	return a.createOpen.Peek() || a.consentOpen.Peek() || a.loginOpen.Peek() ||
		a.deleteOpen.Peek() || a.updateOpen.Peek() || a.diagnosticsOpen.Peek() ||
		a.liveAdvOpen.Peek() || a.liveLogsOpen.Peek() ||
		a.shortcutsOpen.Peek() || a.detail.Peek() != nil
}

func guiUpdateAvailable() (ready bool) {
	defer func() {
		if recover() != nil {
			ready = false
		}
	}()
	return updater.AvailableVersion() != ""
}

func kbd(text string) ui.Element {
	return ui.Row().Style(
		s.Height(18), s.MinWidth(18), s.Padding(0, 5), s.Radius(5),
		s.BorderWidth(1), s.BorderColor(s.Palette.BorderStrong),
		s.Background(s.Palette.SurfaceHover), s.TextColor(dimText()),
		s.AlignSelf(s.Center), s.Align(s.Center), s.Justify(s.Center),
	).Children(func() {
		ui.Text(text).Style(
			s.Font("monospace"), s.FontSize(10.5), s.FontWeight(s.Semibold),
			s.TextAlign(s.Center),
		)
	})
}

func (a *AppUI) shortcutsDialog() {
	ui.Dialog(a.shortcutsOpen, func(panel ui.Element) {
		panel.Label(T(a.lang, "shortcuts.title", nil))
		panel.Style(s.Width(480), s.Radius(20))
		panel.FocusRing(false)
		ui.Column().Style(s.Width(s.Fill), s.Gap(2)).Children(func() {
			ui.Text(T(a.lang, "shortcuts.title", nil)).Style(styleH2)
			ui.Text(T(a.lang, "shortcuts.subtitle", nil)).Style(styleSmallMuted, s.MarginBottom(10))
			shortcutRow(T(a.lang, "shortcuts.newProfile", nil), ui.ShortcutText(ui.Cmd, ui.KeyN))
			shortcutRow(T(a.lang, "shortcuts.live", nil), ui.ShortcutText(ui.Cmd, ui.KeyL))
			shortcutRow(T(a.lang, "shortcuts.tabs", nil), ui.ShortcutText(ui.Cmd, ui.Key1)+" / "+ui.ShortcutText(ui.Cmd, ui.Key2)+" / "+ui.ShortcutText(ui.Cmd, ui.Key3))
			shortcutRow(T(a.lang, "shortcuts.upload", nil), ui.ShortcutText(ui.Cmd, ui.KeyEnter))
			shortcutRow(T(a.lang, "shortcuts.profileList", nil), "↑ / ↓")
			shortcutRow(T(a.lang, "shortcuts.help", nil), "?")
			shortcutRow(T(a.lang, "shortcuts.escape", nil), "esc")
			ui.Text(T(a.lang, "shortcuts.note", nil)).Style(
				s.FontSize(11), s.TextColor(dimText()), s.Wrap(true), s.LineHeight(1.6), s.MarginTop(12),
			)
		})
	})
}

func shortcutRow(label, keys string) ui.Element {
	return ui.Row().Style(
		s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center),
		s.Justify(s.SpaceBetween), s.Gap(16), s.Padding(8, 2),
		s.BorderWidth(0, 0, 1, 0), s.BorderColor(s.Palette.Border),
	).Children(func() {
		ui.Text(label).Style(s.FontSize(12.5), s.TextColor(s.Palette.TextMuted))
		ui.Row().Style(s.Direction(s.Horizontal), s.Gap(4), s.NoShrink(true)).Children(func() {
			for _, part := range strings.Split(keys, " / ") {
				kbd(part)
			}
		})
	})
}

func (a *AppUI) installShortcuts() {
	ui.Shortcut(ui.Cmd, ui.KeyN, func() {
		if a.anyModal() {
			return
		}
		a.newName.Set("")
		a.createOpen.Set(true)
	})
	ui.Shortcut(ui.Cmd, ui.KeyL, func() {
		if a.anyModal() {
			return
		}
		a.selectLive()
	})
	ui.Shortcut(ui.Cmd, ui.Key1, func() {
		if a.anyModal() || a.selected.Peek() == "" {
			return
		}
		a.selectTab(tabOverview)
	})
	ui.Shortcut(ui.Cmd, ui.Key2, func() {
		if a.anyModal() || a.selected.Peek() == "" {
			return
		}
		a.selectTab(tabBattles)
	})
	ui.Shortcut(ui.Cmd, ui.Key3, func() {
		if a.anyModal() || a.selected.Peek() == "" {
			return
		}
		a.selectTab(tabSettings)
	})
	ui.Shortcut(ui.Cmd, ui.KeyEnter, func() {
		if a.anyModal() || ui.Current().FocusTakesText() {
			return
		}
		p, ok := a.profileLive(a.selected.Peek())
		if !ok {
			return
		}
		if p.Running {
			a.runProfileAction(func() error { return a.svc.CancelRun(p.ID) }, T(a.lang, "profile.canceledToast", nil))
		} else if p.SetupError == "" && profileHasCredentials(p) {
			a.runProfileAction(func() error { return a.svc.RunNow(p.ID) }, "")
		}
	})
	ui.Shortcut(ui.Shift, ui.KeySlash, func() {
		if a.anyModal() || ui.Current().FocusTakesText() {
			return
		}
		a.shortcutsOpen.Set(true)
	})
	ui.Shortcut(0, ui.KeyDown, func() {
		if a.anyModal() || ui.Current().FocusTakesText() || a.view.Peek() != viewProfiles {
			return
		}
		a.stepProfile(1)
	})
	ui.Shortcut(0, ui.KeyUp, func() {
		if a.anyModal() || ui.Current().FocusTakesText() || a.view.Peek() != viewProfiles {
			return
		}
		a.stepProfile(-1)
	})
}

func (a *AppUI) stepProfile(delta int) {
	profiles := a.profiles.Peek()
	if len(profiles) == 0 {
		return
	}
	current := 0
	for i, p := range profiles {
		if p.ID == a.selected.Peek() {
			current = i
			break
		}
	}
	next := (current + delta + len(profiles)) % len(profiles)
	a.selectProfile(profiles[next].ID)
}
