//go:build windows

package main

import (
	"strings"
	"syscall"
	"unsafe"
)

// winInetRegistryKey is where Windows stores the per-user system proxy.
const winInetRegistryKey = `Software\Microsoft\Windows\CurrentVersion\Internet Settings`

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

// readSystemProxy reads WinINET's ProxyEnable/ProxyServer/ProxyOverride.
// It returns an empty config when the system proxy is disabled or missing.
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

	enabled, ok := readRegistryDWORD(key, "ProxyEnable")
	if !ok || enabled == 0 {
		return systemProxyConfig{}
	}
	server := strings.TrimSpace(readRegistryString(key, "ProxyServer"))
	if server == "" {
		return systemProxyConfig{}
	}
	override := readRegistryString(key, "ProxyOverride")
	return parseWinInetProxy(server, override)
}
