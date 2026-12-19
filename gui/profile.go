package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// splashcatLang is the only SplatNet language Splashcat can parse: it looks
// gear and ability names up in its en-US localization table.
const splashcatLang = "en-US"

// Profile is one s3si profile: the credentials in profile.json, plus the
// GUI's own metadata in gui.json.
type Profile struct {
	ID  string
	Dir string

	metaMu sync.RWMutex
	meta   ProfileMeta

	// applyMu serializes concurrent SaveProfile calls so state and metadata
	// updates cannot interleave.
	applyMu sync.Mutex

	// stateMu serializes profile.json reads and writes. s3si.ts writes the
	// same file during a run (loginState/rankState), so unsynchronized GUI
	// writes could drop freshly refreshed tokens.
	stateMu sync.Mutex

	// pendingStatePatch holds settings edited while a run was active. The run's
	// own profile.json writes are merged on top of it when the run finishes.
	pendingMu         sync.Mutex
	pendingStatePatch map[string]any

	runMu   sync.Mutex
	running atomic.Bool
	deleted atomic.Bool

	// progress is the live phase parsed from this profile's s3si.ts output.
	progress UploadProgressTracker

	cancelMu sync.Mutex
	cancel   context.CancelFunc
}

func newProfile(id, dir, name string) *Profile {
	now := time.Now()
	next := now.Add(2 * time.Minute)
	p := &Profile{
		ID:  id,
		Dir: dir,
		meta: ProfileMeta{
			ID:              id,
			Name:            name,
			Enabled:         true,
			IntervalMinutes: 30,
			Exporters:       []string{"stat.ink", "file"},
			CreatedAt:       now,
			NextRunAt:       &next,
		},
	}
	p.progress.profileID = id
	return p
}

func (p *Profile) profilePath() string { return filepath.Join(p.Dir, "profile.json") }
func (p *Profile) metaPath() string    { return filepath.Join(p.Dir, "gui.json") }
func (p *Profile) logPath() string     { return filepath.Join(p.Dir, "logs", "run.log") }

