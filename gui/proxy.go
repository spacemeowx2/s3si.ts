package main

import (
	"net/http"
	"net/url"
	"os"
	"strings"
)

// systemProxyConfig is the proxy configuration inherited from the operating
// system. Deno does not read the Windows WinINET proxy settings, so the GUI
// has to translate them into HTTP(S)_PROXY/NO_PROXY for the child process.
type systemProxyConfig struct {
	HTTPProxy  string
	HTTPSProxy string
	NoProxy    string
}

// systemProxyConfigFn is replaced in tests; production uses the platform
// implementation from proxy_windows.go / proxy_other.go.
var systemProxyConfigFn = readSystemProxy

func detectSystemProxy() systemProxyConfig {
	if systemProxyConfigFn == nil {
		return systemProxyConfig{}
	}
	return systemProxyConfigFn()
}

// normalizeProxyURL turns a bare WinINET host:port into a usable proxy URL.
// WinINET usually stores `127.0.0.1:7897` without a scheme.
func normalizeProxyURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if strings.Contains(raw, "://") {
		return raw
	}
	return "http://" + raw
}

// splitWinInetProxyServer handles all ProxyServer shapes:
//   - `127.0.0.1:7897` (plain host:port, used for both schemes)
//   - `http://127.0.0.1:7897` / `socks5://127.0.0.1:7897`
//   - `http=127.0.0.1:7897;https=127.0.0.1:7897` (per-scheme list)
func splitWinInetProxyServer(server string) (httpProxy, httpsProxy string) {
	server = strings.TrimSpace(server)
	if server == "" {
		return "", ""
	}

	if !strings.Contains(server, "=") {
		normalized := normalizeProxyURL(server)
		return normalized, normalized
	}

	for _, part := range strings.Split(server, ";") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		key, value, ok := strings.Cut(part, "=")
		if !ok {
			continue
		}
		key = strings.ToLower(strings.TrimSpace(key))
		switch key {
		case "http":
			httpProxy = normalizeProxyURL(value)
		case "https":
			httpsProxy = normalizeProxyURL(value)
		case "socks":
			// Do NOT rewrite a WinINET `socks=host:port` entry as an http://
			// proxy: sending HTTP CONNECT to a SOCKS-only port fails, and Deno
			// fetch does not support SOCKS proxies.
		}
	}

	// A ProxyServer entry that only lists one scheme still applies to both:
	// an HTTP proxy speaks CONNECT for https URLs.
	if httpProxy == "" {
		httpProxy = httpsProxy
	}
	if httpsProxy == "" {
		httpsProxy = httpProxy
	}
	return httpProxy, httpsProxy
}

// parseWinInetOverride converts ProxyOverride into a comma-separated NO_PROXY
// list. `<local>` means "bypass local addresses"; the GUI's own loopback
// traffic must always bypass the proxy, so 127.0.0.1 and localhost are always
// present.
func parseWinInetOverride(override string) string {
	seen := map[string]bool{}
	var out []string
	add := func(item string) {
		item = strings.TrimSpace(item)
		if item == "" {
			return
		}
		key := strings.ToLower(item)
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, item)
	}

	for _, part := range strings.Split(override, ";") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if strings.EqualFold(part, "<local>") {
			part = "localhost"
		}
		add(part)
	}
	add("127.0.0.1")
	add("localhost")
	return strings.Join(out, ",")
}

// parseWinInetProxy converts the WinINET ProxyServer/ProxyOverride registry
// values into proxy environment variables.
func parseWinInetProxy(server, override string) systemProxyConfig {
	server = strings.TrimSpace(server)
	if server == "" {
		return systemProxyConfig{}
	}
	httpProxy, httpsProxy := splitWinInetProxyServer(server)
	return systemProxyConfig{
		HTTPProxy:  httpProxy,
		HTTPSProxy: httpsProxy,
		NoProxy:    parseWinInetOverride(override),
	}
}

func envContainsKey(env []string, keys ...string) bool {
	for _, entry := range env {
		name, _, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		for _, key := range keys {
			if strings.EqualFold(name, key) {
				return true
			}
		}
	}
	return false
}

