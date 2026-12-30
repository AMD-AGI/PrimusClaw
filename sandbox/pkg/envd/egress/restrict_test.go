// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"net"
	"reflect"
	"testing"
)

// TestRestrictNatRulesRedirectUnmarkedPackets checks packets without the proxy
// mark, not to an address of the sandbox itself, are redirected: DNS to the
// filter and other TCP to the proxy.
func TestRestrictNatRulesRedirectUnmarkedPackets(t *testing.T) {
	want := [][]string{
		{"-d", "127.0.0.0/8", "-j", "RETURN"},
		{"-m", "addrtype", "--dst-type", "LOCAL", "-j", "RETURN"},
		{"-m", "mark", "--mark", "0x5eb0", "-j", "RETURN"},
		{"-p", "udp", "--dport", "53", "-j", "REDIRECT", "--to-ports", "18053"},
		{"-p", "tcp", "--dport", "53", "-j", "REDIRECT", "--to-ports", "18053"},
		{"-p", "tcp", "-j", "REDIRECT", "--to-ports", "18080"},
	}
	if got := restrictNatRules(); !reflect.DeepEqual(got, want) {
		t.Fatalf("rules:\n%v\nwant:\n%v", got, want)
	}
}

// TestRestrictRulesKeepRepliesAndRejectTheRest checks the filter chain lets
// through loopback, the sandbox's own addresses, the marked proxy and replies
// to inbound connections, and rejects every other outbound packet, DNS to a
// nameserver among them.
func TestRestrictRulesKeepRepliesAndRejectTheRest(t *testing.T) {
	got := restrictRules("127.0.0.0/8")
	want := [][]string{
		{"-d", "127.0.0.0/8", "-j", "RETURN"},
		{"-m", "addrtype", "--dst-type", "LOCAL", "-j", "RETURN"},
		{"-m", "mark", "--mark", "0x5eb0", "-j", "RETURN"},
		{"-m", "conntrack", "--ctdir", "REPLY", "-j", "RETURN"},
		{"-p", "tcp", "-j", "REJECT", "--reject-with", "tcp-reset"},
		{"-j", "REJECT"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("rules:\n%v\nwant:\n%v", got, want)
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
