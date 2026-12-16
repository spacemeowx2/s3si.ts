package main

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func withSystemProxy(t *testing.T, cfg systemProxyConfig) {
	t.Helper()
	previous := systemProxyConfigFn
	systemProxyConfigFn = func() systemProxyConfig { return cfg }
	t.Cleanup(func() { systemProxyConfigFn = previous })
}

func TestParseWinInetProxyPlainHostPort(t *testing.T) {
	cfg := parseWinInetProxy("127.0.0.1:7897", "")
	if cfg.HTTPProxy != "http://127.0.0.1:7897" {
		t.Fatalf("HTTPProxy = %q", cfg.HTTPProxy)
	}
	if cfg.HTTPSProxy != "http://127.0.0.1:7897" {
		t.Fatalf("HTTPSProxy = %q", cfg.HTTPSProxy)
	}
	if cfg.NoProxy != "127.0.0.1,localhost" {
		t.Fatalf("NoProxy = %q", cfg.NoProxy)
	}
}

func TestParseWinInetProxyEmptyServer(t *testing.T) {
	if cfg := parseWinInetProxy("", "*.local"); cfg != (systemProxyConfig{}) {
		t.Fatalf("empty ProxyServer should disable the system proxy, got %+v", cfg)
	}
}

func TestParseWinInetProxySchemePrefix(t *testing.T) {
	for _, server := range []string{
		"http://127.0.0.1:7897",
		"socks5://127.0.0.1:7897",
	} {
		cfg := parseWinInetProxy(server, "")
		if cfg.HTTPProxy != server || cfg.HTTPSProxy != server {
			t.Fatalf("%q parsed to http=%q https=%q", server, cfg.HTTPProxy, cfg.HTTPSProxy)
		}
	}
}

func TestParseWinInetProxyPerScheme(t *testing.T) {
	cfg := parseWinInetProxy(
		"http=127.0.0.1:7897;https=127.0.0.1:7898;socks=127.0.0.1:7899",
		"",
	)
	if cfg.HTTPProxy != "http://127.0.0.1:7897" {
		t.Fatalf("HTTPProxy = %q", cfg.HTTPProxy)
	}
	if cfg.HTTPSProxy != "http://127.0.0.1:7898" {
		t.Fatalf("HTTPSProxy = %q", cfg.HTTPSProxy)
	}
}

func TestParseWinInetProxyPerSchemeSingleEntryMirrors(t *testing.T) {
	cfg := parseWinInetProxy("https=127.0.0.1:7897", "")
	if cfg.HTTPProxy != "http://127.0.0.1:7897" || cfg.HTTPSProxy != "http://127.0.0.1:7897" {
		t.Fatalf("unexpected mirroring: http=%q https=%q", cfg.HTTPProxy, cfg.HTTPSProxy)
	}
}

func TestParseWinInetProxySocksOnlyMappedToSocks5h(t *testing.T) {
	cfg := parseWinInetProxy("socks=127.0.0.1:7897", "")
	if cfg.HTTPProxy != "socks5h://127.0.0.1:7897" || cfg.HTTPSProxy != "socks5h://127.0.0.1:7897" {
		t.Fatalf("socks-only WinINET entry must map to socks5h:// (never http://), got %+v", cfg)
	}
}

func TestParseWinHTTPProxyList(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"PROXY 127.0.0.1:7890; DIRECT", "http://127.0.0.1:7890"},
		{"HTTPS 127.0.0.1:7891", "http://127.0.0.1:7891"},
		{"SOCKS5 127.0.0.1:10808; DIRECT", "socks5h://127.0.0.1:10808"},
		{"SOCKS 127.0.0.1:10808", "socks5h://127.0.0.1:10808"},
		{"127.0.0.1:7897", "http://127.0.0.1:7897"},
		{"DIRECT", ""},
		{"", ""},
	}
	for _, tc := range cases {
		httpP, httpsP := parseWinHTTPProxyList(tc.in)
		if httpP != tc.want || httpsP != tc.want {
			t.Fatalf("parseWinHTTPProxyList(%q) = (%q, %q), want %q", tc.in, httpP, httpsP, tc.want)
		}
	}
}

func TestParseWinInetOverride(t *testing.T) {
	noProxy := parseWinInetOverride("*.local;10.*;<local>;localhost")
	entries := strings.Split(noProxy, ",")
	for _, want := range []string{
		"*.local", "10.*", "localhost", "127.0.0.1",
	} {
		if !slices.Contains(entries, want) {
			t.Fatalf("NoProxy %q missing %q", noProxy, want)
		}
	}
	if strings.Contains(noProxy, "<local>") {
		t.Fatalf("NoProxy still contains <local>: %q", noProxy)
	}
}

func TestMergeProxyEnvInjectsWhenUnset(t *testing.T) {
	cfg := systemProxyConfig{
		HTTPProxy:  "http://127.0.0.1:7897",
		HTTPSProxy: "http://127.0.0.1:7897",
		NoProxy:    "127.0.0.1,localhost",
	}
	env := mergeProxyEnv([]string{"PATH=/usr/bin"}, cfg)
	for _, want := range []string{
		"HTTP_PROXY=http://127.0.0.1:7897",
		"HTTPS_PROXY=http://127.0.0.1:7897",
		"NO_PROXY=127.0.0.1,localhost",
	} {
		if !slices.Contains(env, want) {
			t.Fatalf("env %q missing %q", env, want)
		}
	}
}

