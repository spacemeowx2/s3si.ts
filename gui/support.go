package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"
	"unicode/utf16"
)

// Support reports are the "something is broken, send me the logs" path. They
// are uploaded only when the user clicks the button; unlike telemetry there is
// no background sending.
//
// Use a capture category, never a recording path or an arbitrary device name.
// Keep the body below the receiver's 1 MiB limit.
const (
	supportMaxBodyBytes = 900 * 1024
	supportMaxNote      = 1900
	supportMaxLogText   = 1800
	supportLogLimit     = 2000
)

type supportLogLine struct {
	At     string `json:"at"`
	Stream string `json:"stream"`
	Text   string `json:"text"`
}

type supportAppInfo struct {
	Version  string `json:"version"`
	Platform string `json:"platform"`
}

type supportRuntimeInfo struct {
	Shell  string `json:"shell,omitempty"`
	Deno   string `json:"deno,omitempty"`
	FFmpeg string `json:"ffmpeg,omitempty"`
	OS     string `json:"os,omitempty"`
	Arch   string `json:"arch,omitempty"`
}

type supportSettingsInfo struct {
	SourceKind  string `json:"source_kind,omitempty"`
	Source      string `json:"source,omitempty"`
	FPS         int    `json:"fps,omitempty"`
	Port        int    `json:"port,omitempty"`
	AutoLayout  bool   `json:"auto_layout"`
	Team        bool   `json:"team"`
	LLM         bool   `json:"llm"`
	OffsetX     int    `json:"offset_x"`
	OffsetY     int    `json:"offset_y"`
	ModelsReady bool   `json:"models_ready"`
}

type supportPayload struct {
	ReportID  string              `json:"report_id"`
	Kind      string              `json:"kind"`
	CreatedAt string              `json:"created_at"`
	Note      string              `json:"note"`
	App       supportAppInfo      `json:"app"`
	Runtime   supportRuntimeInfo  `json:"runtime"`
	Settings  supportSettingsInfo `json:"settings"`
	Logs      []supportLogLine    `json:"logs"`
}

var (
	supportTranslationTimingRE = regexp.MustCompile(`^llm timing: queue_ms=[0-9]{1,10} request_ms=[0-9]{1,10} pending=[0-9]{1,3} in_flight=[0-9]{1,3}$`)
	// Values after a credential-ish key. Covers ffmpeg/deno/curl echo lines,
	// the share token and the Nintendo session cookies.
	supportSecretRE = regexp.MustCompile(`(?i)\b(iksm_session|gtoken|authorization|password|` +
		`(?:(?:session|bullet|access|refresh|id|lan)[_-]?)?token|[a-z]*api[_-]?key|` +
		`s3si_(?:input_key|share_token)|x-s3si-input|x-share-token)(["']?\s*[:=]\s*)["']?[^\s"',;]+`)
	supportBearerRE = regexp.MustCompile(`(?i)(bearer\s+)[A-Za-z0-9._\-+/=]+`)
	// The LAN companion URL embeds a short token in `?t=`.
	supportLANTokenRE = regexp.MustCompile(`([?&]t=)[^&\s"']+`)
	// Server startup, remux, FFmpeg errors and legacy OCR traces can contain
	// arbitrary paths, device labels, screen crops or player names. Suppress
	// the whole line so spaces and quoting cannot split private fields.
	supportPrivateRE = regexp.MustCompile(`(?i)(?:` +
		`^\s*(?:source:|layout:|replay:\s+(?:transcoding|remuxing)|llm:|feed\s|\[mode\] rule hint)|` +
		`\b(?:feed|victim|player_?name|nickname|(?:account|profile|player|user)_?id|username|email|cookie)\b["']?\s*[:=]|` +
		`data:image/|https?://[^/\s]+@|--(?:file|source|llm-url|llm-model|lan-token)\b|` +
		`\.(?:mp4|mkv|mov|avi|m4v|mts|m2ts|ts|flv|webm|png|jpe?g|webp)\b)`)
	supportHomeRE = regexp.MustCompile(`(?i)(?:[A-Z]:[\\/]|/)(?:users|home)[\\/][^\\/]+[\\/]`)
)

func supportReportID() string {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		return time.Now().UTC().Format("20060102150405")
	}
	return hex.EncodeToString(buf)
}

// redactSupportText removes credentials and local usernames from one log line
// or note before it is uploaded.
func redactSupportText(text, home string) string {
	if strings.HasPrefix(text, "llm timing:") && !supportTranslationTimingRE.MatchString(text) {
		return "[redacted]"
	}
	if supportPrivateRE.MatchString(text) {
		return "[redacted]"
	}
	// Older versions included the upstream response body on failure.
	if reason, ok := strings.CutPrefix(text, "llm name failed: "); ok {
		return "llm name failed: " + translationCode(reason)
	}
	// Bearer first, so the JWT after it is gone before the key/value rule sees
	// only the "Authorization: Bearer" prefix.
	text = supportBearerRE.ReplaceAllString(text, "${1}[redacted]")
	text = supportLANTokenRE.ReplaceAllString(text, "${1}[redacted]")
	text = supportSecretRE.ReplaceAllString(text, "$1$2[redacted]")
	if home != "" && home != "/" {
		text = strings.ReplaceAll(text, home, "~")
	}
	text = supportHomeRE.ReplaceAllString(text, "~/")
	return supportClamp(text, supportMaxLogText)
}

