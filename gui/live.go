package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
)

const (
	liveStopped      = "stopped"
	livePreparing    = "preparing"
	liveStarting     = "starting"
	liveRunning      = "running"
	liveReconnecting = "reconnecting"
	liveError        = "error"
)

const (
	liveDefaultPort = 8765
	liveDefaultFPS  = 10
	liveLogLimit    = 2000

	// Bump when live.json needs a one-shot migration. Version 2 repairs files
	// written by the zero-struct startup bug (autoLayout/team=false).
	liveSettingsSchemaVersion = 2
)

// Live overlay game-UI languages. The GUI persists the canonical form and
// passes it to server.ts as --ui-lang; "auto" lets the OCR head detect the
// feed grammar from the first readable rows.
const (
	overlayLangAuto = "auto"
	overlayLangHans = "zh-Hans"
	overlayLangHant = "zh-Hant"
	overlayLangJA   = "ja"
	overlayLangEN   = "en"
)

// normalizeLiveUILang canonicalizes a stored/UI value. Unknown values (including
// an empty settings file written before this option existed) mean "auto", never
// a hard-coded Chinese game.
func normalizeLiveUILang(value string) string {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "zh-hans", "zh_cn", "zh-cn", "zh", "cn", "chs":
		return overlayLangHans
	case "zh-hant", "zh_tw", "zh-tw", "tw", "cht":
		return overlayLangHant
	case "ja", "jp", "ja-jp":
		return overlayLangJA
	case "en", "en-us", "en-gb":
		return overlayLangEN
	default:
		return overlayLangAuto
	}
}

var errLiveCanceled = errors.New("已取消")

func defaultLiveSource() string {
	switch runtime.GOOS {
	case "linux":
		return "/dev/video0"
	case "darwin":
		// Leave the picker empty: AVFoundation indices are opaque, and index 0
		// is the desktop pseudo-device on Macs without a camera. The user picks
		// a camera, capture card or OBS Virtual Camera from the enumerated list.
		return ""
	default:
		return "OBS Virtual Camera"
	}
}

func defaultLiveSettings() LiveSettings {
	return LiveSettings{
		SchemaVersion: liveSettingsSchemaVersion,
		SourceKind:    "live",
		Source:        defaultLiveSource(),
		Port:          liveDefaultPort,
		FPS:           liveDefaultFPS,
		ReplayFPS:     liveDefaultFPS,
		AutoLayout:    true,
		Team:          true,
		LLM:           false,
		LLMUrl:        "http://127.0.0.1:3425/v1/chat/completions",
		LLMModel:      "auto/glm-5.3-flash",
		Realtime:      true,
		// The game may run in any of the four supported UI languages. "auto"
		// detects the feed grammar from the first readable rows instead of
		// forcing Chinese, which mis-parsed every other installation.
		UILang: overlayLangAuto, ReplayUILang: overlayLangAuto,
		// New installs and upgrades start "unset": the GUI asks once before
		// any automatic accuracy report. A decline keeps automatic uploads off
		// while explicit single-match feedback stays available.
		ExperienceProgramConsent: experienceConsentUnset,
	}
}

func normalizeLiveSettings(in LiveSettings) LiveSettings {
	d := defaultLiveSettings()
	if in.SchemaVersion < liveSettingsSchemaVersion {
		in.SchemaVersion = liveSettingsSchemaVersion
	}
	if in.SourceKind != "live" && in.SourceKind != "file" {
		in.SourceKind = d.SourceKind
	}
	in.Source = strings.TrimSpace(in.Source)
	if in.Source == "" {
		in.Source = d.Source
	}
	in.File = strings.TrimSpace(in.File)
	// Keep the legacy playback preference compatible with older builds.
	// File analysis has its own clock and never throttles the player.
	in.Realtime = true
	if in.Port < 1024 || in.Port > 65535 {
		in.Port = d.Port
	}
	if in.FPS < 1 || in.FPS > 30 {
		in.FPS = d.FPS
	}
	in.LLMUrl = strings.TrimSpace(in.LLMUrl)
	if !in.LLM && in.LLMUrl == "" {
		in.LLMUrl = d.LLMUrl
	}
	in.LLMModel = strings.TrimSpace(in.LLMModel)
	if !in.LLM && in.LLMModel == "" {
		in.LLMModel = d.LLMModel
	}
	in.LLMAPIKey = strings.TrimSpace(in.LLMAPIKey)
	if remote, issue := translationAccess(in); !remote || issue != "" {
		in.LLMConsent = ""
	}
	in.UILang = normalizeLiveUILang(in.UILang)
	in.ReplayUILang = normalizeLiveUILang(in.ReplayUILang)
	if in.ReplayFPS < 1 || in.ReplayFPS > 30 {
		in.ReplayFPS = liveDefaultFPS
	}
	normalizeReplayTranslation(&in)
	in.ModelsBaseURL = strings.TrimSpace(in.ModelsBaseURL)
	in.FFmpegPath = strings.Trim(strings.TrimSpace(in.FFmpegPath), "\"")
	in.FFmpegBaseURL = strings.TrimSpace(in.FFmpegBaseURL)
	in.LanIP = strings.TrimSpace(in.LanIP)
	in.LanToken = strings.TrimSpace(in.LanToken)
	in = ensureLanToken(in)
	in.ExperienceProgramConsent = normalizeExperienceConsent(in.ExperienceProgramConsent)
	in.RecordingDir = strings.Trim(strings.TrimSpace(in.RecordingDir), "\"")
	if in.OffsetX < -400 {
		in.OffsetX = -400
	}
	if in.OffsetX > 400 {
		in.OffsetX = 400
	}
	if in.OffsetY < -400 {
		in.OffsetY = -400
	}
	if in.OffsetY > 400 {
		in.OffsetY = 400
	}
	return in
}

type liveBundleManifest struct {
	Version   string            `json:"version"`
	CreatedAt string            `json:"createdAt"`
	Files     map[string]string `json:"files"`
}

type liveModelAsset struct {
	RelPath string `json:"relPath"`
	Asset   string `json:"asset"`
	Bytes   int64  `json:"bytes"`
	SHA256  string `json:"sha256"`
}

type liveSession struct {
	remuxDir    string
	startConfig LiveSettings
	inputKey    string
	cmd         *exec.Cmd
	cancel      context.CancelFunc
	port        int
	sourceKind  string
	source      string
	lan         bool
	startedAt   time.Time
	stopping    atomic.Bool
	readers     sync.WaitGroup
	done        chan struct{}
}

// Each manager owns one child, cancellation scope, health stream and log.
// The replay manager reads preferences from the live manager. No process
// state, sockets or restart timers flow through that link.
type LiveManager struct {
	cameraPermissionOverride func(bool) error
	preferences              *LiveManager
	core                     *Core

	settingsMu sync.RWMutex
	settings   LiveSettings

	mu              sync.Mutex
	layoutMu        sync.Mutex
	state           string
	message         string
	lastError       string
	lastSourceKind  string
	startedAt       time.Time
	session         *liveSession
	preparing       bool
	environmentOnly bool
	prepareCancel   context.CancelFunc
	prepareGen      int
	restartTimer    *time.Timer
	restartGen      int
	restartAttempts int
	shortCrashes    int
	health          *LiveHealth
	clients         int
	obsClients      int
	mode            string
	healthFails     int
	modelsReady     bool
	modelsBytes     int64
	modelsTotal     int64
	progress        *LiveProgress

	logMu   sync.Mutex
	logs    []LogEntry
	logPath string

	cacheMu  sync.Mutex
	sources  []LiveSource
	sourceAt time.Time

	lanMu       sync.Mutex
	lanIPsCache []string
	lanIPsAt    time.Time

	matches     matchStore
	matchMu     sync.Mutex
	matchActive bool
	matchStart  time.Time
	matchBattle int
	matchEvents []MatchEvent
	matchLast   MatchCounts

	recordingTried  map[string]bool
	truthReconciled bool
}

func NewLiveManager(c *Core) *LiveManager {
	return &LiveManager{
		core:     c,
		state:    liveStopped,
		settings: defaultLiveSettings(),
		logPath:  filepath.Join(c.DataDir(), "live", "live.log"),
	}
}

func newReplayManager(c *Core) *LiveManager {
	m := NewLiveManager(c)
	m.preferences = c.live
	m.logPath = filepath.Join(c.DataDir(), "live", "replay.log")
	return m
}

func (m *LiveManager) settingsPath() string {
	return filepath.Join(m.core.DataDir(), "live.json")
}

func (m *LiveManager) runtimeRoot() string {
	return filepath.Join(m.core.DataDir(), "runtime", "live")
}

// layoutPath is the shared overlay layout document edited from the GUI. The
// GUI owns writes so editing works while the live server is stopped; an
// attached server re-reads the file on every GET /layout.json.
func (m *LiveManager) layoutPath() string {
	return filepath.Join(m.core.DataDir(), "overlay-layout.json")
}

const (
	overlayLayoutVersion = 1
	overlayMinScale      = 0.4
	overlayMaxScale      = 3
	overlayOffsetLimitX  = 1920
	overlayOffsetLimitY  = 1080

	overlayDefaultPostMatchLingerSec = 15
	overlayMinPostMatchLingerSec     = 0
	overlayMaxPostMatchLingerSec     = 60

	// The two left-timeline renderers that ship in overlay.html: the zero-axis
	// team-advantage chart and the original two-scale K/D line chart.
	overlayChartStyleAdvantage = "advantage"
	overlayChartStyleClassic   = "classic"

	overlayDefaultChartStyle = overlayChartStyleAdvantage
)

// normalizeOverlayChartStyle keeps a known renderer and falls back to the
// shipped default for missing or hand-edited values.
func normalizeOverlayChartStyle(value string) string {
	switch value {
	case overlayChartStyleAdvantage, overlayChartStyleClassic:
		return value
	default:
		return overlayDefaultChartStyle
	}
}

func defaultOverlayLayout() OverlayLayout {
	return OverlayLayout{
		Version: overlayLayoutVersion,
		Modules: OverlayModules{
			Score:   OverlayModuleLayout{Scale: 1, Visible: true},
			Team:    OverlayModuleLayout{Scale: 1, Visible: true},
			Victims: OverlayModuleLayout{Scale: 1, Visible: true},
			Chart:   OverlayModuleLayout{Scale: 1, Visible: true},
			Multi:   OverlayModuleLayout{Scale: 1, Visible: true},
		},
		PostMatchLingerSec: overlayDefaultPostMatchLingerSec,
		ChartStyle:         overlayDefaultChartStyle,
	}
}

