package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
)

func TestLiveTranslationOptIn(t *testing.T) {
	c := testCore(t)
	legacy := []byte(`{"llm":true,"llmUrl":"https://gateway.example/v1/chat/completions","llmModel":"vision","startOnLaunch":true}`)
	if err := os.WriteFile(c.live.settingsPath(), legacy, 0o600); err != nil {
		t.Fatal(err)
	}
	c.live.loadSettings()
	settings := c.live.Settings()
	if !settings.LLM || c.live.probeTranslation(settings) != "consent" {
		t.Fatal("legacy settings must require approval before sending data")
	}
	blocked := func(s LiveSettings) {
		t.Helper()
		for _, kind := range []string{"live", "file"} {
			s.SourceKind = kind
			args := liveServerArgs(normalizeLiveSettings(s), "server.ts", "")
			if !slices.Contains(args, "--no-llm") || slices.Contains(args, "--llm-url") {
				t.Fatalf("unapproved gateway reached %s", kind)
			}
		}
	}
	blocked(settings)
	settings.LLMConsent = translationConsent(settings)
	if _, err := c.live.SaveSettings(settings); err != nil {
		t.Fatal(err)
	}
	c.live.loadSettings()
	args := liveServerArgs(c.live.Settings(), "server.ts", "")
	if !slices.Contains(args, "--allow-remote-llm") || !slices.Contains(args, settings.LLMUrl) {
		t.Fatal("approved settings not retained")
	}
	for _, url := range []string{
		"https://other.example", "http://127.0.0.1.example.org", "http://192.168.1.7",
		"http://username:secret@localhost", "http://127.0.0.1:70000", "file:///tmp", "",
	} {
		changed := settings
		changed.LLMUrl = url
		blocked(changed)
	}
	settings.LLMModel = "other"
	blocked(settings)
	settings.LLM = false
	if normalizeLiveSettings(settings).LLMConsent != "" {
		t.Fatal("disabling translation must revoke approval")
	}
}

func translationProbeCore(t *testing.T) *Core {
	t.Helper()
	// Exercise the real Deno probe with an isolated copy of the three files
	// included by bundle:live. No model files, player data or external requests.
	root := t.TempDir()
	dir := filepath.Join(root, "live", "video-analyzer", "live_next")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"llm-probe.ts", "llm-name.ts", "png.ts"} {
		data, err := os.ReadFile(filepath.Join("..", "video-analyzer", "live_next", file))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, file), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return newTestCoreFromOptions(t, testCoreOptions{resourcesDir: root})
}

func TestLiveTranslationSyntheticProbe(t *testing.T) {
	c := translationProbeCore(t)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("loopback translation must bypass the system proxy")
		w.WriteHeader(http.StatusForbidden)
	}))
	defer proxy.Close()
	for _, name := range []string{"http_proxy", "HTTP_PROXY"} {
		t.Setenv(name, proxy.URL)
	}
	for _, name := range []string{"no_proxy", "NO_PROXY"} {
		t.Setenv(name, "")
	}
	var calls atomic.Int32
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		wantKey := "probe-key"
		if r.URL.Path == "/auth" {
			wantKey = "replay-key"
		}
		if r.Header.Get("Authorization") != "Bearer "+wantKey {
			t.Error("translation probe did not forward the configured API key")
		}
		payload, err := io.ReadAll(r.Body)
		if err != nil || !json.Valid(payload) || !strings.Contains(string(payload), "data:image/png;base64,") ||
			strings.Contains(string(payload), "private-recording") || strings.Contains(string(payload), "CAT") {
			t.Error("expected a synthetic image without a recording path or answer")
		}
		if r.URL.Path == "/auth" {
			http.Error(w, "secret", http.StatusUnauthorized)
			return
		}
		fmt.Fprint(w, `{"choices":[{"message":{"content":"CAT（猫）"}}]}`)
	}))
	defer gateway.Close()
	s := defaultLiveSettings()
	s.File = "private-recording"
	s.LLMUrl = gateway.URL
	if c.live.probeTranslation(s) != "config" || calls.Load() != 0 {
		t.Fatal("a disabled probe sent a request")
	}
	s.LLM = true
	s.LLMAPIKey = "probe-key"
	if got := c.live.probeTranslation(s); got != "ok" {
		t.Fatalf("synthetic check failed, got %q", got)
	}
	s.ReplayLLM, s.ReplayLLMUrl, s.ReplayLLMModel = true, gateway.URL+"/auth", "replay"
	s.ReplayLLMAPIKey = "replay-key"
	if got := c.replay.probeTranslation(*translationForMode(&s, "file")); got != "auth" || calls.Load() != 2 {
		t.Fatalf("wrong replay gateway or status %q, calls %d", got, calls.Load())
	}
	if got := c.live.probeTranslation(*translationForMode(&s, "live")); got != "ok" || calls.Load() != 3 {
		t.Fatalf("replay test redirected live test, got %q", got)
	}
}