// mergeProxyEnv injects the detected proxy variables without overriding an
// explicit user configuration.
func mergeProxyEnv(env []string, cfg systemProxyConfig) []string {
	if cfg.HTTPProxy == "" && cfg.HTTPSProxy == "" && cfg.NoProxy == "" {
		return env
	}
	out := append([]string(nil), env...)
	if cfg.HTTPProxy != "" && !envContainsKey(env, "HTTP_PROXY", "http_proxy") {
		out = append(out, "HTTP_PROXY="+cfg.HTTPProxy)
	}
	if cfg.HTTPSProxy != "" && !envContainsKey(env, "HTTPS_PROXY", "https_proxy") {
		out = append(out, "HTTPS_PROXY="+cfg.HTTPSProxy)
	}
	if cfg.NoProxy != "" && !envContainsKey(env, "NO_PROXY", "no_proxy") {
		out = append(out, "NO_PROXY="+cfg.NoProxy)
	}
	return out
}

// appendSystemProxyEnv adds the detected system proxy to a child process
// environment.
func appendSystemProxyEnv(env []string) []string {
	return mergeProxyEnv(env, detectSystemProxy())
}

// proxyForRequest resolves the proxy URL for a request from a config, honoring
// the NO_PROXY bypass list.
func proxyForRequest(cfg systemProxyConfig, req *http.Request) (*url.URL, error) {
	if req == nil || req.URL == nil {
		return nil, nil
	}
	raw := cfg.HTTPProxy
	if strings.EqualFold(req.URL.Scheme, "https") {
		raw = cfg.HTTPSProxy
		if raw == "" {
			raw = cfg.HTTPProxy
		}
	}
	if raw == "" {
		return nil, nil
	}
	if bypassProxy(req.URL.Hostname(), cfg.NoProxy) {
		return nil, nil
	}
	return url.Parse(raw)
}

// httpProxyFunc checks the process environment first and falls back to the
// detected Windows system proxy. It is installed on http.DefaultTransport so
// the GUI's own downloads follow the same proxy as the uploader.
func httpProxyFunc(req *http.Request) (*url.URL, error) {
	if u, err := http.ProxyFromEnvironment(req); err == nil && u != nil {
		return u, nil
	}
	cfg := detectSystemProxy()
	// ProxyFromEnvironment returns nil both when no proxy is configured and
	// when NO_PROXY matches. Honor the environment bypass list in the fallback
	// too, otherwise a system proxy would capture internal hosts.
	if extra := envNoProxy(); extra != "" {
		cfg.NoProxy = strings.Trim(strings.Join([]string{cfg.NoProxy, extra}, ","), ",")
	}
	return proxyForRequest(cfg, req)
}

func envNoProxy() string {
	var parts []string
	for _, key := range []string{"NO_PROXY", "no_proxy"} {
		if value := strings.TrimSpace(os.Getenv(key)); value != "" {
			parts = append(parts, value)
		}
	}
	return strings.Join(parts, ",")
}

// bypassProxy implements the NO_PROXY matching rules for the system proxy:
// exact hosts, subdomains, `*.suffix` and `prefix.*` wildcards, and `*`.
func bypassProxy(host, noProxy string) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if host == "" {
		return true
	}
	for _, raw := range strings.Split(noProxy, ",") {
		pattern := strings.ToLower(strings.TrimSpace(raw))
		pattern = strings.TrimSuffix(pattern, ".")
		if pattern == "" {
			continue
		}
		if pattern == "*" {
			return true
		}
		if matchNoProxyHost(host, pattern) {
			return true
		}
	}
	return false
}

func matchNoProxyHost(host, pattern string) bool {
	if pattern == host {
		return true
	}
	if strings.Contains(pattern, "*") {
		return wildcardHostMatch(host, pattern)
	}
	// A plain domain also covers its subdomains, like NO_PROXY in Go.
	return strings.HasSuffix(host, "."+pattern)
}

func wildcardHostMatch(host, pattern string) bool {
	parts := strings.Split(pattern, "*")
	pos := 0
	for i, part := range parts {
		if part == "" {
			continue
		}
		idx := strings.Index(host[pos:], part)
		if idx < 0 {
			return false
		}
		if i == 0 && !strings.HasPrefix(pattern, "*") && idx != 0 {
			return false
		}
		pos += idx + len(part)
	}
	if !strings.HasSuffix(pattern, "*") {
		last := parts[len(parts)-1]
		if !strings.HasSuffix(host, last) {
			return false
		}
	}
	return true
}

func init() {
	if transport, ok := http.DefaultTransport.(*http.Transport); ok {
		transport.Proxy = httpProxyFunc
	}
}
