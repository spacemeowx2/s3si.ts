package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Sharing is opt-in and off by default. `Asked` only records that the user
// has seen the explanation, so the first-run dialog does not reappear; it is
// never a proxy for consent.
type ShareSettings struct {
	Asked    bool `json:"asked"`
	Consent  bool `json:"consent"`
	RawVideo bool `json:"rawVideo"`
	// AutoSend is a second, default-off opt-in: with it on, a newly queued
	// sample is posted right away instead of waiting for the send button.
	AutoSend bool   `json:"autoSend"`
	Endpoint string `json:"endpoint"`
}

// ShareStatus is the settings plus the local queue state shown in the UI.
type ShareStatus struct {
	Asked        bool   `json:"asked"`
	Consent      bool   `json:"consent"`
	RawVideo     bool   `json:"rawVideo"`
	AutoSend     bool   `json:"autoSend"`
	Endpoint     string `json:"endpoint"`
	Active       bool   `json:"active"`
	OutboxCount  int    `json:"outboxCount"`
	OutboxPath   string `json:"outboxPath"`
	LastQueuedAt string `json:"lastQueuedAt"`
	LastSentAt   string `json:"lastSentAt"`
	LastError    string `json:"lastError"`
}

// ShareResult reports one submit or flush.
type ShareResult struct {
	Queued int    `json:"queued"`
	Sent   int    `json:"sent"`
	Failed int    `json:"failed"`
	Note   string `json:"note"`
}

// shareState is what gets persisted in <user data>/sharing.json. Credentials
// never live here: the only network identity is an optional receiver URL.
type shareState struct {
	ShareSettings
	LastQueuedAt string `json:"lastQueuedAt,omitempty"`
	LastSentAt   string `json:"lastSentAt,omitempty"`
	LastError    string `json:"lastError,omitempty"`
}

var errShareDisabled = errors.New("未授权数据共享，样本未保存也未发送")

// ShareManager owns the consent flag, the local outbox and the optional
// upload path. Every send goes through Submit/Flush, and both check consent
// while holding the lock.
type ShareManager struct {
	mu      sync.Mutex
	dataDir string
	now     func() time.Time
	client  *http.Client
	state   shareState
}

func NewShareManager(dataDir string, now func() time.Time) *ShareManager {
	if now == nil {
		now = time.Now
	}
	m := &ShareManager{dataDir: dataDir, now: now, client: http.DefaultClient}
	m.load()
	return m
}

func (m *ShareManager) statePath() string { return filepath.Join(m.dataDir, "sharing.json") }

func (m *ShareManager) outboxDir() string { return filepath.Join(m.dataDir, "share", "outbox") }

func (m *ShareManager) sentDir() string { return filepath.Join(m.dataDir, "share", "sent") }

func (m *ShareManager) load() {
	data, err := os.ReadFile(m.statePath())
	if err != nil {
		return
	}
	var s shareState
	if err := json.Unmarshal(data, &s); err != nil {
		return
	}
	normalized, err := normalizeShareSettings(s.ShareSettings)
	if err != nil {
		// A corrupt endpoint must not silently enable an upload path.
		normalized = ShareSettings{Asked: s.Asked}
	}
	s.ShareSettings = normalized
	m.state = s
}

func normalizeShareSettings(in ShareSettings) (ShareSettings, error) {
	out := ShareSettings{
		Asked:    in.Asked,
		Consent:  in.Consent,
		RawVideo: in.RawVideo && in.Consent,
		Endpoint: strings.TrimSpace(in.Endpoint),
	}
	// Auto-send needs consent AND a receiver; without one it would silently
	// degrade, so it is reported as off rather than looking active.
	out.AutoSend = in.AutoSend && out.Consent && out.Endpoint != ""
	if len(out.Endpoint) > 2048 {
		return out, errors.New("接收端地址过长")
	}
	if out.Endpoint == "" {
		return out, nil
	}
	u, err := url.Parse(out.Endpoint)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return out, errors.New("接收端必须是 http/https 地址")
	}
	if u.User != nil {
		return out, errors.New("接收端地址不能包含账号密码")
	}
	return out, nil
}

func (m *ShareManager) saveLocked() error {
	return writeJSONAtomic(m.statePath(), m.state, 0o600)
}

func (m *ShareManager) Settings() ShareSettings {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.state.ShareSettings
}

// Save is the only writer of the consent flag. Turning consent off also
// clears raw-video permission, so a later re-enable starts from the safe
// default again.
func (m *ShareManager) Save(in ShareSettings) (ShareStatus, error) {
	normalized, err := normalizeShareSettings(in)
	if err != nil {
		return ShareStatus{}, err
	}
	m.mu.Lock()
	m.state.ShareSettings = normalized
	if !normalized.Consent {
		m.state.RawVideo = false
		m.state.AutoSend = false
	}
	err = m.saveLocked()
	status := m.statusLocked()
	m.mu.Unlock()
	return status, err
}

func (m *ShareManager) Status() ShareStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.statusLocked()
}

func (m *ShareManager) statusLocked() ShareStatus {
	return ShareStatus{
		Asked:        m.state.Asked,
		Consent:      m.state.Consent,
		RawVideo:     m.state.RawVideo,
		AutoSend:     m.state.AutoSend,
		Endpoint:     m.state.Endpoint,
		Active:       m.state.Consent && m.state.Endpoint != "",
		OutboxCount:  countJSONFiles(m.outboxDir()),
		OutboxPath:   m.outboxDir(),
		LastQueuedAt: m.state.LastQueuedAt,
		LastSentAt:   m.state.LastSentAt,
		LastError:    m.state.LastError,
	}
}

func countJSONFiles(dir string) int {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	n := 0
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		n++
	}
	return n
}