func TestLiveTranslationSharedLocalModel(t *testing.T) {
	c := translationProbeCore(t)
	t.Setenv("S3SI_LLM_LOCK", filepath.Join(t.TempDir(), "parent-lock"))
	var active, calls atomic.Int32
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if active.Add(1) != 1 {
			t.Error("two processes posted to the same local model at once")
		}
		defer active.Add(-1)
		calls.Add(1)
		var payload struct {
			Effort string `json:"reasoning_effort"`
		}
		if json.NewDecoder(r.Body).Decode(&payload) != nil || payload.Effort != "none" {
			t.Error("the synthetic check did not request non-thinking mode")
		}
		time.Sleep(160 * time.Millisecond)
		fmt.Fprint(w, `{"choices":[{"message":{"content":"CAT（猫）"}}]}`)
	}))
	defer gateway.Close()
	s := defaultLiveSettings()
	s.LLM, s.LLMUrl, s.LLMModel = true, gateway.URL+"/v1/chat/completions", "lmstudio/qwen/qwen3.5-4b"
	replay := s
	replay.LLMModel = "Qwen3.5-4B"
	replay.LLMUrl = strings.Replace(s.LLMUrl, "127.0.0.1", "localhost", 1)
	lock := c.live.translationLock(s)
	if lock == "" || lock != c.replay.translationLock(replay) {
		t.Fatal("local model aliases must share a lock")
	}
	for _, other := range []string{"http://127.0.0.1:3425", "https://example.com/v1"} {
		separate := s
		separate.LLMUrl = other
		separate.LLMConsent = translationConsent(separate)
		if c.live.translationLock(separate) == lock {
			t.Fatal("unrelated gateway locked")
		}
	}
	replay.LLMUrl = s.LLMUrl
	results := make(chan string, 3)
	for _, mgr := range []*LiveManager{c.live, c.replay, c.live} {
		go func() {
			settings := s
			if mgr == c.replay {
				settings = replay
			}
			results <- mgr.probeTranslation(settings)
		}()
	}
	for range 3 {
		if result := <-results; result != "ok" {
			t.Errorf("translation returned %q", result)
		}
	}
	if info, err := os.Stat(lock); err != nil || info.Size() != 0 || calls.Load() != 3 {
		t.Fatal("expected three serialized requests and an empty lock file")
	}
}

