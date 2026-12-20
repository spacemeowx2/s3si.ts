package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net"
	"net/url"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// An old enabled switch is not permission to send screenshots off-device.
// Binding the confirmation to both fields also covers edits outside the UI.
func translationConsent(s LiveSettings) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(strings.TrimSpace(s.LLMUrl)+"\x00"+strings.TrimSpace(s.LLMModel))))
}

// Existing approvals belong to live capture. Scope the persisted replay
// approval separately, even for the same URL and model.
const replayConsentPrefix = "file:"

func normalizeReplayTranslation(s *LiveSettings) {
	s.ReplayLLMUrl = strings.TrimSpace(s.ReplayLLMUrl)
	s.ReplayLLMModel = strings.TrimSpace(s.ReplayLLMModel)
	s.ReplayLLMAPIKey = strings.TrimSpace(s.ReplayLLMAPIKey)
	if !s.ReplayLLM {
		defaults := defaultLiveSettings()
		if s.ReplayLLMUrl == "" {
			s.ReplayLLMUrl = defaults.LLMUrl
		}
		if s.ReplayLLMModel == "" {
			s.ReplayLLMModel = defaults.LLMModel
		}
	}
	replay := *s
	applyReplayTranslation(&replay)
	if remote, issue := translationAccess(replay); !remote || issue != "" {
		s.ReplayLLMConsent = ""
	}
}

// Project onto a launch or probe copy only. A replay manager can project a
// second time when it reads settings from the live manager.
func applyReplayTranslation(s *LiveSettings) {
	s.LLM, s.LLMUrl, s.LLMModel = s.ReplayLLM, s.ReplayLLMUrl, s.ReplayLLMModel
	s.LLMAPIKey = s.ReplayLLMAPIKey
	s.LLMConsent = ""
	if approval, ok := strings.CutPrefix(s.ReplayLLMConsent, replayConsentPrefix); ok {
		s.LLMConsent = approval
	}
}

func translationAccess(s LiveSettings) (remote bool, issue string) {
	if !s.LLM {
		return false, ""
	}
	u, err := url.Parse(strings.TrimSpace(s.LLMUrl))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" ||
		u.User != nil || u.Fragment != "" || strings.TrimSpace(s.LLMModel) == "" {
		return false, "config"
	}
	if port := u.Port(); port != "" {
		if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
			return false, "config"
		}
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") || host == "::1" ||
		(!strings.Contains(host, ":") && net.ParseIP(host).IsLoopback()) {
		return false, ""
	}
	if s.LLMConsent != translationConsent(s) {
		return true, "consent"
	}
	return true, ""
}

// Never render arbitrary network errors from the subprocess or /healthz.
func translationCode(code string) string {
	switch code {
	case "", "ok", "waiting", "config", "consent", "timeout", "unavailable", "auth", "busy", "rejected", "response":
		return code
	}
	return "runtime"
}

// Only the explicit Test button uses this path. The shipped probe generates
// its own image and uses the same request and parser as live recognition.
func (m *LiveManager) probeTranslation(s LiveSettings) string {
	remote, issue := translationAccess(s)
	if !s.LLM {
		return "config"
	}
	if issue != "" {
		return issue
	}
	root, err := m.core.resourceRoot()
	if err != nil {
		return "runtime"
	}
	deno, _, err := resolveDenoFor(m.core)
	if err != nil {
		return "runtime"
	}
	script := filepath.Join(root, "live", "video-analyzer", "live_next", "llm-probe.ts")
	args := []string{
		"run", "--no-prompt", "--no-config", "--no-lock", "--allow-net", "--allow-env",
		script, strings.TrimSpace(s.LLMUrl), strings.TrimSpace(s.LLMModel),
	}
	if remote {
		args = append(args, "--allow-remote-llm")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, deno, args...)
	cmd.Env = m.childEnv("", false, s.LLMAPIKey)
	hideWindow(cmd)
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return "timeout"
	}
	code := translationCode(strings.TrimSpace(string(out)))
	if err != nil || code == "" || code == "waiting" {
		return "runtime"
	}
	return code
}
