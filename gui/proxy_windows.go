//go:build windows

package main

import (
	"strings"
	"syscall"
	"unsafe"
)

// winInetRegistryKey is where Windows stores the per-user system proxy.
const winInetRegistryKey = `Software\Microsoft\Windows\CurrentVersion\Internet Settings`

const (
	winHttpAccessTypeNoProxy    = 1
	winHttpAccessTypeNamedProxy = 3
	winHttpAutoProxyConfigURL   = 0x00000002
)

type winHttpAutoProxyOptions struct {
	Flags                 uint32
	AutoDetectFlags       uint32
	AutoConfigURL         *uint16
	Reserved              uintptr
	ReservedLen           uint32
	AutoLogonIfChallenged int32
}

type winHttpProxyInfo struct {
	AccessType  uint32
	Proxy       *uint16
	ProxyBypass *uint16
}

var (
	winhttpDLL              = syscall.NewLazyDLL("winhttp.dll")
	procWinHttpOpen         = winhttpDLL.NewProc("WinHttpOpen")
	procWinHttpSetTimeouts  = winhttpDLL.NewProc("WinHttpSetTimeouts")
	procWinHttpGetProxyURL  = winhttpDLL.NewProc("WinHttpGetProxyForUrl")
	procWinHttpCloseHandle  = winhttpDLL.NewProc("WinHttpCloseHandle")
	kernel32DLL             = syscall.NewLazyDLL("kernel32.dll")
	procGlobalFree          = kernel32DLL.NewProc("GlobalFree")
)

// queryRegistryValue reads a raw registry value, resizing the buffer when the
// first size probe reports ERROR_MORE_DATA.
func queryRegistryValue(key syscall.Handle, name string) (uint32, []byte, error) {
	namePtr, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return 0, nil, err
	}
	var valueType uint32
	var size uint32
	err = syscall.RegQueryValueEx(key, namePtr, nil, &valueType, nil, &size)
	if err != nil && err != syscall.ERROR_MORE_DATA {
		return 0, nil, err
	}
	if size == 0 {
		return valueType, nil, nil
	}
	buf := make([]byte, size)
	if err := syscall.RegQueryValueEx(key, namePtr, nil, &valueType, &buf[0], &size); err != nil {
		return 0, nil, err
	}
	return valueType, buf[:size], nil
}

func readRegistryString(key syscall.Handle, name string) string {
	valueType, data, err := queryRegistryValue(key, name)
	if err != nil || len(data) < 2 {
		return ""
	}
	if valueType != syscall.REG_SZ && valueType != syscall.REG_EXPAND_SZ {
		return ""
	}
	ptr := (*uint16)(unsafe.Pointer(&data[0]))
	return syscall.UTF16ToString(unsafe.Slice(ptr, len(data)/2))
}

func readRegistryDWORD(key syscall.Handle, name string) (uint32, bool) {
	valueType, data, err := queryRegistryValue(key, name)
	if err != nil || valueType != syscall.REG_DWORD || len(data) < 4 {
		return 0, false
	}
	return *(*uint32)(unsafe.Pointer(&data[0])), true
}

func utf16PtrToString(p *uint16) string {
	if p == nil {
		return ""
	}
	// Cap the scan at 32K UTF-16 code units to guard against malformed pointers.
	return syscall.UTF16ToString(unsafe.Slice(p, 32768))
}

// resolveWinHttpPAC evaluates a Windows PAC script (AutoConfigURL) for a
// representative external HTTPS target so GUI downloads and Deno subprocesses
// inherit PAC-based proxy clients as well as manual ProxyEnable=1 proxies.
func resolveWinHttpPAC(pacURL, targetURL string) systemProxyConfig {
	agentPtr, err := syscall.UTF16PtrFromString("s3si-gui")
	if err != nil {
		return systemProxyConfig{}
	}
	pacPtr, err := syscall.UTF16PtrFromString(pacURL)
	if err != nil {
		return systemProxyConfig{}
	}
	targetPtr, err := syscall.UTF16PtrFromString(targetURL)
	if err != nil {
		return systemProxyConfig{}
	}

	session, _, _ := procWinHttpOpen.Call(
		uintptr(unsafe.Pointer(agentPtr)),
		winHttpAccessTypeNoProxy,
		0,
		0,
		0,
	)
	if session == 0 {
		return systemProxyConfig{}
	}
	defer procWinHttpCloseHandle.Call(session)

	// Cap PAC resolution at 1.5s per phase so a stale or unreachable
	// AutoConfigURL never stalls GUI startup or downloads for 20-30s.
	const pacTimeoutMs = 1500
	_, _, _ = procWinHttpSetTimeouts.Call(
		session,
		pacTimeoutMs,
		pacTimeoutMs,
		pacTimeoutMs,
		pacTimeoutMs,
	)

	opts := winHttpAutoProxyOptions{
		Flags:                 winHttpAutoProxyConfigURL,
		AutoConfigURL:         pacPtr,
		AutoLogonIfChallenged: 1,
	}
	var info winHttpProxyInfo
	ok, _, _ := procWinHttpGetProxyURL.Call(
		session,
		uintptr(unsafe.Pointer(targetPtr)),
		uintptr(unsafe.Pointer(&opts)),
		uintptr(unsafe.Pointer(&info)),
	)
	if info.Proxy != nil {
		defer procGlobalFree.Call(uintptr(unsafe.Pointer(info.Proxy)))
	}
	if info.ProxyBypass != nil {
		defer procGlobalFree.Call(uintptr(unsafe.Pointer(info.ProxyBypass)))
	}
	if ok == 0 || info.AccessType != winHttpAccessTypeNamedProxy {
		return systemProxyConfig{}
	}
	httpProxy, httpsProxy := parseWinHTTPProxyList(utf16PtrToString(info.Proxy))
	if httpProxy == "" && httpsProxy == "" {
		return systemProxyConfig{}
	}
	return systemProxyConfig{
		HTTPProxy:  httpProxy,
		HTTPSProxy: httpsProxy,
		NoProxy:    parseWinInetOverride(utf16PtrToString(info.ProxyBypass)),
	}
}

// readSystemProxy reads WinINET's ProxyEnable/ProxyServer/ProxyOverride, and
// falls back to evaluating AutoConfigURL (PAC) through WinHTTP when manual
// proxy mode is disabled.
func readSystemProxy() systemProxyConfig {
	subkey, err := syscall.UTF16PtrFromString(winInetRegistryKey)
	if err != nil {
		return systemProxyConfig{}
	}
	var key syscall.Handle
	if err := syscall.RegOpenKeyEx(syscall.HKEY_CURRENT_USER, subkey, 0, syscall.KEY_READ, &key); err != nil {
		return systemProxyConfig{}
	}
	defer syscall.RegCloseKey(key)

	if enabled, ok := readRegistryDWORD(key, "ProxyEnable"); ok && enabled != 0 {
		if server := strings.TrimSpace(readRegistryString(key, "ProxyServer")); server != "" {
			override := readRegistryString(key, "ProxyOverride")
			return parseWinInetProxy(server, override)
		}
	}
	if pacURL := strings.TrimSpace(readRegistryString(key, "AutoConfigURL")); pacURL != "" {
		return resolveWinHttpPAC(pacURL, "https://github.com/")
	}
	return systemProxyConfig{}
}
