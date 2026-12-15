// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// TestRestrictNatRulesRedirectUnmarkedTCP checks only TCP without the proxy
// mark, not to an address of the sandbox itself and not DNS, is redirected to
// the proxy.
func TestRestrictNatRulesRedirectUnmarkedTCP(t *testing.T) {
	want := [][]string{
		{"-d", "127.0.0.0/8", "-j", "RETURN"},
		{"-m", "addrtype", "--dst-type", "LOCAL", "-j", "RETURN"},
		{"-m", "mark", "--mark", "0x5eb0", "-j", "RETURN"},
		{"-p", "tcp", "--dport", "53", "-j", "RETURN"},
		{"-p", "tcp", "-j", "REDIRECT", "--to-ports", "18080"},
	}
	if got := restrictNatRules(); !reflect.DeepEqual(got, want) {
		t.Fatalf("rules:\n%v\nwant:\n%v", got, want)
	}
}

// TestRestrictRulesKeepRepliesAndDNSAndRejectTheRest checks the filter chain
// lets through loopback, the sandbox's own addresses, the marked proxy,
// replies to inbound connections and DNS to the nameservers, and rejects every
// other outbound packet.
func TestRestrictRulesKeepRepliesAndDNSAndRejectTheRest(t *testing.T) {
	got := restrictRules("127.0.0.0/8", []string{"10.96.0.10"})
	want := [][]string{
		{"-d", "127.0.0.0/8", "-j", "RETURN"},
		{"-m", "addrtype", "--dst-type", "LOCAL", "-j", "RETURN"},
		{"-m", "mark", "--mark", "0x5eb0", "-j", "RETURN"},
		{"-m", "conntrack", "--ctdir", "REPLY", "-j", "RETURN"},
		{"-d", "10.96.0.10", "-p", "udp", "--dport", "53", "-j", "RETURN"},
		{"-d", "10.96.0.10", "-p", "tcp", "--dport", "53", "-j", "RETURN"},
		{"-p", "tcp", "-j", "REJECT", "--reject-with", "tcp-reset"},
		{"-j", "REJECT"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("rules:\n%v\nwant:\n%v", got, want)
	}
}

// TestReadNameserversSplitsFamilies checks the nameservers of resolv.conf are
// read per address family and other lines are ignored.
func TestReadNameserversSplitsFamilies(t *testing.T) {
	path := filepath.Join(t.TempDir(), "resolv.conf")
	conf := strings.Join([]string{
		"search svc.cluster.local",
		"nameserver 10.96.0.10",
		"# nameserver 1.1.1.1",
		"nameserver fd00::a",
		"nameserver not-an-ip",
		"options ndots:5",
	}, "\n")
	if err := os.WriteFile(path, []byte(conf), 0o644); err != nil {
		t.Fatal(err)
	}
	v4, v6 := readNameservers(path)
	if !reflect.DeepEqual(v4, []string{"10.96.0.10"}) || !reflect.DeepEqual(v6, []string{"fd00::a"}) {
		t.Fatalf("v4=%v v6=%v", v4, v6)
	}
	if v4, v6 := readNameservers(filepath.Join(t.TempDir(), "missing")); v4 != nil || v6 != nil {
		t.Fatalf("missing file: v4=%v v6=%v", v4, v6)
	}
}

// TestHasGlobalIPv6Among checks only global unicast IPv6 counts.
func TestHasGlobalIPv6Among(t *testing.T) {
	if hasGlobalIPv6Among(nil) || hasGlobalIPv6Among([]net.IP{net.ParseIP("10.0.0.1"), net.ParseIP("fe80::1"), net.ParseIP("::1")}) {
		t.Fatal("loopback, link-local and IPv4 must not count")
	}
	if !hasGlobalIPv6Among([]net.IP{net.ParseIP("2001:db8::1")}) {
		t.Fatal("global unicast IPv6 must count")
	}
}