func normalizePostMatchLingerSec(value int) int {
	if value < overlayMinPostMatchLingerSec {
		return overlayMinPostMatchLingerSec
	}
	if value > overlayMaxPostMatchLingerSec {
		return overlayMaxPostMatchLingerSec
	}
	return value
}

func normalizeOverlayModule(in OverlayModuleLayout) OverlayModuleLayout {
	// A zero value means the caller omitted the module; a real module always
	// carries at least scale 1. Partial files keep the default visibility.
	if in == (OverlayModuleLayout{}) {
		return OverlayModuleLayout{Scale: 1, Visible: true}
	}
	if in.X < -overlayOffsetLimitX {
		in.X = -overlayOffsetLimitX
	}
	if in.X > overlayOffsetLimitX {
		in.X = overlayOffsetLimitX
	}
	if in.Y < -overlayOffsetLimitY {
		in.Y = -overlayOffsetLimitY
	}
	if in.Y > overlayOffsetLimitY {
		in.Y = overlayOffsetLimitY
	}
	if in.Scale == 0 {
		in.Scale = 1
	}
	if in.Scale < overlayMinScale {
		in.Scale = overlayMinScale
	}
	if in.Scale > overlayMaxScale {
		in.Scale = overlayMaxScale
	}
	in.Scale = math.Round(in.Scale*100) / 100
	return in
}

func normalizeOverlayLayout(in OverlayLayout) OverlayLayout {
	out := defaultOverlayLayout()
	out.Modules.Score = normalizeOverlayModule(in.Modules.Score)
	out.Modules.Team = normalizeOverlayModule(in.Modules.Team)
	out.Modules.Victims = normalizeOverlayModule(in.Modules.Victims)
	out.Modules.Chart = normalizeOverlayModule(in.Modules.Chart)
	out.Modules.Multi = normalizeOverlayModule(in.Modules.Multi)
	out.PostMatchLingerSec = normalizePostMatchLingerSec(in.PostMatchLingerSec)
	out.ChartStyle = normalizeOverlayChartStyle(in.ChartStyle)
	return out
}

// overlayLayoutFile is the tolerant on-disk shape. Pointer fields distinguish
// a missing key (keep the default) from an explicit false/zero.
type overlayLayoutFile struct {
	Version            int                                `json:"version"`
	Modules            map[string]overlayLayoutFileModule `json:"modules"`
	PostMatchLingerSec *int                               `json:"postMatchLingerSec"`
	ChartStyle         *string                            `json:"chartStyle"`
}

type overlayLayoutFileModule struct {
	X       *int     `json:"x"`
	Y       *int     `json:"y"`
	Scale   *float64 `json:"scale"`
	Visible *bool    `json:"visible"`
}

func overlayModuleRefs(layout *OverlayLayout) map[string]*OverlayModuleLayout {
	return map[string]*OverlayModuleLayout{
		"score":   &layout.Modules.Score,
		"team":    &layout.Modules.Team,
		"victims": &layout.Modules.Victims,
		"chart":   &layout.Modules.Chart,
		"multi":   &layout.Modules.Multi,
	}
}

// Layout reads the overlay layout from disk, falling back to defaults when the
// file is missing or unreadable.
func (m *LiveManager) Layout() OverlayLayout {
	m.layoutMu.Lock()
	defer m.layoutMu.Unlock()
	return readOverlayLayout(m.layoutPath())
}

func readOverlayLayout(path string) OverlayLayout {
	out := defaultOverlayLayout()
	data, err := os.ReadFile(path)
	if err != nil {
		return out
	}
	var file overlayLayoutFile
	if err := json.Unmarshal(data, &file); err != nil {
		return out
	}
	if file.PostMatchLingerSec != nil {
		out.PostMatchLingerSec = *file.PostMatchLingerSec
	}
	if file.ChartStyle != nil {
		out.ChartStyle = *file.ChartStyle
	}
	refs := overlayModuleRefs(&out)
	for id, raw := range file.Modules {
		mod, ok := refs[id]
		if !ok {
			continue
		}
		if raw.X != nil {
			mod.X = *raw.X
		}
		if raw.Y != nil {
			mod.Y = *raw.Y
		}
		if raw.Scale != nil {
			mod.Scale = *raw.Scale
		}
		if raw.Visible != nil {
			mod.Visible = *raw.Visible
		}
		*mod = normalizeOverlayModule(*mod)
	}
	out.PostMatchLingerSec = normalizePostMatchLingerSec(out.PostMatchLingerSec)
	out.ChartStyle = normalizeOverlayChartStyle(out.ChartStyle)
	return out
}

// SaveLayout writes a normalized layout atomically so a stop/start or crash
// never leaves a half-written document for the overlay to read.
func (m *LiveManager) SaveLayout(in OverlayLayout) (OverlayLayout, error) {
	out := normalizeOverlayLayout(in)
	m.layoutMu.Lock()
	defer m.layoutMu.Unlock()
	if err := writeJSONAtomic(m.layoutPath(), out, 0o600); err != nil {
		return out, withRepairPermissionHint(err)
	}
	return out, nil
}

// OverlayHTML returns the real overlay page for the GUI's local preview. The
// editor no longer needs the live server to be running.
func (m *LiveManager) OverlayHTML() (string, error) {
	candidates := []string{
		filepath.Join(m.liveWorkingDir(), "live_next", "overlay.html"),
	}
	if res, err := m.core.resourceRoot(); err == nil {
		candidates = append(
			candidates,
			filepath.Join(res, "live", "video-analyzer", "live_next", "overlay.html"),
		)
	}
	for _, path := range candidates {
		if data, err := os.ReadFile(path); err == nil {
			return string(data), nil
		}
	}
	return "", fmt.Errorf("实时识别脚本不完整: %s", candidates[0])
}

func (m *LiveManager) liveWorkingDir() string {
	return filepath.Join(m.runtimeRoot(), "video-analyzer")
}

func (m *LiveManager) liveScript() string {
	return filepath.Join(m.liveWorkingDir(), "live_next", "server.ts")
}

// Init loads live.json and refreshes the model cache. A user who enabled
// start-on-launch gets the same asynchronous startup the button uses.
func (m *LiveManager) Init() {
	m.loadSettings()
	m.matches.load(m.matchesPath())
	// Refresh bundled live scripts and models.json on shell upgrade so
	// modelStatus() sees the newly shipped model manifest immediately.
	_, _ = m.ensureScripts(true)
	m.refreshModels()
	m.broadcast()
	if m.Settings().StartOnLaunch {
		go func() {
			// StartOnLaunch belongs to OBS live capture; a persisted replay
			// source must not hijack launch behavior.
			if err := m.StartKind("live"); err != nil {
				m.appendLog("err", err.Error())
			}
		}()
	}
}

func (m *LiveManager) loadSettings() {
	s := defaultLiveSettings()
	data, err := os.ReadFile(m.settingsPath())
	existed := err == nil
	rawVersion := 0
	if existed {
		// Read the raw schema version before normalize bumps it so legacy
		// files (written before v2) get the one-shot self-heal migration.
		var raw struct {
			SchemaVersion int `json:"schemaVersion"`
		}
		if json.Unmarshal(data, &raw) == nil {
			rawVersion = raw.SchemaVersion
		}
		_ = json.Unmarshal(data, &s)
	}
	migrated := false
	if existed && rawVersion < liveSettingsSchemaVersion {
		if !s.AutoLayout && !s.Team && s.OffsetX == 0 && s.OffsetY == 0 {
			s.AutoLayout = true
			s.Team = true
		}
		s.SchemaVersion = liveSettingsSchemaVersion
		migrated = true
	}
	s = normalizeLiveSettings(s)
	m.settingsMu.Lock()
	m.settings = s
	m.settingsMu.Unlock()
	if migrated {
		// Best effort: a read-only data dir must not block startup; the
		// in-memory settings are already repaired for this run.
		_ = writeJSONAtomic(m.settingsPath(), s, 0o600)
	}
}

func (m *LiveManager) Settings() LiveSettings {
	if m.preferences != nil {
		return m.preferences.startSettings("file")
	}
	m.settingsMu.RLock()
	defer m.settingsMu.RUnlock()
	return m.settings
}

func (m *LiveManager) SaveSettings(in LiveSettings) (LiveSettings, error) {
	// A live/replay form may have been open before a privacy decision.
	// Only the match-data controls may write those preferences.
	return m.updateSettings(func(current *LiveSettings) {
		in.ExperienceProgramConsent = current.ExperienceProgramConsent
		in.RecordingDir = current.RecordingDir
		*current = in
	})
}

// Merge under the write lock. A failed write leaves the authoritative copy intact.
func (m *LiveManager) updateSettings(edit func(*LiveSettings)) (LiveSettings, error) {
	m.settingsMu.Lock()
	s := m.settings
	edit(&s)
	s = normalizeLiveSettings(s)
	if err := writeJSONAtomic(m.settingsPath(), s, 0o600); err != nil {
		prev := m.settings
		m.settingsMu.Unlock()
		return prev, err
	}
	m.settings = s
	m.settingsMu.Unlock()
	m.broadcast()
	return s, nil
}

// ------------------------------------------------------------------ status

func (m *LiveManager) broadcast() {
	if m.preferences != nil {
		m.core.emit("replay", m.Status())
		return
	}
	m.core.emit("live", m.Status())
}

func (m *LiveManager) Status() LiveStatus {
	s := m.Settings()
	m.mu.Lock()
	active := m.session != nil || m.preparing
	m.mu.Unlock()
	if m.preferences == nil {
		s.SourceKind = "live"
	}
	obs := m.preferences == nil && active && detectOBS()
	m.mu.Lock()
	defer m.mu.Unlock()
	st := m.statusLocked(s)
	st.OBSRunning = obs && st.SourceKind != "file"
	return st
}