// The Worker's String.length counts UTF-16 units, including two per emoji.
func supportClamp(text string, limit int) string {
	units, cut := 0, 0
	for i, r := range text {
		units += utf16.RuneLen(r)
		if units <= limit {
			cut = i
		} else {
			return text[:cut] + "…"
		}
	}
	return text
}

func supportHomeDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return home
}

// Merge all sources before trimming. Equal timestamps preserve each log's
// original order. Never forward the profile ID or arbitrary stream metadata.
func (s *Service) supportLogs(profileID string) []supportLogLine {
	home := supportHomeDir()
	type timedLine struct {
		when time.Time
		line supportLogLine
	}
	var merged []timedLine
	add := func(kind string, entries []LogEntry) {
		for _, entry := range entries {
			// Old replay builds emitted "[live]" even when reading a file.
			text := strings.TrimSpace(entry.Text)
			text = strings.TrimPrefix(text, "[live] ")
			if text == "" || strings.HasPrefix(text, "[models] progress ") {
				continue
			}
			stream := entry.Stream
			switch stream {
			case "out", "err", "run", "stdout", "stderr", "login":
			default:
				stream = "log"
			}
			when, err := time.Parse(time.RFC3339Nano, entry.At)
			at := ""
			if err == nil {
				at = when.UTC().Format(time.RFC3339Nano)
			}
			text = "[" + kind + "] " + redactSupportText(text, home)
			merged = append(merged, timedLine{when, supportLogLine{
				At: at, Stream: stream, Text: supportClamp(text, supportMaxLogText),
			}})
		}
	}
	if m := s.core.live; m != nil {
		add("live", m.Logs(supportLogLimit))
	}
	if m := s.core.replay; m != nil {
		add("file", m.Logs(supportLogLimit))
	}
	if strings.TrimSpace(profileID) != "" && s.core.logs != nil {
		if p, ok := s.core.profile(profileID); ok {
			add("profile", s.core.logs.List(profileID, p.logPath(), supportLogLimit))
		}
	}
	slices.SortStableFunc(merged, func(a, b timedLine) int { return a.when.Compare(b.when) })
	lines := make([]supportLogLine, 0, supportLogLimit)
	for _, item := range merged[max(0, len(merged)-supportLogLimit):] {
		lines = append(lines, item.line)
	}
	return lines
}

func supportSettings(s LiveSettings) supportSettingsInfo {
	if s.SourceKind != "live" && s.SourceKind != "file" {
		s.SourceKind = ""
	}
	return supportSettingsInfo{
		SourceKind: s.SourceKind, Source: supportSource(s), Port: s.Port, FPS: s.FPS,
		AutoLayout: s.AutoLayout, Team: s.Team, LLM: s.LLM, OffsetX: s.OffsetX, OffsetY: s.OffsetY,
	}
}

func supportSource(s LiveSettings) string {
	if s.SourceKind != "live" || s.Source == "" {
		return ""
	}
	switch strings.ToLower(s.Source) {
	case "obs", "obs virtual camera":
		return "obs"
	}
	return "capture"
}

