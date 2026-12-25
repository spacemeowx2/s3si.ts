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
	case "", "ok", "waiting", "config", "consent", "timeout", "unavailable", "auth", "busy", "rejected", "response", "context", "model", "reasoning":
		return code
	}
	return "runtime"
}

// One file per loopback service, independent of model aliases and API keys.
// Only the OS lock is shared. No names, request data or settings go in it.
func (m *LiveManager) translationLock(s LiveSettings) string {
	if remote, issue := translationAccess(s); !s.LLM || remote || issue != "" {
		return ""
	}
	u, _ := url.Parse(strings.TrimSpace(s.LLMUrl))
	port, _ := strconv.Atoi(u.Port())
	if port == 0 {
		port = 80
		if u.Scheme == "https" {
			port = 443
		}
	}
	return filepath.Join(m.core.DataDir(), fmt.Sprintf("translation-%d.lock", port))
}

func (m *LiveManager) translationEnv(s LiveSettings, ffmpeg string, progress bool) []string {
	env := m.childEnv(ffmpeg, progress, s.LLMAPIKey)
	if lock := m.translationLock(s); lock != "" {
		env = append(env, "S3SI_LLM_LOCK="+lock)
	}
	return env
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
	}
	if lock := m.translationLock(s); lock != "" {
		args = append(args, "--allow-write="+strings.ReplaceAll(lock, ",", ",,"))
	}
	args = append(args, script, strings.TrimSpace(s.LLMUrl), strings.TrimSpace(s.LLMModel))
	if remote {
		args = append(args, "--allow-remote-llm")
	}
	// Allow local tests up to 20s for the shared slot, then up to 60s for
	// on-demand loading plus inference. The remote HTTP deadline stays 20s.
	deadline := 25 * time.Second
	if !remote {
		deadline = 85 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), deadline)
	defer cancel()
	cmd := exec.CommandContext(ctx, deno, args...)
	cmd.Env = m.translationEnv(s, "", false)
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