func (m *LiveManager) statusLocked(s LiveSettings) LiveStatus {
	port := s.Port
	url := ""
	replayURL := ""
	sourceKind, source := s.SourceKind, s.Source
	if sourceKind == "file" {
		source = s.File
	}
	startedAt := m.startedAt
	lanActive := false
	if m.session != nil {
		port = m.session.port
		sourceKind = m.session.sourceKind
		source = m.session.source
		startedAt = m.session.startedAt
		lanActive = m.session.lan
	} else if m.lastSourceKind != "" && (m.preparing || m.state == liveError || m.lastError != "") {
		// A run in progress and an error produced by a finished session must
		// identify which mode (live capture vs file replay) owns the analyzer,
		// not whichever saved SourceKind happens to be persisted.
		sourceKind = m.lastSourceKind
		if sourceKind == "file" {
			source = s.File
		} else {
			source = s.Source
		}
	}
	// Only advertise a player after the child owns its own port. A saved file
	// preference or a preparation step has no address that a browser can use.
	obsPort := port
	if sourceKind == "file" {
		obsPort = s.Port
		if m.session != nil && port > 0 {
			replayURL = fmt.Sprintf("http://127.0.0.1:%d/player", port)
		}
	}
	if obsPort > 0 {
		url = fmt.Sprintf("http://127.0.0.1:%d/", obsPort)
	}
	companionURLValue := ""
	if s.LanCompanion {
		companionURLValue = companionURL(
			lanIPFor(m.lanIPs(), s.LanIP),
			obsPort,
			s.LanToken,
		)
	}
	var health *LiveHealth
	if m.health != nil && m.state != liveReconnecting {
		cp := *m.health
		if cp.Error != "" {
			cp.Active = false
			cp.Kills, cp.Deaths, cp.Assists, cp.TeamKills, cp.TeamDeaths = 0, 0, 0, 0, 0
		}
		health = &cp
	}
	var progress *LiveProgress
	if m.progress != nil {
		cp := *m.progress
		progress = &cp
	}
	st := LiveStatus{
		State:           m.state,
		Message:         m.message,
		Error:           m.lastError,
		Running:         m.session != nil || m.preparing,
		EnvironmentOnly: m.environmentOnly,
		URL:             url,
		ReplayURL:       replayURL,
		Port:            port,
		SourceKind:      sourceKind,
		Source:          source,
		StartedAt:       timeString(timePtr(startedAt)),
		Clients:         m.clients,
		OBSClients:      m.obsClients,
		Mode:            m.mode,
		Health:          health,
		Progress:        progress,
		ModelsReady:     m.modelsReady,
		ModelsBytes:     m.modelsBytes,
		ModelsTotal:     m.modelsTotal,
		LogPath:         m.logPath,
		AutoRestart:     s.AutoRestart,
		CompanionURL:    companionURLValue,
		CompanionActive: lanActive,
	}
	if !startedAt.IsZero() {
		st.UptimeSeconds = int(time.Since(startedAt).Seconds())
	}
	return st
}

// ------------------------------------------------------------- obs detection

// The overlay is loaded by OBS's embedded browser. "OBS is running" and "the
// browser source is connected" are different states: a Browser source created
// while the live server was down shows No Video until OBS refreshes it, so
// the UI reports both instead of a misleading "OBS not connected".
const obsDetectTTL = 5 * time.Second

var obsDetectCache struct {
	mu      sync.Mutex
	at      time.Time
	running bool
}

func detectOBS() bool {
	obsDetectCache.mu.Lock()
	if !obsDetectCache.at.IsZero() && time.Since(obsDetectCache.at) < obsDetectTTL {
		running := obsDetectCache.running
		obsDetectCache.mu.Unlock()
		return running
	}
	obsDetectCache.mu.Unlock()

	running := detectOBSUncached()

	obsDetectCache.mu.Lock()
	obsDetectCache.at = time.Now()
	obsDetectCache.running = running
	obsDetectCache.mu.Unlock()
	return running
}

func detectOBSUncached() bool {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	switch runtime.GOOS {
	case "windows":
		for _, name := range []string{"obs64.exe", "obs32.exe"} {
			if processOutputContains(ctx, name, "tasklist", "/FI", "IMAGENAME eq "+name, "/FO", "CSV", "/NH") {
				return true
			}
		}
		return false
	case "darwin":
		return processOutputContains(ctx, "", "pgrep", "-x", "OBS")
	default:
		return processOutputContains(ctx, "", "pgrep", "-x", "obs")
	}
}

func processOutputContains(ctx context.Context, needle, name string, args ...string) bool {
	cmd := exec.CommandContext(ctx, name, args...)
	configureChildProcess(cmd)
	out, err := cmd.Output()
	if err != nil {
		return false
	}
	if needle == "" {
		return strings.TrimSpace(string(out)) != ""
	}
	return processListingHas(string(out), needle)
}

func processListingHas(out, name string) bool {
	return strings.Contains(strings.ToLower(out), strings.ToLower(name))
}

func (m *LiveManager) setState(state, message string) {
	m.mu.Lock()
	m.state = state
	if message != "" {
		m.message = message
	}
	m.mu.Unlock()
	m.broadcast()
}

// Check the generation and update state under one lock. Stop and a new
// Start may have run while the old installer or child was exiting.
func (m *LiveManager) fail(gen int, err error) {
	msg := err.Error()
	m.mu.Lock()
	if m.prepareGen != gen {
		m.mu.Unlock()
		return
	}
	m.state = liveError
	m.lastError = msg
	m.message = ""
	m.health = nil
	m.clients, m.obsClients = 0, 0
	m.progress = nil
	m.preparing = false
	m.mu.Unlock()
	m.appendLog("err", msg)
	m.broadcast()
}

func (m *LiveManager) resetToStopped(gen int, message string) {
	m.mu.Lock()
	if m.prepareGen != gen {
		m.mu.Unlock()
		return
	}
	m.state = liveStopped
	m.message = message
	m.lastError = ""
	m.health = nil
	m.clients, m.obsClients = 0, 0
	m.progress = nil
	m.startedAt = time.Time{}
	m.preparing = false
	m.mu.Unlock()
	m.broadcast()
}

// ------------------------------------------------------------------ preflight

func (m *LiveManager) Info() LiveInfo {
	s := m.Settings()
	info := LiveInfo{
		Platform:         runtime.GOOS,
		Supported:        runtime.GOOS == "windows" || runtime.GOOS == "linux" || runtime.GOOS == "darwin",
		RuntimeRoot:      m.runtimeRoot(),
		LogPath:          m.logPath,
		Port:             s.Port,
		PortAvailable:    livePortAvailableOn(bindHostFor(s), s.Port),
		ConfiguredSource: s.Source,
		LanIPs:           m.lanIPs(),
	}
	switch runtime.GOOS {
	case "windows":
		info.SupportedDetail = "DirectShow"
	case "linux":
		info.SupportedDetail = "V4L2 / X11"
	case "darwin":
		info.SupportedDetail = "AVFoundation"
		info.CameraPermission = cameraPermissionStatus()
	default:
		info.SupportedDetail = "当前平台不支持实时采集；可用录像回放"
	}

	// The overlay only needs Deno itself, not the uploader bundle. Resolve the
	// runtime directly so a missing s3si bundle cannot block the live page.
	if deno, version, err := resolveDenoFor(m.core); err != nil {
		info.DenoError = err.Error()
	} else {
		info.DenoPath = deno
		info.DenoVersion = version
	}

	ff, version, err := m.resolveFFmpeg()
	if err != nil {
		info.FFmpegError = err.Error()
	} else {
		info.FFmpegPath = ff
		info.FFmpegVersion = version
	}
	if asset, _, err := m.ffmpegAsset(); err != nil {
		info.FFmpegDownloadError = err.Error()
	} else {
		info.FFmpegDownloadable = true
		info.FFmpegDownloadSize = asset.Bytes
	}

	ready, done, total := m.modelStatus()
	info.ModelsReady = ready
	info.ModelsBytes = done
	info.ModelsTotal = total

	if version, err := m.ensureScripts(false); err != nil {
		info.ScriptError = err.Error()
	} else {
		info.ScriptVersion = version
	}
	return info
}

func ffmpegVersion(path string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "-version")
	configureChildProcess(cmd)
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("无法运行 ffmpeg: %w", err)
	}
	line := strings.SplitN(strings.TrimSpace(string(out)), "\n", 2)[0]
	return strings.TrimSpace(line), nil
}

func (m *LiveManager) resolveFFmpeg() (string, string, error) {
	s := m.Settings()
	candidate := s.FFmpegPath
	if candidate == "" {
		// A previously downloaded managed binary wins over PATH, so a user who
		// clicked "download ffmpeg" keeps using it even if PATH changes.
		managed := m.managedFFmpegPath()
		if fi, err := os.Stat(managed); err == nil && !fi.IsDir() {
			candidate = managed
		} else if p, err := exec.LookPath("ffmpeg"); err == nil {
			candidate = p
		} else {
			return "", "", errors.New("未找到 ffmpeg，请在实时识别页一键下载或手动指定路径")
		}
	} else {
		if fi, err := os.Stat(candidate); err == nil && fi.IsDir() {
			exe := "ffmpeg"
			if runtime.GOOS == "windows" {
				exe = "ffmpeg.exe"
			}
			candidate = filepath.Join(candidate, exe)
		}
		if fi, err := os.Stat(candidate); err != nil || fi.IsDir() {
			return "", "", fmt.Errorf("指定的 ffmpeg 不存在: %s", candidate)
		}
	}
	version, err := ffmpegVersion(candidate)
	if err != nil {
		return "", "", err
	}
	return candidate, version, nil
}

func (m *LiveManager) Sources(force bool) ([]LiveSource, error) {
	if runtime.GOOS != "windows" && runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		return []LiveSource{}, errors.New("当前平台不支持实时采集")
	}
	m.cacheMu.Lock()
	if !force && time.Since(m.sourceAt) < 10*time.Second {
		cached := append([]LiveSource(nil), m.sources...)
		m.cacheMu.Unlock()
		return cached, nil
	}
	m.cacheMu.Unlock()

	ff, _, err := m.resolveFFmpeg()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()

	var sources []LiveSource
	switch runtime.GOOS {
	case "windows":
		sources, err = windowsCaptureSources(ctx, ff)
	case "linux":
		sources, err = linuxCaptureSources(ctx, ff)
	case "darwin":
		sources, err = darwinCaptureSources(ctx, ff)
	}
	if err != nil {
		return nil, err
	}
	m.cacheMu.Lock()
	m.sources = append([]LiveSource(nil), sources...)
	m.sourceAt = time.Now()
	m.cacheMu.Unlock()
	return sources, nil
}

// windowsCaptureSources lists DirectShow video devices.  Kept separate so the
// dshow-specific diagnostics stay byte-for-byte identical.
func windowsCaptureSources(ctx context.Context, ff string) ([]LiveSource, error) {
	cmd := exec.CommandContext(ctx, ff, "-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy")
	configureChildProcess(cmd)
	out, _ := cmd.CombinedOutput()
	text := string(out)
	if strings.Contains(text, "Unknown input format") || strings.Contains(text, "Unknown input device") {
		return nil, errors.New("ffmpeg 不支持 dshow，请使用带 DirectShow 的 Windows 版本")
	}
	return parseDirectShowSources(text), nil
}