// Read each manager under its own lock. Only allow-listed fields leave this
// function. Session settings can differ from the user's next-start preferences.
func supportSession(m *LiveManager, kind string) (string, *supportSettingsInfo) {
	prefix := "[" + kind + "] state="
	if m == nil {
		return prefix + "unavailable mode=none", nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	state := m.state
	switch state {
	case liveStopped, livePreparing, liveStarting, liveRunning, liveReconnecting, liveError:
	default:
		state = "unknown"
	}
	sess := m.session
	if sess == nil {
		return prefix + state + " mode=none", nil
	}
	config := sess.startConfig
	config.SourceKind, config.Source, config.Port = sess.sourceKind, sess.source, sess.port
	if config.SourceKind != "live" && config.SourceKind != "file" {
		config.SourceKind = kind
	}
	_, issue := translationAccess(config)
	translation := "off"
	if issue != "" {
		config.LLM = false // liveServerArgs suppressed the unsafe request
		translation = issue
	} else if config.LLM {
		translation = "unknown"
	}
	entry, timer, active := "unknown", "unknown", "unknown"
	capture := ""
	if h := m.health; h != nil && m.state == liveRunning {
		switch h.EntryState {
		case "waiting_hud", "waiting_timer", "confirming", "in_match":
			entry = h.EntryState
		}
		active = fmt.Sprint(h.Active)
		if entry != "unknown" {
			timer = fmt.Sprint(h.TimerValid)
		}
		if h.Translation != "" && config.LLM {
			translation = translationCode(h.Translation)
		}
		if h.CaptureWarning || h.CaptureBlockedReads > 0 || h.CaptureReadMs > 0 {
			capture = fmt.Sprintf(
				" capture_read_ms=%d capture_max_read_ms=%d capture_blocked=%d capture_blocked_recent=%d capture_blocked_consecutive=%d capture_blocked_total_ms=%d capture_block_ms=%d capture_warning=%t",
				h.CaptureReadMs, h.CaptureMaxReadMs, h.CaptureBlockedReads,
				h.CaptureBlockedRecent, h.CaptureBlockedConsecutive,
				h.CaptureBlockedTotalMs, h.CaptureCurrentBlockMs,
				h.CaptureWarning,
			)
		}
	}
	line := fmt.Sprintf("%s%s mode=%s port=%d clients=%d obs_clients=%d active=%s entry=%s timer_valid=%s translation=%s%s",
		prefix, state, config.SourceKind, config.Port, m.clients, m.obsClients, active, entry, timer, translation, capture)
	settings := supportSettings(config)
	return line, &settings
}

func (s *Service) supportPayload(in SupportReportInput) (supportPayload, error) {
	manager := s.core.live
	if manager == nil {
		manager = s.core.replay
	}
	var info LiveInfo
	var settings supportSettingsInfo
	visible, origin := "unknown", "unavailable"
	if manager != nil {
		settings, origin = supportSettings(manager.Settings()), "saved"
		if manager.core != nil {
			info = manager.Info()
		}
	}
	if m := s.core.live; m != nil && m.core != nil {
		layout := m.Layout()
		modules := overlayModuleRefs(&layout)
		n := 0
		for _, module := range modules {
			if module.Visible {
				n++
			}
		}
		visible = fmt.Sprintf("%d/%d", n, len(modules))
	}
	lines := s.supportLogs(in.ProfileID)
	liveLine, live := supportSession(s.core.live, "live")
	fileLine, replay := supportSession(s.core.replay, "file")
	// The Worker has a single settings object. Prefer OBS when both are
	// running, and keep each actual port in its own independent summary.
	if live != nil {
		settings, origin = *live, "session"
	} else if replay != nil {
		settings, origin = *replay, "session"
	}
	at := time.Now().UTC().Format(time.RFC3339)
	for _, text := range []string{liveLine, fileLine, fmt.Sprintf("[support] settings=%s saved_live_visible_modules=%s", origin, visible)} {
		lines = append(lines, supportLogLine{At: at, Stream: "run", Text: text})
	}
	lines = lines[max(0, len(lines)-supportLogLimit):]
	settings.ModelsReady = info.ModelsReady
	home := supportHomeDir()
	note := supportClamp(redactSupportText(strings.TrimSpace(in.Note), home), supportMaxNote)

	payload := supportPayload{
		ReportID:  supportReportID(),
		Kind:      "logs",
		CreatedAt: at,
		Note:      note,
		App: supportAppInfo{
			Version:  appVersion(),
			Platform: runtime.GOOS,
		},
		Runtime: supportRuntimeInfo{
			Shell:  appVersion(),
			Deno:   supportClamp(redactSupportText(info.DenoVersion, home), 160),
			FFmpeg: supportClamp(redactSupportText(info.FFmpegVersion, home), 160),
			OS:     runtime.GOOS,
			Arch:   runtime.GOARCH,
		},
		Settings: settings,
		Logs:     lines,
	}
	return payload, nil
}

// encodeSupportPayload keeps the JSON under the receiver's body limit by
// dropping the oldest log lines, never by truncating a JSON document.
func encodeSupportPayload(payload supportPayload) ([]byte, supportPayload, error) {
	for {
		body, err := json.Marshal(payload)
		if err != nil {
			return nil, payload, err
		}
		if len(body) <= supportMaxBodyBytes || len(payload.Logs) == 0 {
			return body, payload, nil
		}
		drop := len(payload.Logs) / 4
		if drop < 10 {
			drop = 10
		}
		if drop > len(payload.Logs) {
			drop = len(payload.Logs)
		}
		payload.Logs = payload.Logs[drop:]
	}
}

// SubmitSupportReport uploads the bundle and returns the id the user can quote
// in a comment or issue.
func (s *Service) SubmitSupportReport(in SupportReportInput) (SupportReportResult, error) {
	payload, err := s.supportPayload(in)
	if err != nil {
		return SupportReportResult{}, err
	}
	body, payload, err := encodeSupportPayload(payload)
	if err != nil {
		return SupportReportResult{}, err
	}
	endpoint := s.core.live.shareEndpoint()
	if !endpointConfigured(endpoint) {
		return SupportReportResult{}, errShareUnconfigured
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	response, err := postShareLimited(ctx, endpoint+"/v1/logs", shareToken(), json.RawMessage(body), supportMaxBodyBytes)
	if err != nil {
		return SupportReportResult{}, err
	}
	status := "stored"
	if text, ok := response["status"].(string); ok && text != "" {
		status = text
	}
	return SupportReportResult{
		ReportID: payload.ReportID,
		Status:   status,
		LogLines: len(payload.Logs),
	}, nil
}
