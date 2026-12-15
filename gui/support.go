package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"

	"os"
	"regexp"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"
)

// Support reports are the "something is broken, send me the logs" path. They
// are uploaded only when the user clicks the button; unlike telemetry there is
// no background sending.
//
// Privacy: the bundle carries app/runtime versions, the live-capture settings
// that matter for capture failures (source name, fps, port, toggles), and the
// tail of the user's logs. Tokens and the home directory are rewritten before
// the payload leaves the machine, and the body is capped so the receiver's
// 256 KB limit is never hit.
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
	// Values after a credential-ish key. Covers ffmpeg/deno/curl echo lines,
	// the share token and the Nintendo session cookies.
	supportSecretRE = regexp.MustCompile(`(?i)\b(iksm_session|session_token|gtoken|bullettoken|access_token|refresh_token|authorization|token)(\s*[:=]\s*)("?)([^\s"',;]+)`)
	supportBearerRE = regexp.MustCompile(`(?i)(bearer\s+)[A-Za-z0-9._\-+/=]+`)
	// The LAN companion URL embeds a short token in `?t=`.
	supportLANTokenRE = regexp.MustCompile(`([?&]t=)[A-Za-z0-9]+`)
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
	// Bearer first, so the JWT after it is gone before the key/value rule sees
	// only the "Authorization: Bearer" prefix.
	text = supportBearerRE.ReplaceAllString(text, "${1}[redacted]")
	text = supportLANTokenRE.ReplaceAllString(text, "${1}[redacted]")
	text = supportSecretRE.ReplaceAllString(text, "$1$2[redacted]")
	if home != "" && home != "/" {
		text = strings.ReplaceAll(text, home, "~")
	}
	if utf8.RuneCountInString(text) > supportMaxLogText {
		runes := []rune(text)
		text = string(runes[:supportMaxLogText-1]) + "…"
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

func supportEntryLines(entries []LogEntry, home string) []supportLogLine {
	out := make([]supportLogLine, 0, len(entries))
	for _, entry := range entries {
		text := redactSupportText(entry.Text, home)
		if strings.TrimSpace(text) == "" {
			continue
		}
		// The [models] progress lines are rewritten in place hundreds of times
		// per download and say nothing about a failure.
		if strings.HasPrefix(text, "[models] progress ") {
			continue
		}
		stream := entry.Stream
		if utf8.RuneCountInString(stream) > 16 {
			stream = string([]rune(stream)[:16])
		}
		out = append(out, supportLogLine{At: entry.At, Stream: stream, Text: text})
	}
	if len(out) > supportLogLimit {
		out = out[len(out)-supportLogLimit:]
	}
	return out
}

// supportLogs gathers the live log plus, when a profile is selected, that
// profile's uploader log. Both are already bounded by their stores.
func (s *Service) supportLogs(profileID string) []supportLogLine {
	home := supportHomeDir()
	lines := supportEntryLines(s.core.live.Logs(supportLogLimit), home)
	if strings.TrimSpace(profileID) != "" {
		if p, ok := s.core.profile(profileID); ok {
			profileLogs := s.core.logs.List(profileID, p.logPath(), supportLogLimit)
			lines = append(lines, supportEntryLines(profileLogs, home)...)
		}
	}
	if len(lines) > supportLogLimit {
		lines = lines[len(lines)-supportLogLimit:]
	}
	return lines
}

func (s *Service) supportPayload(in SupportReportInput) (supportPayload, error) {
	info := s.core.live.Info()
	settings := s.core.live.Settings()
	note := strings.TrimSpace(in.Note)
	if utf8.RuneCountInString(note) > supportMaxNote {
		// Clamp instead of failing: the report is still useful, and the user
		// should not lose an upload over a long paste.
		note = string([]rune(note)[:supportMaxNote])
	}
	note = redactSupportText(note, supportHomeDir())

	payload := supportPayload{
		ReportID:  supportReportID(),
		Kind:      "logs",
		CreatedAt: time.Now().UTC().Format(time.RFC3339),
		Note:      note,
		App: supportAppInfo{
			Version:  appVersion(),
			Platform: runtime.GOOS,
		},
		Runtime: supportRuntimeInfo{
			Shell:  appVersion(),
			Deno:   info.DenoVersion,
			FFmpeg: info.FFmpegVersion,
			OS:     runtime.GOOS,
			Arch:   runtime.GOARCH,
		},
		Settings: supportSettingsInfo{
			SourceKind:  settings.SourceKind,
			Source:      settings.Source,
			FPS:         settings.FPS,
			Port:        settings.Port,
			AutoLayout:  settings.AutoLayout,
			Team:        settings.Team,
			LLM:         settings.LLM,
			OffsetX:     settings.OffsetX,
			OffsetY:     settings.OffsetY,
			ModelsReady: info.ModelsReady,
		},
		Logs: s.supportLogs(in.ProfileID),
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