// Older builds print device names under a section heading without "(video)".
// Never accept an audio device or DirectShow alternative name as a camera.
func parseDirectShowSources(text string) []LiveSource {
	re := regexp.MustCompile(`"([^"]+)"\s*(?:\((video|audio)\))?`)
	seen := map[string]bool{}
	video := false
	var sources []LiveSource
	for _, line := range strings.Split(text, "\n") {
		lower := strings.ToLower(line)
		switch {
		case strings.Contains(lower, "directshow video devices"):
			video = true
			continue
		case strings.Contains(lower, "directshow audio devices"):
			video = false
			continue
		case strings.Contains(lower, "alternative name"):
			continue
		}
		match := re.FindStringSubmatch(line)
		if len(match) == 0 || (match[2] != "video" && (!video || match[2] != "")) {
			continue
		}
		name := strings.TrimSpace(match[1])
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		sources = append(sources, LiveSource{Name: name, Label: name, Kind: "video"})
	}
	return sources
}

// linuxCaptureSources lists V4L2 devices (capture cards, OBS Virtual Camera,
// webcams) and, when an X server is present, the X11 display for CI/Xvfb
// screen capture.  It reads sysfs instead of parsing ffmpeg output because
// v4l2 device names are not exposed by `ffmpeg -list_devices`.
func linuxCaptureSources(ctx context.Context, ff string) ([]LiveSource, error) {
	var sources []LiveSource
	entries, err := os.ReadDir("/sys/class/video4linux")
	if err == nil {
		for _, entry := range entries {
			name := entry.Name()
			if !strings.HasPrefix(name, "video") {
				continue
			}
			device := filepath.Join("/dev", name)
			if fi, err := os.Stat(device); err != nil || fi.IsDir() {
				continue
			}
			label := ""
			if data, err := os.ReadFile(filepath.Join("/sys/class/video4linux", name, "name")); err == nil {
				label = strings.TrimSpace(string(data))
			}
			sources = append(sources, LiveSource{
				Name:  "v4l2:" + device,
				Label: label,
				Kind:  "video",
			})
		}
	}
	// Nix's ffmpeg is built without libxcb, so x11grab is absent there. Only
	// advertise the screen source when the selected ffmpeg can actually read
	// it; capture cards keep working through V4L2.
	if display := strings.TrimSpace(os.Getenv("DISPLAY")); display != "" && ffmpegHasInput(ctx, ff, "x11grab") {
		sources = append(sources, LiveSource{
			Name:  "x11grab:" + display,
			Label: "Screen (" + display + ")",
			Kind:  "screen",
		})
	}
	return sources, nil
}

func ffmpegHasInput(ctx context.Context, ff, name string) bool {
	listCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(listCtx, ff, "-hide_banner", "-devices")
	configureChildProcess(cmd)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return false
	}
	return strings.Contains(string(out), name)
}

// avfoundationDevices parses `ffmpeg -f avfoundation -list_devices true -i ""`.
// Video devices sit between the video and audio headers. ffmpeg also lists
// the desktop as a fake device ("Capture screen N"); live capture only reads
// cameras and virtual cameras, so screen devices are dropped instead of
// making the app ask for a Screen Recording grant it does not need.
func avfoundationDevices(text string) []LiveSource {
	re := regexp.MustCompile(`\[(\d+)\]\s+(.+?)\s*$`)
	inVideo := false
	seen := map[string]bool{}
	var sources []LiveSource
	for _, line := range strings.Split(text, "\n") {
		if strings.Contains(line, "AVFoundation video devices:") {
			inVideo = true
			continue
		}
		if strings.Contains(line, "AVFoundation audio devices:") {
			inVideo = false
			continue
		}
		if !inVideo {
			continue
		}
		match := re.FindStringSubmatch(line)
		if len(match) != 3 {
			continue
		}
		name := "avfoundation:" + match[1]
		label := strings.TrimSpace(match[2])
		if label == "" || strings.HasPrefix(label, "Capture screen") || seen[name] {
			continue
		}
		seen[name] = true
		sources = append(sources, LiveSource{Name: name, Label: label, Kind: "video"})
	}
	return sources
}

// darwinCaptureSources lists AVFoundation cameras and virtual cameras.
func darwinCaptureSources(ctx context.Context, ff string) ([]LiveSource, error) {
	if !ffmpegHasInput(ctx, ff, "avfoundation") {
		return nil, errors.New("ffmpeg 不支持 avfoundation，请使用带 AVFoundation 的 macOS 版本")
	}
	cmd := exec.CommandContext(ctx, ff, "-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", "")
	configureChildProcess(cmd)
	out, _ := cmd.CombinedOutput()
	return avfoundationDevices(string(out)), nil
}

// checkLiveSourceAvailable rejects an AVFoundation index that the filtered
// device list does not contain. That catches the desktop pseudo-device (screen
// capture needs a Screen Recording grant this app deliberately never asks for)
// and a stale index left over from before OBS Virtual Camera started.
func (m *LiveManager) checkLiveSourceAvailable(source string) error {
	if runtime.GOOS != "darwin" || !strings.HasPrefix(source, "avfoundation:") {
		return nil
	}
	found := func(list []LiveSource) bool {
		for _, candidate := range list {
			if candidate.Name == source {
				return true
			}
		}
		return false
	}
	sources, err := m.Sources(false)
	if err != nil {
		return nil
	}
	if !found(sources) {
		// The list may predate OBS starting its virtual camera; refresh once
		// before telling the user to pick another source.
		sources, err = m.Sources(true)
		if err != nil {
			return nil
		}
	}
	if found(sources) {
		return nil
	}
	return sourceUnavailableError(sources)
}

// sourceUnavailableError explains why an enumerated source list cannot serve
// the selected AVFoundation index.
func sourceUnavailableError(sources []LiveSource) error {
	if len(sources) == 0 {
		return errors.New("未检测到摄像头、采集卡或 OBS 虚拟摄像头：请先在 OBS 中启动虚拟摄像头，或连接采集卡后点“刷新设备”")
	}
	return errors.New("所选采集源不可用：macOS 只读取摄像头、采集卡或 OBS 虚拟摄像头（不采集屏幕），请重新选择")
}

// checkCameraPermission makes macOS's camera grant explicit before ffmpeg
// starts. The app, not the ffmpeg child, owns the TCC grant: without
// NSCameraUsageDescription (mygo.config.ts) the request would be ignored, and
// with the user's denial ffmpeg would produce no frames at all. request=true
// asks the user (an explicit Start); StartOnLaunch and auto-restart only
// report the state so they cannot pop a prompt at launch.
func (m *LiveManager) checkCameraPermission(request bool) error {
	if m.cameraPermissionOverride != nil {
		return m.cameraPermissionOverride(request)
	}
	if runtime.GOOS != "darwin" {
		return nil
	}
	status := cameraPermissionStatus()
	if request && status == "notDetermined" {
		m.appendLog("run", "[live] 请求 macOS 相机权限")
		if requestCameraAccess() {
			return nil
		}
		status = cameraPermissionStatus()
	}
	return cameraPermissionError(status)
}

// cameraPermissionError maps an AVFoundation camera grant to the message the
// user sees; a healthy grant has none.
func cameraPermissionError(status string) error {
	switch status {
	case "authorized":
		return nil
	case "notDetermined":
		return errors.New("macOS 正在等待相机权限：请在系统提示中允许 s3si 访问相机，然后重新启动实时识别")
	default:
		return errors.New("macOS 未允许 s3si 访问相机：请在 系统设置 → 隐私与安全性 → 相机 中开启（必要时重新打开应用）；直播识别需要读取 OBS 虚拟摄像头或采集卡画面")
	}
}

// ---------------------------------------------------------------- scripts/models

func (m *LiveManager) ensureScripts(copyFiles bool) (string, error) {
	res, err := m.core.resourceRoot()
	if err != nil {
		return "", err
	}
	src := filepath.Join(res, "live")
	data, err := os.ReadFile(filepath.Join(src, "manifest.json"))
	if err != nil {
		return "", fmt.Errorf("安装包缺少实时识别脚本（%s），请运行 npm run bundle:live 后重新构建", src)
	}
	var man liveBundleManifest
	if err := json.Unmarshal(data, &man); err != nil {
		return "", fmt.Errorf("实时识别脚本 manifest 无效: %w", err)
	}
	if man.Version == "" {
		return "", errors.New("实时识别脚本 manifest 缺少 version")
	}
	if !copyFiles {
		return man.Version, nil
	}

	dest := m.runtimeRoot()
	for rel, want := range man.Files {
		if !safeLivePath(rel) {
			return "", fmt.Errorf("实时识别脚本包含非法路径: %q", rel)
		}
		dst := filepath.Join(dest, filepath.FromSlash(rel))
		if got, err := fileSHA256(dst); err == nil && strings.EqualFold(got, want) {
			continue
		}
		body, err := os.ReadFile(filepath.Join(src, filepath.FromSlash(rel)))
		if err != nil {
			return "", fmt.Errorf("读取实时识别脚本 %s 失败: %w", rel, err)
		}
		if err := writeFileAtomic(dst, body, 0o600); err != nil {
			return "", err
		}
	}
	if err := writeJSONAtomic(filepath.Join(dest, "manifest.json"), man, 0o600); err != nil {
		return "", err
	}
	return man.Version, nil
}