func TestMergeProxyEnvRespectsExistingCaseInsensitive(t *testing.T) {
	cfg := systemProxyConfig{
		HTTPProxy:  "http://127.0.0.1:7897",
		HTTPSProxy: "http://127.0.0.1:7897",
		NoProxy:    "127.0.0.1",
	}
	env := mergeProxyEnv([]string{
		"path=/usr/bin",
		"http_proxy=http://user-proxy:8080",
	}, cfg)

	for _, entry := range env {
		if strings.EqualFold(strings.SplitN(entry, "=", 2)[0], "HTTP_PROXY") {
			if !strings.Contains(entry, "user-proxy") {
				t.Fatalf("user HTTP_PROXY was overridden: %q", entry)
			}
		}
	}
	if !slices.Contains(env, "HTTPS_PROXY=http://127.0.0.1:7897") {
		t.Fatalf("HTTPS_PROXY was not injected: %q", env)
	}
}

func TestMergeProxyEnvNoopWhenNoSystemProxy(t *testing.T) {
	env := []string{"PATH=/usr/bin"}
	if got := mergeProxyEnv(env, systemProxyConfig{}); !slices.Equal(got, env) {
		t.Fatalf("env changed with empty config: %q", got)
	}
}

func TestProxyForRequestBypassesLoopbackAndWildcards(t *testing.T) {
	cfg := systemProxyConfig{
		HTTPProxy:  "http://127.0.0.1:7897",
		HTTPSProxy: "http://127.0.0.1:7897",
		NoProxy:    "127.0.0.1,localhost,*.local",
	}

	for _, raw := range []string{
		"http://127.0.0.1:8765/healthz",
		"http://localhost:8765/healthz",
		"http://printer.local/status",
	} {
		req := httptest.NewRequest(http.MethodGet, raw, nil)
		u, err := proxyForRequest(cfg, req)
		if err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		if u != nil {
			t.Fatalf("%s should bypass the proxy, got %v", raw, u)
		}
	}

	req := httptest.NewRequest(http.MethodGet, "https://stat.ink/api", nil)
	u, err := proxyForRequest(cfg, req)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if u == nil || u.String() != "http://127.0.0.1:7897" {
		t.Fatalf("expected proxy, got %v", u)
	}
}

func TestHTTPProxyFuncFallsBackToSystemProxy(t *testing.T) {
	t.Setenv("HTTP_PROXY", "")
	t.Setenv("HTTPS_PROXY", "")
	t.Setenv("NO_PROXY", "")
	cfg := systemProxyConfig{
		HTTPProxy:  "http://127.0.0.1:7897",
		HTTPSProxy: "http://127.0.0.1:7897",
		NoProxy:    "127.0.0.1,localhost",
	}
	withSystemProxy(t, cfg)

	req := httptest.NewRequest(http.MethodGet, "https://stat.ink/api", nil)
	u, err := httpProxyFunc(req)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if u == nil || u.String() != "http://127.0.0.1:7897" {
		t.Fatalf("expected system proxy fallback, got %v", u)
	}

	loopback := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8765/healthz", nil)
	u, err = httpProxyFunc(loopback)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if u != nil {
		t.Fatalf("loopback must bypass the proxy, got %v", u)
	}
}

func TestHTTPProxyFuncHonorsEnvNoProxyOnFallback(t *testing.T) {
	t.Setenv("HTTP_PROXY", "")
	t.Setenv("HTTPS_PROXY", "")
	t.Setenv("NO_PROXY", "internal.example")
	cfg := systemProxyConfig{
		HTTPProxy:  "http://127.0.0.1:7897",
		HTTPSProxy: "http://127.0.0.1:7897",
		NoProxy:    "127.0.0.1,localhost",
	}
	withSystemProxy(t, cfg)

	bypassed := httptest.NewRequest(http.MethodGet, "https://internal.example/api", nil)
	u, err := httpProxyFunc(bypassed)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if u != nil {
		t.Fatalf("NO_PROXY host must bypass the system proxy, got %v", u)
	}

	proxied := httptest.NewRequest(http.MethodGet, "https://stat.ink/api", nil)
	u, err = httpProxyFunc(proxied)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if u == nil || u.String() != "http://127.0.0.1:7897" {
		t.Fatalf("expected system proxy fallback, got %v", u)
	}
}

func TestMatchNoProxyHost(t *testing.T) {
	cases := []struct {
		host, pattern string
		want          bool
	}{
		{"example.com", "example.com", true},
		{"a.example.com", "example.com", true},
		{"evil-example.com", "example.com", false},
		{"printer.local", "*.local", true},
		{"127.0.0.1", "127.*", true},
		{"10.1.2.3", "10.*", true},
		{"anything", "*", true},
	}
	for _, tc := range cases {
		if got := matchNoProxyHost(tc.host, tc.pattern); got != tc.want {
			t.Fatalf("matchNoProxyHost(%q, %q) = %v, want %v", tc.host, tc.pattern, got, tc.want)
		}
	}
}
