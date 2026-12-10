package main

import (
	"net"
	"strings"
	"testing"
)

func fakeAddr(cidr string) net.Addr {
	ip, network, err := net.ParseCIDR(cidr)
	if err != nil {
		panic(err)
	}
	return &net.IPNet{IP: ip, Mask: network.Mask}
}

func TestIsCompanionIPv4(t *testing.T) {
	accept := []string{
		"192.168.1.24",
		"192.168.178.9",
		"10.0.0.7",
		"10.255.255.254",
		"172.16.0.2",
		"172.31.255.1",
	}
	for _, raw := range accept {
		if !isCompanionIPv4(net.ParseIP(raw)) {
			t.Fatalf("expected %s to be a companion address", raw)
		}
	}
	reject := []string{
		"127.0.0.1",
		"169.254.10.20",
		"100.64.0.1",
		"100.101.5.5",
		"172.32.0.1",
		"8.8.8.8",
		"0.0.0.0",
		"::1",
		"fd00::1",
	}
	for _, raw := range reject {
		if isCompanionIPv4(net.ParseIP(raw)) {
			t.Fatalf("expected %s to be filtered out", raw)
		}
	}
}

func TestSelectLanIPv4FiltersAndSorts(t *testing.T) {
	interfaces := []lanInterface{
		{Name: "lo0", Flags: net.FlagUp | net.FlagLoopback, Addrs: []net.Addr{fakeAddr("127.0.0.1/8")}},
		{Name: "en0", Flags: net.FlagUp, Addrs: []net.Addr{
			fakeAddr("192.168.1.24/24"),
			fakeAddr("fe80::1/64"),
		}},
		{Name: "en1", Flags: net.FlagUp, Addrs: []net.Addr{fakeAddr("10.0.0.9/8")}},
		{Name: "en2", Flags: net.FlagUp, Addrs: []net.Addr{fakeAddr("172.20.4.5/16")}},
		{Name: "en3", Flags: net.FlagUp, Addrs: []net.Addr{
			fakeAddr("192.168.1.24/24"), // duplicate from a second address
			fakeAddr("169.254.2.2/16"),
		}},
		{Name: "utun4", Flags: net.FlagUp, Addrs: []net.Addr{fakeAddr("100.64.0.3/32")}},
		{Name: "awdl0", Flags: net.FlagUp, Addrs: []net.Addr{fakeAddr("169.254.33.7/16")}},
		{Name: "bridge100", Flags: net.FlagUp, Addrs: []net.Addr{fakeAddr("192.168.2.1/24")}},
		{Name: "en5", Flags: 0, Addrs: []net.Addr{fakeAddr("192.168.9.9/24")}},
	}

	got := selectLanIPv4(interfaces)
	want := []string{"192.168.1.24", "10.0.0.9", "172.20.4.5"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("selectLanIPv4 = %v, want %v", got, want)
	}
}

func TestSelectLanIPv4SortsWithinGroup(t *testing.T) {
	interfaces := []lanInterface{
		{Name: "en0", Flags: net.FlagUp, Addrs: []net.Addr{
			fakeAddr("192.168.10.2/24"),
			fakeAddr("192.168.2.10/24"),
			fakeAddr("192.168.2.2/24"),
		}},
	}
	got := selectLanIPv4(interfaces)
	want := "192.168.2.2,192.168.2.10,192.168.10.2"
	if strings.Join(got, ",") != want {
		t.Fatalf("selectLanIPv4 = %v, want %s", got, want)
	}
}

func TestVirtualInterfaceNames(t *testing.T) {
	for _, name := range []string{
		"utun3", "tailscale0", "awdl0", "llw0", "bridge0", "vmnet8",
		"vboxnet0", "docker0", "br-1a2b", "virbr0", "vEthernet (WSL)",
		"WireGuard", "wg0", "anpi1", "",
	} {
		if !virtualInterfaceName(name) {
			t.Fatalf("%q should be treated as virtual", name)
		}
	}
	for _, name := range []string{"en0", "en1", "eth0", "Wi-Fi", "Ethernet", "以太网", "wlan0"} {
		if virtualInterfaceName(name) {
			t.Fatalf("%q should be a real LAN interface", name)
		}
	}
}