func safeLivePath(rel string) bool {
	rel = filepath.ToSlash(rel)
	if rel == "" || strings.HasPrefix(rel, "/") || strings.Contains(rel, ":") {
		return false
	}
	for _, part := range strings.Split(rel, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return true
}

func (m *LiveManager) modelManifest() ([]liveModelAsset, error) {
	candidates := []string{
		filepath.Join(m.runtimeRoot(), "models.json"),
	}
	if res, err := m.core.resourceRoot(); err == nil {
		candidates = append(candidates, filepath.Join(res, "live", "models.json"))
	}
	for _, path := range candidates {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var assets []liveModelAsset
		if err := json.Unmarshal(data, &assets); err != nil {
			return nil, err
		}
		return assets, nil
	}
	return nil, errors.New("缺少 models.json")
}

// verifiedModelsFile is the digest index `video-analyzer/live_next/models.ts`
// writes after it hashes a cached asset. Sizes alone cannot identify a model:
// the run7 context candidate was 6 768 276 B, exactly the shipped v1 length, so
// trusting the length would call a stale export "ready", skip the downloader in
// prepareFiles and never upgrade it.
const verifiedModelsFile = ".models-verified.json"

// readVerifiedModels returns the digests confirmed on disk. A missing, corrupt
// or read-only index reads as empty, which fails the readiness check once and
// lets `models.ts` hash the cache and write the index back.
func (m *LiveManager) readVerifiedModels() map[string]string {
	index := map[string]string{}
	data, err := os.ReadFile(filepath.Join(m.runtimeRoot(), "video-analyzer", verifiedModelsFile))
	if err != nil {
		return index
	}
	if err := json.Unmarshal(data, &index); err != nil {
		return map[string]string{}
	}
	return index
}

func (m *LiveManager) modelStatus() (bool, int64, int64) {
	assets, err := m.modelManifest()
	if err != nil {
		return false, 0, 0
	}
	verified := m.readVerifiedModels()
	ready := true
	var done, total int64
	for _, item := range assets {
		total += item.Bytes
		fi, err := os.Stat(filepath.Join(m.runtimeRoot(), "video-analyzer", filepath.FromSlash(item.RelPath)))
		if err == nil && fi.Size() == item.Bytes &&
			(item.SHA256 == "" || strings.EqualFold(verified[item.RelPath], item.SHA256)) {
			done += item.Bytes
			continue
		}
		ready = false
	}
	return ready, done, total
}

func (m *LiveManager) refreshModels() (bool, int64, int64) {
	ready, done, total := m.modelStatus()
	m.mu.Lock()
	m.modelsReady = ready
	m.modelsBytes = done
	m.modelsTotal = total
	m.mu.Unlock()
	return ready, done, total
}

// ---------------------------------------------------------------- lifecycle

func (m *LiveManager) Prepare(force bool) error {
	return m.prepareEnvironment(func(ctx context.Context) error {
		if !force {
			if _, _, err := m.resolveFFmpeg(); err != nil {
				if err := m.downloadFFmpeg(ctx, false); err != nil {
					return err
				}
			}
		}
		if err := m.prepareFiles(ctx, force); err != nil {
			return err
		}
		if force {
			return nil
		} // The advanced action reinstalls models only.
		// Warm the normal server dependency graph separately from models.ts.
		// Caching the server never executes it or opens the camera.
		deno, _, err := resolveDenoFor(m.core)
		if err != nil {
			return err
		}
		m.setLiveProgress("运行时组件", 0, 0)
		if err := m.runDependencyCommand(ctx, deno, []string{"cache", m.liveScript()}, "运行时组件"); err != nil {
			return err
		}
		return nil
	})
}

func (m *LiveManager) prepareEnvironment(prepare func(context.Context) error) error {
	// Reserve maintenance exclusively before checking either manager.
	// Normal live and replay starts take shared locks and remain concurrent.
	m.core.liveStartMu.Lock()
	defer m.core.liveStartMu.Unlock()
	if m.core.replay != nil && m.core.replay.Status().Running {
		return errors.New("请在录像回放结束后再更新识别组件")
	}
	sourceKind := "live"
	m.mu.Lock()
	if m.preparing || m.session != nil {
		m.mu.Unlock()
		return errors.New("实时识别正在运行或准备中")
	}
	m.preparing = true
	m.environmentOnly = true
	m.prepareGen++
	gen := m.prepareGen
	m.state = livePreparing
	m.message = "正在准备实时识别"
	m.lastError = ""
	m.lastSourceKind = sourceKind
	m.progress = nil
	ctx, cancel := context.WithCancel(context.Background())
	m.prepareCancel = cancel
	m.mu.Unlock()
	m.broadcast()

	go func() {
		defer func() {
			m.mu.Lock()
			if m.prepareGen == gen {
				m.prepareCancel = nil
				m.preparing = false
			}
			m.mu.Unlock()
		}()
		if err := prepare(ctx); err != nil {
			if errors.Is(err, context.Canceled) {
				m.resetToStopped(gen, "已取消")
				return
			}
			m.fail(gen, err)
			return
		}
		m.resetToStopped(gen, "准备完成")
	}()
	return nil
}

func (m *LiveManager) prepareFiles(ctx context.Context, force bool) error {
	m.core.liveInstallMu.Lock()
	defer m.core.liveInstallMu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if _, err := m.ensureScripts(true); err != nil {
		return withRepairPermissionHint(err)
	}
	ready, _, _ := m.refreshModels()
	if ready && !force {
		return nil
	}
	if err := m.runModels(ctx, force); err != nil {
		return withRepairPermissionHint(err)
	}
	m.refreshModels()
	return nil
}

// liveModelsArgs builds the Deno command for models.ts.
// Passing --no-config and --no-npm is critical: video-analyzer/deno.json
// declares `"nodeModulesDir": "auto"` with `npm:onnxruntime-node` (~110 MB),
// and without these flags Deno eagerly downloads onnxruntime-node from npm
// before executing a single line of models.ts (which only imports node:path).
func liveModelsArgs(script string, force bool) []string {
	args := []string{"run", "--no-config", "--no-npm", "-A", script}
	if force {
		args = append(args, "--force")
	}
	return args
}

func (m *LiveManager) runModels(ctx context.Context, force bool) error {
	deno, _, err := resolveDenoFor(m.core)
	if err != nil {
		return err
	}
	script := filepath.Join(m.runtimeRoot(), "video-analyzer", "live_next", "models.ts")
	args := liveModelsArgs(script, force)
	backoffs := []time.Duration{2 * time.Second, 4 * time.Second}
	var lastErr error
	for attempt := 0; attempt <= len(backoffs); attempt++ {
		if attempt == 0 {
			m.appendLog("run", "[models] 开始下载/校验识别模型")
		} else {
			delay := backoffs[attempt-1]
			m.appendLog("run", fmt.Sprintf("[models] 下载中断，%s 后重试 (%d/%d)", delay, attempt+1, len(backoffs)+1))
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-timer.C:
			}
		}
		lastErr = m.runModelsOnce(ctx, deno, args)
		if lastErr == nil || ctx.Err() != nil {
			return lastErr
		}
	}
	return lastErr
}

func (m *LiveManager) runModelsOnce(ctx context.Context, deno string, args []string) error {
	return m.runDependencyCommand(ctx, deno, args, "模型")
}
func (m *LiveManager) runDependencyCommand(ctx context.Context, deno string, args []string, component string) error {
	cmd := exec.CommandContext(ctx, deno, args...)
	cmd.Dir = m.liveWorkingDir()
	cmd.Env = m.childEnv("", true)
	configureChildProcess(cmd)

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		if component == "运行时组件" {
			return fmt.Errorf("无法启动运行时组件下载: %w", err)
		}
		return fmt.Errorf("无法启动模型下载: %w", err)
	}
	var linesMu sync.Mutex
	var lines []string
	record := func(line string) {
		linesMu.Lock()
		lines = append(lines, line)
		if len(lines) > 40 {
			lines = lines[len(lines)-40:]
		}
		linesMu.Unlock()
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go m.scanPipeWithHook(stdout, "out", &wg, record)
	go m.scanPipeWithHook(stderr, "err", &wg, record)
	err = cmd.Wait()
	wg.Wait()
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		linesMu.Lock()
		summary := errorSummary(err, lines)
		linesMu.Unlock()
		if component == "运行时组件" {
			return fmt.Errorf("运行时组件下载失败: %s", summary)
		}
		return fmt.Errorf("模型下载失败: %s", summary)
	}
	return nil
}

func (m *LiveManager) preflightStart(s LiveSettings, requestCamera bool) error {
	if s.SourceKind == "file" {
		if s.File == "" {
			return errors.New("请选择录像文件")
		}
		if fi, err := os.Stat(s.File); err != nil || fi.IsDir() {
			return fmt.Errorf("录像文件不存在: %s", s.File)
		}
	} else if strings.TrimSpace(s.Source) == "" {
		return errors.New("请选择采集源")
	}
	if !runtimeSupportedFor(s.SourceKind) {
		return errors.New("当前平台不支持实时采集；请改用录像回放")
	}
	if s.SourceKind == "live" {
		if err := m.checkLiveSourceAvailable(s.Source); err != nil {
			return err
		}
	}
	if s.SourceKind == "live" && !livePortAvailableOn(bindHostFor(s), s.Port) {
		return livePortBusyError(s.Port)
	}
	if _, _, err := m.resolveFFmpeg(); err != nil {
		return err
	}
	if _, _, err := resolveDenoFor(m.core); err != nil {
		return err
	}
	if s.SourceKind == "live" {
		if err := m.checkCameraPermission(requestCamera); err != nil {
			return err
		}
	}
	return nil
}

// Keep the configured OBS port free even when it is in the ephemeral range.
// Reconnecting browser sources must never see the local player's statistics.
func pickReplayPort(obsPort int) (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	if ln.Addr().(*net.TCPAddr).Port == obsPort {
		// Keep the first listener open so the second cannot get the same port.
		ln, err = net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return 0, err
		}
		defer ln.Close()
	}
	return ln.Addr().(*net.TCPAddr).Port, nil
}

func livePortBusyError(port int) error {
	return fmt.Errorf("端口 %d 已被占用，请在右上角「··· → 高级设置」中更换端口", port)
}

func (m *LiveManager) startSettings(kind string) LiveSettings {
	s := m.Settings()
	// The run kind is in-memory only: starting a replay must not overwrite the
	// persisted SourceKind that Start() and the settings UI rely on.
	s.SourceKind = kind
	if kind == "file" {
		// The LAN companion setting is a live output, not replay permission.
		s.LanCompanion = false
		s.LanToken = ""
		s.UILang = normalizeLiveUILang(s.ReplayUILang)
		s.FPS, s.Team = s.ReplayFPS, !s.ReplayNoTeam
		applyReplayTranslation(&s)
		s.AutoRestart, s.StartOnLaunch = false, false
		s.OffsetX, s.OffsetY, s.AutoLayout = 0, 0, true
	}
	return s
}

func (m *LiveManager) Start() error {
	return m.StartKind(m.Settings().SourceKind)
}

// StartKind starts an explicit source kind ("live" or "file") for this run
// without mutating the persisted SourceKind in live.json.
func (m *LiveManager) StartKind(kind string) error {
	return m.start(kind, 0)
}