func (p *Profile) load() error {
	if err := os.MkdirAll(p.Dir, 0o700); err != nil {
		return err
	}
	data, err := os.ReadFile(p.metaPath())
	if err == nil {
		var m ProfileMeta
		if err := json.Unmarshal(data, &m); err != nil {
			return fmt.Errorf("读取 %s 失败: %w", p.metaPath(), err)
		}
		p.meta = m
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if p.meta.ID == "" {
		p.meta.ID = p.ID
	}
	if p.meta.Name == "" {
		p.meta.Name = filepath.Base(p.Dir)
	}
	if p.meta.IntervalMinutes < 1 {
		p.meta.IntervalMinutes = 30
	}
	if len(p.meta.Exporters) == 0 {
		p.meta.Exporters = []string{"stat.ink"}
	}
	if p.meta.CreatedAt.IsZero() {
		p.meta.CreatedAt = time.Now()
	}
	if p.meta.NextRunAt == nil && p.meta.Enabled {
		n := time.Now().Add(30 * time.Second)
		p.meta.NextRunAt = &n
	}
	// A readable account must remain visible when the directory is read-only.
	// Defaults for legacy profiles are persisted on the next actual edit.
	return nil
}

func (p *Profile) saveMeta() error {
	p.metaMu.RLock()
	defer p.metaMu.RUnlock()
	return p.writeMetaLocked(p.meta)
}

func (p *Profile) writeMetaLocked(m ProfileMeta) error {
	if p.deleted.Load() {
		return os.ErrNotExist
	}
	return withRepairPermissionHint(writeJSONAtomic(p.metaPath(), m, 0o600))
}

func (p *Profile) snapshotMeta() ProfileMeta {
	p.metaMu.RLock()
	defer p.metaMu.RUnlock()
	m := p.meta
	m.Exporters = slices.Clone(p.meta.Exporters)
	return m
}

// User edits become visible to the scheduler only after a successful write.
func (p *Profile) editMeta(fn func(*ProfileMeta) bool) error {
	p.metaMu.Lock()
	defer p.metaMu.Unlock()
	next := p.meta
	if !fn(&next) {
		return nil
	}
	if err := p.writeMetaLocked(next); err != nil {
		return err
	}
	p.meta = next
	return nil
}

// The tray may resume only schedules it actually paused. A manual change
// takes ownership again, including a manual pause while the tray is paused.
func (p *Profile) setEnabled(enabled, tray bool) error {
	return p.editMeta(func(m *ProfileMeta) bool {
		if tray && ((!enabled && !m.Enabled) || (enabled && !m.PausedByTray)) {
			return false
		}
		m.PausedByTray = tray && !enabled
		m.Enabled = enabled
		m.NextRunAt = nil
		if enabled {
			n := addMinutes(time.Now(), 1)
			m.NextRunAt = &n
		}
		return true
	})
}

// Keep run progress and the retry deadline in memory even on a full disk,
// otherwise the scheduler would launch the same job every second.
func (p *Profile) updateMeta(fn func(*ProfileMeta)) {
	p.metaMu.Lock()
	defer p.metaMu.Unlock()
	fn(&p.meta)
	if err := p.writeMetaLocked(p.meta); err != nil {
		log.Printf("保存账号运行状态失败: %v", err)
	}
}

// readState reads profile.json, preserving every field s3si.ts owns.
func (p *Profile) readState() (map[string]any, error) {
	p.stateMu.Lock()
	defer p.stateMu.Unlock()
	return p.readStateLocked()
}

// readStateLocked is readState for callers already holding stateMu.
func (p *Profile) readStateLocked() (map[string]any, error) {
	if p.deleted.Load() {
		return nil, os.ErrNotExist
	}
	m, err := readJSONMap(p.profilePath())
	created := false
	if errors.Is(err, os.ErrNotExist) {
		m = defaultStateMap()
		created = true
	} else if err != nil {
		return nil, fmt.Errorf("读取 profile.json 失败: %w", err)
	}
	// Splashcat matches gear and ability names against its en-US data. A
	// localized profile makes its parser raise DoesNotExist, which Splashcat
	// returns as an opaque HTTP 500, so repair old profiles on every read.
	changed := false
	if slices.Contains(p.snapshotMeta().Exporters, "splashcat") &&
		jsonString(m, "userLang") != splashcatLang {
		setJSONString(m, "userLang", splashcatLang)
		changed = true
	}
	if created || changed {
		if err := p.writeStateLocked(m); err != nil {
			return nil, err
		}
	}
	return m, nil
}

func (p *Profile) writeState(m map[string]any) error {
	p.stateMu.Lock()
	defer p.stateMu.Unlock()
	return p.writeStateLocked(m)
}

// writeStateLocked is writeState for callers already holding stateMu.
func (p *Profile) writeStateLocked(m map[string]any) error {
	if p.deleted.Load() {
		return os.ErrNotExist
	}
	return writeJSONAtomic(p.profilePath(), m, 0o600)
}

func defaultStateMap() map[string]any {
	return map[string]any{
		"cacheDir":        "./cache",
		"fileExportPath":  "./export",
		"monitorInterval": 500,
		"userLang":        "zh-CN",
	}
}

func loginStateMap(state map[string]any) map[string]any {
	if m, ok := state["loginState"].(map[string]any); ok {
		return m
	}
	return map[string]any{}
}

// setupError explains why an upload would fail before it starts. A profile
// that still lacks an exporter's key must not launch s3si.ts, or s3si.ts
// prompts on stdin and exits with an unhelpful "EOF".
func setupError(state map[string]any, m ProfileMeta) string {
	if len(m.Exporters) == 0 {
		return "请选择一个导出目标"
	}
	for _, e := range m.Exporters {
		switch e {
		case "stat.ink":
			if jsonString(state, "statInkApiKey") == "" {
				return "请先在设置中填写 stat.ink API key"
			}
		case "splashcat":
			if jsonString(state, "splashcatApiKey") == "" {
				return "请先在设置中填写 Splashcat API key"
			}
		}
	}
	return ""
}

func (p *Profile) setupError() string {
	state, err := p.readState()
	if err != nil {
		return err.Error()
	}
	return setupError(state, p.snapshotMeta())
}

// Match ensureLogin in src/iksm.ts. An external file and a refreshable
// session both allow the uploader to obtain fresh SplatNet tokens.
func profileAuth(state map[string]any) ProfileView {
	login := loginStateMap(state)
	session := jsonString(login, "sessionToken")
	return ProfileView{
		TokenFile:       strings.TrimSpace(jsonString(state, "tokenFile")),
		HasSessionToken: session != "" && session != "null",
		HasGToken:       jsonString(login, "gToken") != "" && jsonString(login, "bulletToken") != "",
		NxapiConsent:    jsonBool(state, "nxapiConsent"),
	}
}

func profileHasCredentials(p ProfileView) bool {
	// Refreshing a lone session requires the interactive nxapi consent first.
	return (p.HasSessionToken && p.NxapiConsent) || p.HasGToken || p.TokenFile != ""
}

func profileUploadError(p ProfileView) string {
	if p.SetupError != "" {
		return p.SetupError
	}
	if !profileHasCredentials(p) {
		if p.HasSessionToken {
			return "请先阅读并同意 nxapi 登录说明"
		}
		return "请先登录 Nintendo 账号或设置外部令牌文件"
	}
	return ""
}

func (p *Profile) uploadError() string {
	return profileUploadError(p.view())
}

// staleSetupError reports whether an old error came from an exporter prompt
// that exited on EOF (a missing API key) and is no longer relevant after the
// settings were fixed.
func staleSetupError(msg string) bool {
	low := strings.ToLower(msg)
	return strings.Contains(low, "api key") ||
		strings.Contains(low, "eof")
}

func (p *Profile) view() ProfileView {
	m := p.snapshotMeta()
	state, err := p.readState()
	if err != nil {
		state = map[string]any{}
	}
	auth := profileAuth(state)
	reason := setupError(state, m)
	if err != nil {
		reason = err.Error()
	}
	exporters := m.Exporters
	if len(exporters) == 0 {
		exporters = []string{"stat.ink"}
	}
	var size int64
	if fi, err := os.Stat(p.profilePath()); err == nil {
		size = fi.Size()
	}
	return ProfileView{
		ID:               p.ID,
		Name:             m.Name,
		Dir:              p.Dir,
		ProfilePath:      p.profilePath(),
		Enabled:          m.Enabled,
		IntervalMinutes:  m.IntervalMinutes,
		Exporters:        slices.Clone(exporters),
		UserLang:         jsonString(state, "userLang"),
		NxapiClientId:    jsonString(state, "nxapiClientId"),
		StatInkApiKey:    jsonString(state, "statInkApiKey"),
		SplashcatApiKey:  jsonString(state, "splashcatApiKey"),
		TokenFile:        auth.TokenFile,
		FileExportPath:   jsonString(state, "fileExportPath"),
		CacheDir:         jsonString(state, "cacheDir"),
		HasSessionToken:  auth.HasSessionToken,
		HasGToken:        auth.HasGToken,
		NxapiConsent:     auth.NxapiConsent,
		LastRunAt:        timeString(m.LastRunAt),
		LastSuccessAt:    timeString(m.LastSuccessAt),
		NextRunAt:        timeString(m.NextRunAt),
		LastError:        m.LastError,
		SetupError:       reason,
		LastUploaded:     m.LastUploaded,
		Running:          p.running.Load(),
		LogPath:          p.logPath(),
		ProfileSizeLabel: humanBytes(size),
	}
}

func (p *Profile) apply(in ProfileInput) error {
	p.applyMu.Lock()
	defer p.applyMu.Unlock()

	name := strings.TrimSpace(in.Name)
	if name == "" {
		return errors.New("名称不能为空")
	}
	if in.IntervalMinutes < 1 || in.IntervalMinutes > 24*60 {
		return errors.New("间隔需要在 1 分钟到 24 小时之间")
	}
	exporters := sanitizeExporters(in.Exporters)
	if len(exporters) == 0 {
		return errors.New("至少选择一个导出目标")
	}
	p.stateMu.Lock()
	state, err := p.readStateLocked()
	if err != nil {
		p.stateMu.Unlock()
		return err
	}
	oldMeta := p.snapshotMeta()
	wasBlocked := setupError(state, oldMeta) != ""
	lang := strings.TrimSpace(in.UserLang)
	if slices.Contains(exporters, "splashcat") {
		lang = splashcatLang
	}
	settings := map[string]string{
		"userLang":        lang,
		"nxapiClientId":   strings.TrimSpace(in.NxapiClientId),
		"statInkApiKey":   strings.TrimSpace(in.StatInkApiKey),
		"splashcatApiKey": strings.TrimSpace(in.SplashcatApiKey),
		"tokenFile":       strings.TrimSpace(in.TokenFile),
		"fileExportPath":  strings.TrimSpace(in.FileExportPath),
		"cacheDir":        strings.TrimSpace(in.CacheDir),
	}
	for key, value := range settings {
		setJSONString(state, key, value)
	}
	nowBlocked := setupError(state, ProfileMeta{Exporters: exporters}) != ""
	if err := p.writeStateLocked(state); err != nil {
		p.stateMu.Unlock()
		return err
	}
	p.stateMu.Unlock()

	if p.running.Load() {
		// The run may overwrite profile.json (loginState/rankState) before it
		// ends; remember the settings so flushPendingStatePatch can re-apply
		// them on top of the run's fresher file.
		patch := make(map[string]any, len(settings))
		for key, value := range settings {
			patch[key] = value
		}
		p.mergePendingStatePatch(patch)
	}

	now := time.Now()
	return p.editMeta(func(m *ProfileMeta) bool {
		m.Name = name
		wasEnabled := m.Enabled
		oldInterval := m.IntervalMinutes
		m.Enabled = in.Enabled
		if in.Enabled {
			m.PausedByTray = false
		}
		m.IntervalMinutes = in.IntervalMinutes
		m.Exporters = exporters
		if wasBlocked && !nowBlocked {
			// The previous "API key missing" failure is no longer relevant.
			m.LastError = ""
		} else if !nowBlocked && staleSetupError(m.LastError) {
			m.LastError = ""
		}
		if !in.Enabled {
			m.NextRunAt = nil
		} else if !wasEnabled || m.NextRunAt == nil {
			// A newly enabled or newly unblocked profile uploads soon.
			n := now.Add(15 * time.Second)
			m.NextRunAt = &n
		} else if oldInterval != in.IntervalMinutes {
			n := now.Add(time.Duration(in.IntervalMinutes) * time.Minute)
			m.NextRunAt = &n
		}
		return true
	})
}

func (p *Profile) mergePendingStatePatch(patch map[string]any) {
	if len(patch) == 0 {
		return
	}
	p.pendingMu.Lock()
	defer p.pendingMu.Unlock()
	if p.pendingStatePatch == nil {
		p.pendingStatePatch = map[string]any{}
	}
	for key, value := range patch {
		p.pendingStatePatch[key] = value
	}
}

func (p *Profile) restorePendingStatePatch(patch map[string]any) {
	if len(patch) == 0 {
		return
	}
	p.pendingMu.Lock()
	defer p.pendingMu.Unlock()
	if p.pendingStatePatch == nil {
		p.pendingStatePatch = map[string]any{}
	}
	for key, value := range patch {
		if _, exists := p.pendingStatePatch[key]; !exists {
			p.pendingStatePatch[key] = value
		}
	}
}

// flushPendingStatePatch merges settings edited during a run into the
// profile.json s3si.ts wrote. Re-reading first preserves refreshed
// loginState/rankState that the uploader saved while the run was active.
func (p *Profile) flushPendingStatePatch() {
	p.pendingMu.Lock()
	if len(p.pendingStatePatch) == 0 {
		p.pendingMu.Unlock()
		return
	}
	patch := p.pendingStatePatch
	p.pendingStatePatch = nil
	p.pendingMu.Unlock()

	p.stateMu.Lock()
	defer p.stateMu.Unlock()
	state, err := p.readStateLocked()
	if err != nil {
		p.restorePendingStatePatch(patch)
		return
	}
	for key, value := range patch {
		if text, ok := value.(string); ok && text == "" {
			delete(state, key)
			continue
		}
		state[key] = value
	}
	if err := p.writeStateLocked(state); err != nil {
		p.restorePendingStatePatch(patch)
	}
}

func sanitizeExporters(in []string) []string {
	allowed := map[string]bool{"stat.ink": true, "splashcat": true, "file": true}
	var out []string
	for _, e := range in {
		e = strings.TrimSpace(e)
		if allowed[e] && !slices.Contains(out, e) {
			out = append(out, e)
		}
	}
	slices.Sort(out)
	return out
}

func (p *Profile) beginRun() (func(), bool) {
	if !p.runMu.TryLock() {
		return nil, false
	}
	if p.deleted.Load() {
		p.runMu.Unlock()
		return nil, false
	}
	p.running.Store(true)
	return func() {
		// Clear running before flushing so any concurrent SaveProfile either
		// queued a patch before Store(false) (flushed here) or observes
		// running==false after runMu unlocks. Covers both Runner and LoginFlow.
		p.running.Store(false)
		p.flushPendingStatePatch()
		p.runMu.Unlock()
	}, true
}

func (p *Profile) setCancel(cancel context.CancelFunc) {
	p.cancelMu.Lock()
	p.cancel = cancel
	p.cancelMu.Unlock()
}

func (p *Profile) cancelRun() {
	p.cancelMu.Lock()
	cancel := p.cancel
	p.cancelMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// hasCredentials reports whether a run could authenticate: a session token,
// SplatNet tokens, or an external token file.
func (p *Profile) hasCredentials() bool {
	state, err := p.readState()
	return err == nil && profileHasCredentials(profileAuth(state))
}