func TestNativeTranslationConsentAndFailure(t *testing.T) {
	c := testCore(t)
	settings := defaultLiveSettings()
	settings.LLMUrl = "https://gateway.example/v1/chat/completions"
	settings.ReplayLLM = true
	settings.ReplayLLMUrl, settings.ReplayLLMModel = defaultLiveSettings().LLMUrl, "replay"
	c.ui.liveSettings.Set(&settings)
	c.ui.liveStatus.Set(&LiveStatus{State: liveStopped})
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if err := tt.Click("更多"); err != nil {
		t.Fatal(err)
	}
	if err := tt.ChooseMenuItem("日文 ID 中文翻译"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText(T(LanguageZhCN, "live.config.llmHint", nil)) {
		t.Fatal("missing gateway requirement")
	}
	if err := tt.Click("日文 ID 中文翻译"); err != nil {
		t.Fatal(err)
	}
	if !tt.HasText(T(LanguageZhCN, "live.translation.privacy", nil)) {
		t.Fatal("missing disclosure")
	}
	if btn, ok := tt.AccessByRole(ui.RoleButton, "测试翻译"); !ok || !btn.Disabled {
		t.Fatal("gateway check must wait for permission")
	}
	if err := tt.Click(T(LanguageZhCN, "live.translation.consentLabel", nil)); err != nil {
		t.Fatal(err)
	}
	if btn, ok := tt.AccessByRole(ui.RoleButton, "测试翻译"); !ok || btn.Disabled {
		t.Fatal("gateway test unavailable after consent")
	}
	if err := tt.Click("关闭"); err != nil {
		t.Fatal(err)
	}
	for _, code := range []string{"auth", "context", "model", "reasoning", "http://private.example/token", "ok"} {
		c.ui.liveStatus.Set(&LiveStatus{Running: true, State: liveRunning, SourceKind: "live", Health: &LiveHealth{Translation: code}})
		got := strings.Join(tt.Texts(), " ")
		if strings.Contains(got, "private.example") || strings.Contains(got, "保留原名") != (code != "ok") {
			t.Fatalf("incorrect fallback for %q: %s", code, got)
		}
		if code == "context" || code == "model" || code == "reasoning" {
			if !strings.Contains(got, T(LanguageZhCN, "live.translation."+code, nil)) {
				t.Fatalf("missing actionable error for %q", code)
			}
		}
	}
	c.ui.replayStatus.Set(&LiveStatus{Running: true, State: liveRunning, SourceKind: "file", Health: &LiveHealth{Translation: "timeout"}})
	if strings.Contains(strings.Join(tt.Texts(), " "), "翻译超时") {
		t.Fatal("replay gateway error leaked onto the live tab")
	}
	c.ui.liveTab.Set(liveTabReplay)
	if !strings.Contains(strings.Join(tt.Texts(), " "), "翻译超时") {
		t.Fatal("the replay tab must display its own gateway failure")
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeTranslationProviderGuide(t *testing.T) {
	c := testCore(t)
	settings := defaultLiveSettings()
	c.ui.liveSettings.Set(&settings)
	c.ui.liveStatus.Set(&LiveStatus{State: liveStopped})
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	if err := tt.Click("更多"); err != nil {
		t.Fatal(err)
	}
	if err := tt.ChooseMenuItem("日文 ID 中文翻译"); err != nil {
		t.Fatal(err)
	}
	if err := tt.Click(T(LanguageZhCN, "live.translation.guide", nil)); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		T(LanguageZhCN, "live.translation.guideTitle", nil),
		T(LanguageZhCN, "live.translation.guideAuth", nil),
		T(LanguageZhCN, "live.translation.guide.openai.title", nil),
		T(LanguageZhCN, "live.translation.guide.openrouter.title", nil),
		T(LanguageZhCN, "live.translation.guide.ollama.title", nil),
		T(LanguageZhCN, "live.translation.guide.magpie.title", nil),
		"http://127.0.0.1:11434/v1/chat/completions",
		"http://127.0.0.1:3425/v1/chat/completions",
	} {
		if !tt.HasText(want) {
			t.Fatalf("translation guide missing %q: %q", want, tt.Texts())
		}
	}
	assertNoSignalWarnings(t, tt)
}

func TestLiveTranslationReplayIsolation(t *testing.T) {
	c := testCore(t)
	s := defaultLiveSettings()
	s.SourceKind = "file" // an old saved tab was never consent to upload a recording
	s.LLM, s.LLMUrl, s.LLMModel = true, "https://live.example/chat", "vision"
	s.LLMAPIKey = "live-key"
	s.LLMConsent = translationConsent(s)
	save := func(config LiveSettings) LiveSettings {
		t.Helper()
		if _, err := c.live.SaveSettings(config); err != nil {
			t.Fatal(err)
		}
		c.live.loadSettings()
		return c.live.Settings()
	}
	check := func(kind, wantURL, wantModel string) {
		t.Helper()
		m := c.live
		if kind == "file" {
			m = c.replay
		}
		args := liveServerArgs(m.startSettings(kind), "server.ts", "")
		if wantURL == "" {
			if !slices.Contains(args, "--no-llm") || slices.Contains(args, "--llm-url") || slices.Contains(args, "--allow-remote-llm") {
				t.Fatalf("unsafe %s arguments: %v", kind, args)
			}
		} else if !slices.Contains(args, "--allow-remote-llm") || !slices.Contains(args, wantURL) || !slices.Contains(args, wantModel) {
			t.Fatalf("wrong %s translation options: %v", kind, args)
		}
	}
	s = save(s)
	check("live", s.LLMUrl, s.LLMModel)
	check("file", "", "")
	if c.live.startSettings("live").LLMAPIKey != "live-key" || c.replay.startSettings("file").LLMAPIKey != "" {
		t.Fatal("live API key leaked into the replay lane or was not retained")
	}
	if s.ReplayLLM || s.ReplayLLMUrl == s.LLMUrl || s.ReplayLLMConsent != "" {
		t.Fatal("replay inherited a live setting from a legacy install")
	}
	s.ReplayLLM, s.ReplayLLMUrl, s.ReplayLLMModel = true, s.LLMUrl, s.LLMModel
	s.ReplayLLMAPIKey = "replay-key"
	s.ReplayLLMConsent = s.LLMConsent
	s = save(s)
	if s.ReplayLLMConsent != "" {
		t.Fatal("a live approval was accepted for a recording")
	}
	check("file", "", "")
	s.ReplayLLMUrl, s.ReplayLLMModel = "https://replay.example/chat", "second"
	s.ReplayLLMConsent = replayConsentPrefix + translationConsent(*translationForMode(&s, "file"))
	s = save(s)
	check("file", s.ReplayLLMUrl, s.ReplayLLMModel)
	check("live", s.LLMUrl, s.LLMModel)
	if c.live.startSettings("live").LLMAPIKey != "live-key" || c.replay.startSettings("file").LLMAPIKey != "replay-key" {
		t.Fatal("live and replay did not retain independent API keys")
	}
	for _, change := range []func(*LiveSettings){
		func(v *LiveSettings) { v.ReplayLLMUrl += "/other" },
		func(v *LiveSettings) { v.ReplayLLMModel += "-other" },
		func(v *LiveSettings) { v.ReplayLLM = false },
	} {
		edited := s
		change(&edited)
		if save(edited).ReplayLLMConsent != "" {
			t.Fatal("edited replay retained its old permission")
		}
		check("file", "", "")
		check("live", s.LLMUrl, s.LLMModel)
	}
	s.LLM = false
	save(s)
	check("live", "", "")
	check("file", s.ReplayLLMUrl, s.ReplayLLMModel)
}

func TestNativeTranslationIndependentControls(t *testing.T) {
	c := testCore(t)
	s := defaultLiveSettings()
	s.LLM, s.LLMUrl = true, "https://gateway.example/chat"
	s.LLMConsent = translationConsent(s)
	s.ReplayLLMUrl, s.ReplayLLMModel = s.LLMUrl, s.LLMModel
	c.ui.liveSettings.Set(&s)
	c.ui.liveStatus.Set(&LiveStatus{SourceKind: "live", Running: true, State: liveRunning})
	c.ui.liveTab.Set(liveTabReplay)
	c.ui.view.Set(viewLive)
	tt := ui.NewTester(c.ui.viewRoot, 1120, 900)
	label := T(LanguageZhCN, "live.config.llm", nil)
	click := func(text string) {
		t.Helper()
		if err := tt.Click(text); err != nil {
			t.Fatal(err)
		}
	}
	open := func(scope string) {
		t.Helper()
		click("更多")
		if err := tt.ChooseMenuItem(label); err != nil {
			t.Fatal(err)
		}
		if !tt.HasText(T(LanguageZhCN, scope, nil)) {
			t.Fatalf("missing scope %s", scope)
		}
	}
	checkSwitch := func(enabled, locked bool) {
		t.Helper()
		toggle, ok := tt.AccessByRole(ui.RoleSwitch, label)
		if !ok || toggle.Disabled != locked || toggle.Checked != enabled {
			t.Fatalf("wrong translation switch: %+v", toggle)
		}
	}
	open("live.translation.replayScope")
	checkSwitch(false, false)
	c.ui.liveBusy.Set("start-live")
	checkSwitch(false, false)
	click(label)
	if test, ok := tt.AccessByRole(ui.RoleButton, "测试翻译"); !ok || !test.Disabled {
		t.Fatal("replay test reused live permission for the same gateway")
	}
	click(T(LanguageZhCN, "live.translation.consentLabel", nil))
	if test, ok := tt.AccessByRole(ui.RoleButton, "测试翻译"); !ok || test.Disabled {
		t.Fatal("replay test unavailable after independent approval")
	}
	click("关闭")
	c.live.loadSettings()
	if got := c.live.Settings(); got.LLMConsent != s.LLMConsent || got.ReplayLLMConsent == "" || !got.ReplayLLM {
		t.Fatal("closing immediately lost a permission")
	}
	c.ui.liveBusy.Set("")
	c.ui.liveStatus.Set(&LiveStatus{State: liveStopped})
	c.ui.replayStatus.Set(&LiveStatus{SourceKind: "file", Running: true, State: liveRunning})
	c.ui.replayBusy.Set("start-replay")
	c.ui.liveTab.Set(liveTabDashboard)
	open("live.translation.liveScope")
	checkSwitch(true, false)
	click(label)
	click("关闭")
	c.live.loadSettings()
	if got := c.live.Settings(); got.LLM || got.LLMConsent != "" || !got.ReplayLLM || got.ReplayLLMConsent == "" {
		t.Fatal("revoking live translation affected replay or failed to persist")
	}
	c.ui.liveTab.Set(liveTabReplay)
	open("live.translation.replayScope")
	checkSwitch(true, true)
	c.ui.replayBusy.Set("")
	checkSwitch(true, true)
	c.ui.replayStatus.Set(&LiveStatus{State: liveStopped})
	checkSwitch(true, false)
	click(label)
	c.live.loadSettings()
	if got := c.live.Settings(); got.ReplayLLM || got.ReplayLLMConsent != "" {
		t.Fatal("replay permission was not revoked on disk")
	}
	assertNoSignalWarnings(t, tt)
}

func TestNativeTranslationWriteFailureRestoresConsentControls(t *testing.T) {
	for _, kind := range []string{"live", "file"} {
		t.Run(kind, func(t *testing.T) {
			c := testCore(t)
			s := defaultLiveSettings()
			s.LLM, s.ReplayLLM = true, true
			s.LLMUrl = "https://gateway.example/v1"
			s.ReplayLLMUrl, s.ReplayLLMModel = s.LLMUrl, s.LLMModel
			s.LLMConsent = translationConsent(s)
			s.ReplayLLMConsent = replayConsentPrefix + s.LLMConsent
			if _, err := c.live.SaveSettings(s); err != nil {
				t.Fatal(err)
			}
			c.ui.liveSettings.Set(&s)
			// Make replacement fail even under an elevated test account.
			if err := os.Remove(c.live.settingsPath()); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(c.live.settingsPath(), 0700); err != nil {
				t.Fatal(err)
			}
			tt := ui.NewTester(func() { c.ui.translationPanel(kind) }, 1000, 880)
			consent := T(LanguageZhCN, "live.translation.consentLabel", nil)
			toggle := T(LanguageZhCN, "live.config.llm", nil)
			for _, label := range []string{consent, toggle} {
				if err := tt.Click(label); err != nil {
					t.Fatal(err)
				}
				tt.Frame()
				check, ok := tt.AccessByRole(ui.RoleCheckBox, consent)
				sw, exists := tt.AccessByRole(ui.RoleSwitch, toggle)
				if !ok || !exists || !check.Checked || !sw.Checked {
					t.Fatal("the dialog advertised a revocation that failed to save")
				}
			}
			assertNoSignalWarnings(t, tt)
		})
	}
}