func (m *LiveManager) start(kind string, restartGen int) error {
	m.core.liveStartMu.RLock()
	defer m.core.liveStartMu.RUnlock()
	if live := m.preferences; live != nil {
		live.mu.Lock()
		updating := live.preparing && live.environmentOnly
		live.mu.Unlock()
		if updating {
			return errors.New("识别组件正在更新，请稍后再开始录像回放")
		}
	}
	auto := restartGen != 0
	s := m.startSettings(kind)
	if err := m.preflightStart(s, !auto); err != nil {
		return err
	}
	m.mu.Lock()
	if auto && m.restartGen != restartGen {
		m.mu.Unlock()
		return nil
	}
	if m.preparing {
		m.mu.Unlock()
		return errors.New("实时识别正在准备中")
	}
	if m.session != nil {
		m.mu.Unlock()
		return errors.New("实时识别已在运行")
	}
	if m.restartTimer != nil {
		m.restartTimer.Stop()
		m.restartTimer = nil
	}
	m.restartGen++
	if !auto {
		m.restartAttempts = 0
		m.shortCrashes = 0
	}
	m.preparing = true
	m.environmentOnly = false
	m.prepareGen++
	gen := m.prepareGen
	m.state = livePreparing
	m.message = "正在准备实时识别"
	m.lastError = ""
	m.lastSourceKind = s.SourceKind
	m.progress = nil
	ctx, cancel := context.WithCancel(context.Background())
	m.prepareCancel = cancel
	m.mu.Unlock()
	m.broadcast()

	go func() {
		defer func() {
			m.mu.Lock()
			if m.prepareGen == gen {
				m.prepareCancel = nil
				m.preparing = false
			}
			m.mu.Unlock()
		}()
		if err := m.prepareFiles(ctx, false); err != nil {
			if errors.Is(err, context.Canceled) {
				m.resetToStopped(gen, "已取消")
				return
			}
			m.fail(gen, err)
			return
		}
		m.mu.Lock()
		if m.prepareGen != gen {
			m.mu.Unlock()
			return
		}
		m.state = liveStarting
		m.message = "正在启动实时识别"
		m.mu.Unlock()
		m.broadcast()
		if err := m.startProcess(s, gen); err != nil {
			if errors.Is(err, errLiveCanceled) {
				return
			}
			m.fail(gen, err)
		}
	}()
	return nil
}

func (m *LiveManager) startProcess(s LiveSettings, gen int) error {
	if s.SourceKind == "file" {
		if s.File == "" {
			return errors.New("请选择录像文件")
		}
		if fi, err := os.Stat(s.File); err != nil || fi.IsDir() {
			return fmt.Errorf("录像文件不存在: %s", s.File)
		}
	} else if strings.TrimSpace(s.Source) == "" {
		return errors.New("请选择采集源")
	}
	if !runtimeSupportedFor(s.SourceKind) {
		return errors.New("当前平台不支持实时采集；请改用录像回放")
	}
	if s.SourceKind == "live" {
		if err := m.checkCameraPermission(false); err != nil {
			return err
		}
	}
	if s.SourceKind == "file" {
		// Choose once, after model preparation, leaving the OBS port untouched.
		port, err := pickReplayPort(s.Port)
		if err != nil {
			return fmt.Errorf("没有可用的本地端口: %w", err)
		}
		s.Port = port
	} else if !livePortAvailableOn(bindHostFor(s), s.Port) {
		return livePortBusyError(s.Port)
	}
	ff, _, err := m.resolveFFmpeg()
	if err != nil {
		return err
	}
	deno, _, err := resolveDenoFor(m.core)
	if err != nil {
		return err
	}
	script := m.liveScript()
	if fi, err := os.Stat(script); err != nil || fi.IsDir() {
		return fmt.Errorf("实时识别脚本不完整: %s", script)
	}

	if _, err := os.Stat(filepath.Join(m.liveWorkingDir(), "node_modules", "onnxruntime-node")); err != nil {
		m.appendLog("run", "[live] 首次启动会下载 onnxruntime-node 原生依赖，可能需要几分钟")
		m.mu.Lock()
		if m.progress == nil {
			m.progress = &LiveProgress{Label: "运行时组件"}
		}
		m.mu.Unlock()
		m.broadcast()
	}

	m.mu.Lock()
	if m.prepareGen != gen {
		m.mu.Unlock()
		return errLiveCanceled
	}
	m.mu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(
		ctx,
		deno,
		liveServerArgs(s, script, m.layoutPath())...,
	)
	cmd.Dir = m.liveWorkingDir()
	cmd.Env = m.translationEnv(s, ff, true)
	inputKey := ""
	if s.SourceKind == "live" {
		inputKey = rand.Text()
		cmd.Env = append(cmd.Env, "S3SI_INPUT_KEY="+inputKey)
	}
	configureChildProcess(cmd)

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		cancel()
		return err
	}
	// On Windows a killed analyzer cannot run its Deno unload hook. Own
	// only this replay's cache so even a hard exit releases the copy.
	var remuxDir string
	if s.SourceKind == "file" {
		remuxDir, err = os.MkdirTemp("", "s3si-replay-")
		if err != nil {
			cancel()
			return fmt.Errorf("无法创建录像缓存目录: %w", err)
		}
		cmd.Env = append(cmd.Env, "S3SI_REMUX_DIR="+remuxDir)
	}
	if err := cmd.Start(); err != nil {
		cancel()
		m.cleanupReplayCache(remuxDir)
		return fmt.Errorf("无法启动实时识别: %w", err)
	}

	source := s.Source
	if s.SourceKind == "file" {
		source = s.File
	}
	sess := &liveSession{
		remuxDir:    remuxDir,
		inputKey:    inputKey,
		startConfig: s,
		cmd:         cmd,
		cancel:      cancel,
		port:        s.Port,
		sourceKind:  s.SourceKind,
		source:      source,
		lan:         s.LanCompanion,
		startedAt:   time.Now(),
		done:        make(chan struct{}),
	}
	sess.readers.Add(2)
	go m.scanPipe(stdout, "out", &sess.readers)
	go m.scanPipe(stderr, "err", &sess.readers)

	m.mu.Lock()
	if m.prepareGen != gen {
		m.mu.Unlock()
		sess.stopping.Store(true)
		cancel()
		killProcessTree(cmd)
		_ = cmd.Wait()
		sess.readers.Wait()
		m.cleanupReplayCache(remuxDir)
		return errLiveCanceled
	}
	m.session = sess
	m.lastSourceKind = sess.sourceKind
	m.preparing = false
	m.state = liveStarting
	m.message = "正在启动实时识别"
	m.lastError = ""
	m.startedAt = sess.startedAt
	m.matchActive = false
	m.matchEvents = nil
	m.health = nil
	m.clients, m.obsClients = 0, 0
	m.healthFails = 0
	m.mu.Unlock()
	m.broadcast()

	go m.monitor(sess)
	go m.pollHealth(ctx, sess)
	return nil
}

func runtimeSupportedFor(kind string) bool {
	if kind != "live" && kind != "file" {
		return false
	}
	// Live capture uses DirectShow, V4L2/X11 or AVFoundation; file replay is
	// plain ffmpeg and works on every supported desktop platform.
	return runtime.GOOS == "windows" || runtime.GOOS == "darwin" || runtime.GOOS == "linux"
}

func (m *LiveManager) Stop() error {
	m.mu.Lock()
	if m.prepareCancel != nil {
		m.prepareCancel()
		m.prepareCancel = nil
	}
	if m.restartTimer != nil {
		m.restartTimer.Stop()
		m.restartTimer = nil
	}
	m.restartGen++
	m.restartAttempts = 0
	m.shortCrashes = 0
	m.prepareGen++
	gen := m.prepareGen
	m.preparing = false
	sess := m.session
	if sess != nil {
		sess.stopping.Store(true)
	}
	m.mu.Unlock()

	if sess != nil {
		// Ask the live server to exit cleanly first: its SIGTERM handler
		// removes temp replay remux files.  Fall back to the hard kill when it
		// does not exit promptly.
		terminateProcessTree(sess.cmd)
		select {
		case <-sess.done:
		case <-time.After(1500 * time.Millisecond):
			if sess.cancel != nil {
				sess.cancel()
			}
			killProcessTree(sess.cmd)
			// Let monitor() reap the process and close its pipes. Without this
			// a fast Stop -> Start sees the old session and the old port still
			// held.
			select {
			case <-sess.done:
			case <-time.After(3 * time.Second):
				m.appendLog("err", "[live] 停止超时，仍将清理会话状态")
			}
		}
		if sess.cancel != nil {
			sess.cancel()
		}
	}
	m.mu.Lock()
	if m.prepareGen != gen {
		m.mu.Unlock()
		return nil
	}
	if m.session == sess {
		m.session = nil
	}
	m.state = liveStopped
	m.message = "已停止"
	m.lastError = ""
	m.health = nil
	m.clients, m.obsClients = 0, 0
	m.mode = ""
	m.progress = nil
	m.startedAt = time.Time{}
	m.mu.Unlock()
	m.broadcast()
	return nil
}

func (m *LiveManager) cleanupReplayCache(dir string) {
	if dir == "" {
		return
	}
	if err := os.RemoveAll(dir); err != nil {
		m.appendLog("err", "[replay] 无法清理临时录像缓存")
	}
}

func (m *LiveManager) monitor(sess *liveSession) {
	defer close(sess.done)
	err := sess.cmd.Wait()
	if sess.cancel != nil {
		sess.cancel()
	}
	sess.readers.Wait()
	m.cleanupReplayCache(sess.remuxDir)

	s := m.Settings()
	m.mu.Lock()
	if m.session != sess {
		m.mu.Unlock()
		return
	}
	m.session = nil
	m.health = nil
	m.clients, m.obsClients = 0, 0
	m.mode = ""
	gen := m.prepareGen
	stopping := sess.stopping.Load()
	m.mu.Unlock()

	if stopping {
		m.resetToStopped(gen, "已停止")
		return
	}
	if err != nil {
		m.fail(gen, fmt.Errorf("实时识别已退出: %w", err))
	} else {
		m.resetToStopped(gen, "进程已结束")
	}
	if !stopping && s.AutoRestart && sess.sourceKind == "live" && !quitting.Load() {
		lifetime := time.Since(sess.startedAt)
		m.mu.Lock()
		if m.prepareGen != gen {
			m.mu.Unlock()
			return
		}
		if lifetime < 30*time.Second {
			m.shortCrashes++
		} else {
			m.shortCrashes = 0
			m.restartAttempts = 0
		}
		crashes := m.shortCrashes
		attempt := m.restartAttempts
		m.mu.Unlock()
		if crashes >= 5 {
			m.appendLog("err", fmt.Sprintf("连续 %d 次短时崩溃，已停止自动重启", crashes))
			return
		}
		shift := attempt
		if shift > 3 {
			shift = 3
		}
		delay := 3 * time.Second * time.Duration(1<<shift)
		if delay > 30*time.Second {
			delay = 30 * time.Second
		}
		if m.scheduleAutoRestart(delay, gen) {
			m.appendLog("run", fmt.Sprintf("%s 后自动重启实时识别（短时崩溃 %d/5）", delay, crashes))
		}
	}
}

