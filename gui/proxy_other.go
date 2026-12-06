//go:build !windows

package main

// readSystemProxy is a no-op outside Windows: Go's http.ProxyFromEnvironment
// already follows HTTP_PROXY/HTTPS_PROXY/NO_PROXY there.
func readSystemProxy() systemProxyConfig {
	return systemProxyConfig{}
}
