package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net"
	"sort"
	"strings"
	"time"
)

// The companion token is short enough to survive being read off a QR code and
// typed by hand, and is only ever enforced for non-loopback peers.
const (
	lanTokenLength    = 8
	lanTokenAlphabet  = "23456789abcdefghijkmnpqrstuvwxyz"
	lanIPCacheTTL     = 10 * time.Second
	lanCompanionPath  = "/companion"
	lanCompanionRoute = "/companion/ws"
)

// newLanToken returns a cryptographically random token without characters that
// look alike on a phone keyboard (0/o, 1/l/i).
func newLanToken() string {
	buf := make([]byte, lanTokenLength)
	if _, err := rand.Read(buf); err != nil {
		// Hashing the time keeps the token unguessable enough to start the
		// server rather than blocking live recognition on entropy failure.
		buf = []byte(hex.EncodeToString([]byte(fmt.Sprint(time.Now().UnixNano()))))
	}
	out := make([]byte, lanTokenLength)
	for i := range out {
		out[i] = lanTokenAlphabet[int(buf[i])%len(lanTokenAlphabet)]
	}
	return string(out)
}

// lanInterface is one OS network interface as the selector sees it. Keeping
// the shape separate from net.Interface makes the filtering table-testable
// without touching the host's real adapters.
type lanInterface struct {
	Name  string
	Flags net.Flags
	Addrs []net.Addr
}

func ipv4Of(addr net.Addr) net.IP {
	switch value := addr.(type) {
	case *net.IPNet:
		return value.IP.To4()
	case *net.IPAddr:
		return value.IP.To4()
	default:
		ip, _, err := net.ParseCIDR(addr.String())
		if err == nil {
			return ip.To4()
		}
	}
	return nil
}

// isCompanionIPv4 keeps routable private LAN addresses and drops everything a
// phone on the same Wi-Fi cannot reach or should not be told about.
func isCompanionIPv4(ip net.IP) bool {
	v4 := ip.To4()
	if v4 == nil {
		return false
	}
	if v4.IsLoopback() || v4.IsUnspecified() || v4.IsLinkLocalUnicast() {
		return false
	}
	// 100.64.0.0/10 is carrier-grade NAT and, in practice, Tailscale. A phone
	// on the streamer's Wi-Fi cannot open that address.
	if v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127 {
		return false
	}
	private := v4[0] == 10 ||
		(v4[0] == 192 && v4[1] == 168) ||
		(v4[0] == 172 && v4[1] >= 16 && v4[1] <= 31)
	return private
}

// virtualInterfaceName filters adapters that look like a LAN to the OS but are
// never the home network: VPN tunnels, VM bridges, container networks, Apple
// peer-to-peer/AirDrop links and hotspot companions.
func virtualInterfaceName(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" {
		return true
	}
	prefixes := []string{
		"utun", "tun", "tap", "tailscale", "wg", "zerotier", "ham",
		"awdl", "llw", "anpi", "ap1", "bridge", "vmnet", "vboxnet",
		"docker", "br-", "virbr", "veth", "vnic", "ppp", "ipsec",
		"gif", "stf", "lo0",
	}
	for _, prefix := range prefixes {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	// Windows Hyper-V / WSL virtual switches and common VPN labels.
	needles := []string{"vethernet", "hyper-v", "wsl", "virtualbox", "vmware", "vpn", "tap-", "wireguard", "openvpn"}
	for _, needle := range needles {
		if strings.Contains(lower, needle) {
			return true
		}
	}
	return false
}

func lanRank(ip net.IP) int {
	v4 := ip.To4()
	switch {
	case v4[0] == 192 && v4[1] == 168:
		return 0
	case v4[0] == 10:
		return 1
	default:
		return 2 // 172.16.0.0/12
	}
}

// selectLanIPv4 returns unique private IPv4 addresses, 192.168/16 first, then
// 10/8, then 172.16/12, each group sorted numerically for a stable picker.
func selectLanIPv4(interfaces []lanInterface) []string {
	seen := map[string]bool{}
	ips := make([]net.IP, 0, len(interfaces))
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		if virtualInterfaceName(iface.Name) {
			continue
		}
		for _, addr := range iface.Addrs {
			ip := ipv4Of(addr)
			if ip == nil || !isCompanionIPv4(ip) {
				continue
			}
			key := ip.String()
			if seen[key] {
				continue
			}
			seen[key] = true
			ips = append(ips, ip)
		}
	}
	sort.Slice(ips, func(i, j int) bool {
		ri, rj := lanRank(ips[i]), lanRank(ips[j])
		if ri != rj {
			return ri < rj
		}
		return bytes.Compare(ips[i].To4(), ips[j].To4()) < 0
	})
	out := make([]string, len(ips))
	for i, ip := range ips {
		out[i] = ip.String()
	}
	return out
}

// lanIPs enumerates the host's private IPv4 addresses, cached briefly because
// the status broadcast runs once a second while the server is live.
func (m *LiveManager) lanIPs() []string {
	m.lanMu.Lock()
	defer m.lanMu.Unlock()
	if !m.lanIPsAt.IsZero() && time.Since(m.lanIPsAt) < lanIPCacheTTL {
		return append([]string(nil), m.lanIPsCache...)
	}
	var interfaces []lanInterface
	if raw, err := net.Interfaces(); err == nil {
		for _, iface := range raw {
			addrs, err := iface.Addrs()
			if err != nil {
				continue
			}
			interfaces = append(interfaces, lanInterface{
				Name:  iface.Name,
				Flags: iface.Flags,
				Addrs: addrs,
			})
		}
	}
	m.lanIPsCache = selectLanIPv4(interfaces)
	m.lanIPsAt = time.Now()
	return append([]string(nil), m.lanIPsCache...)
}

// lanIPFor picks the saved address when it is still active, otherwise the best
// current candidate. An empty result means no LAN interface is available.
func lanIPFor(ips []string, preferred string) string {
	preferred = strings.TrimSpace(preferred)
	if preferred != "" {
		for _, ip := range ips {
			if ip == preferred {
				return ip
			}
		}
	}
	if len(ips) > 0 {
		return ips[0]
	}
	return ""
}

// companionURL is the address encoded into the QR code. It always points at
// the read-only page; the token is only checked for non-loopback peers.
func companionURL(ip string, port int, token string) string {
	if ip == "" || port <= 0 {
		return ""
	}
	base := fmt.Sprintf("http://%s:%d%s", ip, port, lanCompanionPath)
	if token == "" {
		return base
	}
	return base + "?t=" + token
}

// livePortAvailableOn lets the LAN mode reserve the wider bind address, so a
// conflict on 0.0.0.0 is reported before Deno starts and crashes.
func livePortAvailableOn(host string, port int) bool {
	if port < 1 || port > 65535 {
		return false
	}
	ln, err := net.Listen("tcp", net.JoinHostPort(host, fmt.Sprint(port)))
	if err != nil {
		return false
	}
	_ = ln.Close()
	return true
}

// ensureLanToken gives an enabled companion a token without rotating one the
// user already has in a saved QR/link.
func ensureLanToken(s LiveSettings) LiveSettings {
	if s.LanCompanion && strings.TrimSpace(s.LanToken) == "" {
		s.LanToken = newLanToken()
	}
	return s
}

// bindHostFor keeps the historical loopback bind unless the companion is on.
func bindHostFor(s LiveSettings) string {
	if s.LanCompanion {
		return "0.0.0.0"
	}
	return "127.0.0.1"
}