func (m *LiveManager) scheduleAutoRestart(delay time.Duration, sessionGen int) bool {
	m.mu.Lock()
	if m.prepareGen != sessionGen {
		m.mu.Unlock()
		return false
	}
	m.restartAttempts++
	if m.restartTimer != nil {
		m.restartTimer.Stop()
	}
	m.restartGen++
	gen := m.restartGen
	m.restartTimer = time.AfterFunc(delay, func() {
		m.mu.Lock()
		if m.restartGen != gen {
			m.mu.Unlock()
			return
		}
		m.restartTimer = nil
		busy := m.session != nil || m.preparing
		m.mu.Unlock()
		if busy || quitting.Load() {
			return
		}
		s := m.Settings()
		if !s.AutoRestart {
			return
		}
		// Auto-restart only ever belongs to live capture, regardless of the
		// persisted SourceKind selected in the settings UI.
		if err := m.start("live", gen); err != nil {
			m.appendLog("err", "自动重启失败: "+err.Error())
		}
	})
	m.mu.Unlock()
	return true
}

func (m *LiveManager) childEnv(ffmpeg string, modelsProgress bool, llmAPIKey ...string) []string {
	env := make([]string, 0, len(os.Environ())+8)
	for _, item := range os.Environ() {
		// Never let a parent process credential silently select a gateway key.
		// The GUI passes the key for this specific live/replay run below.
		if strings.HasPrefix(strings.ToUpper(item), "S3SI_LLM_API_KEY=") || strings.HasPrefix(strings.ToUpper(item), "S3SI_LLM_LOCK=") {
			continue
		}
		env = append(env, item)
	}
	env = append(env,
		"DENO_DIR="+filepath.Join(m.core.DataDir(), "deno-cache"),
		"DENO_NO_UPDATE_CHECK=1",
		"NO_COLOR=1",
		"CLICOLOR=0",
	)
	// Trust both Mozilla's bundled roots and the OS certificate store so
	// Windows proxies/accelerators with a system-installed CA work just
	// like Go's http.Client does.
	env = withDefaultEnv(env, "DENO_TLS_CA_STORE", "mozilla,system")
	s := m.Settings()
	if base := strings.TrimSpace(s.ModelsBaseURL); base != "" {
		env = append(env, "S3SI_MODELS_BASE_URL="+base)
	}
	if ffmpeg != "" {
		env = append(env, "S3SI_FFMPEG="+ffmpeg)
	}
	if modelsProgress {
		env = append(env, "S3SI_MODELS_PROGRESS=1")
	}
	if len(llmAPIKey) > 0 && strings.TrimSpace(llmAPIKey[0]) != "" {
		env = append(env, "S3SI_LLM_API_KEY="+strings.TrimSpace(llmAPIKey[0]))
	}
	return appendSystemProxyEnv(env)
}

func liveServerArgs(s LiveSettings, script, layoutFile string) []string {
	args := []string{
		"run", "-A", script,
		"--host", bindHostFor(s),
		"--port", strconv.Itoa(s.Port),
		"--fps", strconv.Itoa(s.FPS),
	}
	if s.LanCompanion {
		args = append(args, "--lan")
		if s.LanToken != "" {
			args = append(args, "--lan-token", s.LanToken)
		}
	}
	if s.SourceKind != "file" && layoutFile != "" {
		args = append(args, "--layout-file", layoutFile)
	}
	if s.SourceKind == "file" {
		// Build the event timeline once, as fast as the analyzer can read.
		// The player alone owns seeking, playback speed and looping.
		args = append(args, "--file", s.File, "--no-realtime")
		if s.Loop {
			args = append(args, "--loop-playback")
		}
	} else {
		args = append(args, "--source", s.Source)
	}
	if s.AutoLayout {
		args = append(args, "--auto-layout")
	} else if s.OffsetX != 0 || s.OffsetY != 0 {
		args = append(args, "--offset", fmt.Sprintf("%d,%d", s.OffsetX, s.OffsetY))
	}
	if !s.Team {
		args = append(args, "--no-team")
	}
	// Always explicit: the server defaults to "auto" too, but the GUI owns the
	// choice and a streamer-corrected language must reach the OCR head.
	lang := normalizeLiveUILang(s.UILang)
	args = append(args, "--ui-lang", lang)
	if remote, issue := translationAccess(s); s.LLM && issue == "" {
		args = append(args, "--llm-url", s.LLMUrl, "--llm-model", s.LLMModel)
		if remote {
			args = append(args, "--allow-remote-llm")
		}
	} else {
		args = append(args, "--no-llm")
	}
	return args
}

// ------------------------------------------------------------------ health

type liveHealthzWire struct {
	Mode           string  `json:"mode"`
	Clients        int     `json:"clients"`
	OBSClients     int     `json:"obs_clients"`
	QueueDepth     int     `json:"queue_depth"`
	QueueMs        float64 `json:"queue_ms"`
	ReplayAnalysis *struct {
		Status  string  `json:"status"`
		Start   float64 `json:"start"`
		Through float64 `json:"through"`
		Limit   float64 `json:"limit"`
	} `json:"replay_analysis"`
	Media *struct {
		Duration float64 `json:"duration"`
	} `json:"media"`
	// Health is the server's own verdict (video-analyzer/live_next/health.ts).
	// Absent on older servers, which the UI treats as "unknown, use the numbers".
	Health *struct {
		Status                    string  `json:"status"`
		Reason                    string  `json:"reason"`
		LagMs                     float64 `json:"lag_ms"`
		ProcessMs                 float64 `json:"process_ms"`
		FrameBudgetMs             float64 `json:"frame_budget_ms"`
		TargetFPS                 float64 `json:"target_fps"`
		FPSActual                 float64 `json:"fps_actual"`
		FramesTotal               int     `json:"frames_total"`
		LastFrameAgeMs            int     `json:"last_frame_age_ms"`
		CaptureDroppedFrames      int     `json:"capture_dropped_frames"`
		CaptureDropsRecent        int     `json:"capture_drops_recent"`
		CaptureReadMs             int     `json:"capture_read_ms"`
		CaptureMaxReadMs          int     `json:"capture_max_read_ms"`
		CaptureBlockedReads       int     `json:"capture_blocked_reads"`
		CaptureBlockedRecent      int     `json:"capture_blocked_recent"`
		CaptureBlockedConsecutive int     `json:"capture_blocked_consecutive"`
		CaptureBlockedTotalMs     int     `json:"capture_blocked_total_ms"`
		CaptureCurrentBlockMs     int     `json:"capture_current_block_ms"`
		CaptureWarning            bool    `json:"capture_warning"`
		QueueMs                   float64 `json:"queue_ms"`
		DroppedFrames             int     `json:"dropped_frames"`
	} `json:"health"`
	State *struct {
		EntryState    string   `json:"entry_state"`
		TimerValid    bool     `json:"timer_valid"`
		TimerSource   string   `json:"timer_source"`
		Active        bool     `json:"active"`
		Error         string   `json:"error"`
		BattleID      int      `json:"battle_id"`
		Kills         int      `json:"kills"`
		Translation   string   `json:"translation"`
		Deaths        int      `json:"deaths"`
		Assists       int      `json:"assists"`
		AliveSelf     int      `json:"alive_self"`
		AliveEnemy    int      `json:"alive_enemy"`
		TeamKills     int      `json:"team_kills"`
		TeamDeaths    int      `json:"team_deaths"`
		BattleT       float64  `json:"battle_t"`
		Timer         *float64 `json:"timer"`
		FPS           float64  `json:"fps"`
		Scene         string   `json:"scene"`
		Context       string   `json:"context"`
		HMM           string   `json:"hmm"`
		Confidence    float64  `json:"confidence"`
		LagMs         float64  `json:"lag_ms"`
		ProcessMs     float64  `json:"process_ms"`
		QueueDepth    int      `json:"queue_depth"`
		QueueMs       float64  `json:"queue_ms"`
		DroppedFrames int      `json:"dropped_frames"`
		LayoutOffset  *struct {
			Dx int `json:"dx"`
			Dy int `json:"dy"`
		} `json:"layout_offset"`
	} `json:"state"`
}

func (m *LiveManager) pollHealth(ctx context.Context, sess *liveSession) {
	client := &http.Client{Timeout: 900 * time.Millisecond, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	url := fmt.Sprintf("http://127.0.0.1:%d/healthz", sess.port)
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return
		}
		resp, err := client.Do(req)
		if err != nil {
			m.healthFailed(sess)
			continue
		}
		var wire liveHealthzWire
		err = json.NewDecoder(resp.Body).Decode(&wire)
		resp.Body.Close()
		if err != nil {
			m.healthFailed(sess)
			continue
		}
		m.healthOK(sess, wire)
	}
}

func (m *LiveManager) healthFailed(sess *liveSession) {
	m.mu.Lock()
	if m.session != sess {
		m.mu.Unlock()
		return
	}
	m.healthFails++
	changed := false
	// Starting can legitimately take a while (first ORT install, cold ONNX
	// load). Only a session that was already healthy can be "reconnecting";
	// a dead startup is handled by monitor().
	if m.healthFails >= 3 && m.state == liveRunning {
		m.state = liveReconnecting
		m.clients, m.obsClients = 0, 0
		m.message = "暂无响应，正在重连"
		changed = true
	}
	m.mu.Unlock()
	if changed {
		m.broadcast()
	}
}