func TestLanIPForPrefersSavedAddress(t *testing.T) {
	ips := []string{"192.168.1.24", "10.0.0.9"}
	if got := lanIPFor(ips, "10.0.0.9"); got != "10.0.0.9" {
		t.Fatalf("saved IP ignored: %s", got)
	}
	if got := lanIPFor(ips, "172.16.0.2"); got != "192.168.1.24" {
		t.Fatalf("stale IP should fall back to the best candidate: %s", got)
	}
	if got := lanIPFor(nil, ""); got != "" {
		t.Fatalf("empty list should produce an empty IP: %s", got)
	}
}

func TestCompanionURL(t *testing.T) {
	got := companionURL("192.168.1.24", 8765, "abcd2345")
	want := "http://192.168.1.24:8765/companion?t=abcd2345"
	if got != want {
		t.Fatalf("companionURL = %q, want %q", got, want)
	}
	if got := companionURL("192.168.1.24", 8765, ""); got != "http://192.168.1.24:8765/companion" {
		t.Fatalf("tokenless URL = %q", got)
	}
	if got := companionURL("", 8765, "abc"); got != "" {
		t.Fatalf("no IP should produce no URL: %q", got)
	}
}

func TestEnsureLanToken(t *testing.T) {
	off := ensureLanToken(defaultLiveSettings())
	if off.LanToken != "" {
		t.Fatalf("disabled companion should not mint a token: %q", off.LanToken)
	}

	on := ensureLanToken(LiveSettings{LanCompanion: true})
	if len(on.LanToken) != lanTokenLength {
		t.Fatalf("token length = %d, want %d", len(on.LanToken), lanTokenLength)
	}
	for _, ch := range on.LanToken {
		if !strings.ContainsRune(lanTokenAlphabet, ch) {
			t.Fatalf("token %q has an out-of-alphabet char %q", on.LanToken, ch)
		}
	}

	saved := LiveSettings{LanCompanion: true, LanToken: "keep2345"}
	if got := ensureLanToken(saved); got.LanToken != "keep2345" {
		t.Fatalf("saved token rotated: %q", got.LanToken)
	}
	if on.LanToken == ensureLanToken(LiveSettings{LanCompanion: true}).LanToken {
		t.Fatalf("two generated tokens collided: %q", on.LanToken)
	}
}

func TestBindHostFor(t *testing.T) {
	if got := bindHostFor(defaultLiveSettings()); got != "127.0.0.1" {
		t.Fatalf("default bind host = %q", got)
	}
	on := defaultLiveSettings()
	on.LanCompanion = true
	if got := bindHostFor(on); got != "0.0.0.0" {
		t.Fatalf("LAN bind host = %q", got)
	}
}

func TestLiveServerArgsLan(t *testing.T) {
	s := defaultLiveSettings()
	s.LanCompanion = true
	s.LanToken = "abcd2345"
	args := liveServerArgs(s, "server.ts", "")
	joined := strings.Join(args, " ")
	for _, want := range []string{"--host 0.0.0.0", "--lan", "--lan-token abcd2345"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("args %q missing %q", joined, want)
		}
	}
	if strings.Contains(joined, "--host 127.0.0.1") {
		t.Fatalf("LAN mode must not stay on loopback: %q", joined)
	}
}

func TestNormalizeLiveSettingsMintsToken(t *testing.T) {
	s := normalizeLiveSettings(LiveSettings{LanCompanion: true, Port: 9000})
	if !s.LanCompanion || len(s.LanToken) != lanTokenLength {
		t.Fatalf("normalize did not mint a LAN token: %+v", s)
	}
	if s.LanIP != "" {
		t.Fatalf("LanIP should stay empty for auto-select: %q", s.LanIP)
	}
}