func (m *LiveManager) healthOK(sess *liveSession, wire liveHealthzWire) {
	if wire.Mode != "" && sess.sourceKind != "" && wire.Mode != sess.sourceKind {
		m.healthFailed(sess)
		return
	}
	h := &LiveHealth{
		QueueDepth: wire.QueueDepth,
		QueueMs:    wire.QueueMs,
	}
	if wire.State != nil {
		s := wire.State
		h.Active = s.Active
		h.EntryState = s.EntryState
		h.TimerValid = s.TimerValid
		h.TimerSource = s.TimerSource
		h.Error = s.Error
		h.BattleID = s.BattleID
		h.Kills = s.Kills
		h.Translation = translationCode(s.Translation)
		h.Deaths = s.Deaths
		h.Assists = s.Assists
		h.AliveSelf = s.AliveSelf
		h.AliveEnemy = s.AliveEnemy
		h.TeamKills = s.TeamKills
		h.TeamDeaths = s.TeamDeaths
		h.BattleT = s.BattleT
		if s.Timer != nil {
			h.Timer = *s.Timer
			h.HasTimer = true
		}
		h.FPS = s.FPS
		h.Scene = s.Scene
		h.Context = s.Context
		h.HMM = s.HMM
		h.Confidence = s.Confidence
		h.LagMs = s.LagMs
		h.ProcessMs = s.ProcessMs
		if s.QueueDepth != 0 {
			h.QueueDepth = s.QueueDepth
		}
		if s.QueueMs != 0 {
			h.QueueMs = s.QueueMs
		}
		h.DroppedFrames = s.DroppedFrames
		if s.LayoutOffset != nil {
			h.LayoutX = s.LayoutOffset.Dx
			h.LayoutY = s.LayoutOffset.Dy
			h.HasLayout = true
		}
	}
	// The server's verdict is computed from the same state snapshot, so it is
	// authoritative for the pill. Its numbers win because they include the
	// measured rate and the frame budget the per-frame fields never carry.
	if wire.Health != nil {
		verdict := *wire.Health
		h.Status = verdict.Status
		h.Reason = verdict.Reason
		h.FrameBudgetMs = verdict.FrameBudgetMs
		h.TargetFPS = verdict.TargetFPS
		h.FPSActual = verdict.FPSActual
		h.FramesTotal = verdict.FramesTotal
		h.LastFrameAgeMs = verdict.LastFrameAgeMs
		h.CaptureDroppedFrames = verdict.CaptureDroppedFrames
		h.CaptureDropsRecent = verdict.CaptureDropsRecent
		h.CaptureReadMs = verdict.CaptureReadMs
		h.CaptureMaxReadMs = verdict.CaptureMaxReadMs
		h.CaptureBlockedReads = verdict.CaptureBlockedReads
		h.CaptureBlockedRecent = verdict.CaptureBlockedRecent
		h.CaptureBlockedConsecutive = verdict.CaptureBlockedConsecutive
		h.CaptureBlockedTotalMs = verdict.CaptureBlockedTotalMs
		h.CaptureCurrentBlockMs = verdict.CaptureCurrentBlockMs
		h.CaptureWarning = verdict.CaptureWarning
		h.LagMs = verdict.LagMs
		h.ProcessMs = verdict.ProcessMs
		h.QueueMs = verdict.QueueMs
		h.DroppedFrames = verdict.DroppedFrames
	}
	m.mu.Lock()
	if m.session != sess || sess.stopping.Load() {
		m.mu.Unlock()
		return
	}
	prev := m.health
	// After a reconnect, two consecutive polls may belong to different
	// battles even though both report active. Finish the old one before
	// trackMatchLocked replaces its counts and start time.
	changedBattle := prev != nil && prev.Active && h.Active && prev.BattleID != 0 && h.BattleID != 0 && prev.BattleID != h.BattleID
	started := prev != nil && !prev.Active && h.Active || changedBattle
	ended := prev != nil && prev.Active && !h.Active || changedBattle
	m.health = h
	m.clients = wire.Clients
	m.obsClients = wire.OBSClients
	replay := sess.sourceKind == "file" || wire.Mode == "file"
	if replay {
		m.obsClients = 0
		// EOF closes the analysis pass, but the same player keeps serving
		// the video and its timeline until the user stops or changes files.
		if pass := wire.ReplayAnalysis; pass != nil {
			h.ReplayAnalysis = pass.Status
			end := pass.Limit
			if media := wire.Media; media != nil && media.Duration > pass.Start && (end <= pass.Start || media.Duration < end) {
				end = media.Duration
			}
			if end > pass.Start {
				fraction := (pass.Through - pass.Start) / (end - pass.Start)
				h.ReplayPercent = int(min(99, max(0, fraction*100)))
			}
			if pass.Status == "complete" {
				h.ReplayPercent = 100
			}
		}
	}
	m.mode = wire.Mode
	m.healthFails = 0
	m.progress = nil
	if m.state == liveStarting || m.state == liveReconnecting {
		m.state = liveRunning
		m.message = ""
	}
	// Replaying a past battle has no relationship to wall-clock SplatNet
	// exports or live telemetry. Keep the player's stats in this session.
	var finished *RecentMatch
	if !replay && ended {
		// Use the last active snapshot: the payload that turned Active off is
		// usually the idle reset (all counters zero).
		finished = m.finishMatchLocked(*prev)
	}
	if !replay && h.Active {
		m.trackMatchLocked(h, started)
	}
	m.mu.Unlock()
	if finished != nil {
		go m.recordMatch(*finished)
	}
	m.broadcast()
}

// ------------------------------------------------------------------ logs

func (m *LiveManager) scanPipe(r interface{ Read([]byte) (int, error) }, stream string, wg *sync.WaitGroup) {
	m.scanPipeWithHook(r, stream, wg, nil)
}

func (m *LiveManager) scanPipeWithHook(r interface{ Read([]byte) (int, error) }, stream string, wg *sync.WaitGroup, onLine func(string)) {
	defer wg.Done()
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	// Some DirectShow builds flood stderr with the same message, evicting
	// session starts and the only copy of the original error within seconds.
	repeated := 0
	flush := func() {
		if repeated > 0 {
			m.appendLog(stream, fmt.Sprintf("[ffmpeg] suppressed %d repeat notices", repeated))
			repeated = 0
		}
	}
	defer flush()
	for sc.Scan() {
		text := sc.Text()
		if strings.HasPrefix(strings.TrimSpace(text), "Last message repeated ") {
			repeated++
			continue
		}
		flush()
		if onLine != nil {
			onLine(text)
		}
		m.appendLog(stream, text)
	}
}

func (m *LiveManager) appendLog(stream, text string) {
	text = strings.TrimRight(text, "\r\n")
	if text == "" {
		return
	}
	entry := LogEntry{
		ProfileID: "live",
		At:        time.Now().UTC().Format(time.RFC3339),
		Stream:    stream,
		Text:      text,
	}
	m.logMu.Lock()
	// Byte-level ticks already update LiveProgress. They need no history.
	if !strings.HasPrefix(text, "[models] progress ") {
		m.logs = append(m.logs, entry)
	}
	if len(m.logs) > liveLogLimit {
		m.logs = m.logs[len(m.logs)-liveLogLimit:]
	}
	logPath := m.logPath
	m.logMu.Unlock()

	// Progress ticks are frequent and already summarized by the progress bar;
	// keep them in memory but out of the on-disk log.
	if !strings.HasPrefix(text, "[models] progress ") {
		if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err == nil {
			if f, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
				_, _ = f.WriteString(entry.At + " [" + stream + "] " + text + "\n")
				_ = f.Close()
			}
		}
	}
	m.handleProgress(text)
	if m.preferences != nil {
		m.core.emit("replayLog", entry)
		return
	}
	m.core.emit("liveLog", entry)
}

type liveProgressLine struct {
	Index    int    `json:"index"`
	Count    int    `json:"count"`
	RelPath  string `json:"relPath"`
	Asset    string `json:"asset"`
	Received int64  `json:"received"`
	Bytes    int64  `json:"bytes"`
	Done     int64  `json:"done"`
	Total    int64  `json:"total"`
}

func (m *LiveManager) handleProgress(line string) {
	const prefix = "[models] progress "
	if strings.HasPrefix(line, prefix) {
		var p liveProgressLine
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, prefix)), &p); err != nil {
			return
		}
		label := p.Asset
		if label == "" {
			label = p.RelPath
		}
		if p.Count > 0 {
			label = fmt.Sprintf("%s (%d/%d)", label, p.Index, p.Count)
		}
		m.mu.Lock()
		m.progress = &LiveProgress{Label: label, Done: p.Done, Total: p.Total}
		m.mu.Unlock()
		m.broadcast()
		return
	}
	if strings.HasPrefix(line, "[models] downloading ") {
		label := strings.TrimPrefix(line, "[models] downloading ")
		if i := strings.Index(label, " ("); i > 0 {
			label = label[:i]
		}
		m.mu.Lock()
		if m.progress == nil {
			m.progress = &LiveProgress{Label: label}
		}
		m.mu.Unlock()
		m.broadcast()
		return
	}
	if strings.Contains(line, "Download https://") || strings.HasPrefix(strings.TrimSpace(line), "Download ") {
		m.mu.Lock()
		if m.progress == nil {
			m.progress = &LiveProgress{Label: "运行时组件"}
		}
		m.mu.Unlock()
		m.broadcast()
	}
}

func (m *LiveManager) Logs(limit int) []LogEntry {
	m.logMu.Lock()
	b := append([]LogEntry(nil), m.logs...)
	m.logMu.Unlock()
	if len(b) == 0 {
		b = readLogFile("live", m.logPath, limit)
	}
	if limit > 0 && len(b) > limit {
		b = b[len(b)-limit:]
	}
	return b
}

func (m *LiveManager) ClearLogs() error {
	m.logMu.Lock()
	m.logs = nil
	m.logMu.Unlock()
	if err := os.Remove(m.logPath); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func (m *LiveManager) OpenLog() error {
	if _, err := os.Stat(m.logPath); err != nil {
		return errors.New("还没有实时识别日志")
	}
	return mygo.Shell.OpenPath(m.logPath)
}

// livePreviewURL marks the browser preview opened from the GUI so overlay.html
// can show an idle hint without changing the clean OBS browser-source URL
// stored in LiveStatus.URL.
func livePreviewURL(raw string) string {
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	q := u.Query()
	q.Set("preview", "1")
	u.RawQuery = q.Encode()
	return u.String()
}

func (m *LiveManager) OpenURL() error {
	st := m.Status()
	if !st.Running || st.SourceKind == "file" || st.URL == "" {
		return errors.New("实时识别地址不可用")
	}
	return mygo.Shell.OpenExternal(livePreviewURL(st.URL))
}

// OpenReplayURL opens the file-replay player view. It is only available when
// the live server is running a recorded file.
func (m *LiveManager) OpenReplayURL() error {
	st := m.Status()
	if st.ReplayURL == "" {
		return errors.New("实时识别地址不可用")
	}
	return mygo.Shell.OpenExternal(st.ReplayURL)
}

func (m *LiveManager) PickFile() (string, error) {
	lang := m.core.Language()
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent: m.core.win,
		Title:  uiText(lang, "dialog.liveFileTitle"),
		Filters: []mygo.FileFilter{{
			Name:       uiText(lang, "dialog.liveFileFilter"),
			Extensions: []string{"mkv", "mp4", "mov", "webm", "ts", "avi"},
		}},
	})
	if err != nil {
		return "", err
	}
	if len(paths) == 0 {
		return "", errors.New("已取消")
	}
	return paths[0], nil
}
