// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"net"
	"reflect"
	"slices"
	"strings"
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

// listedChain answers what holdsRules asks from rules.
type listedChain struct{ rules [][]string }

func (c listedChain) List(_, chain string) ([]string, error) {
	lines := []string{"-N " + chain}
	for _, r := range c.rules {
		lines = append(lines, "-A "+chain+" "+strings.Join(r, " "))
	}
	return lines, nil
}

func (c listedChain) Exists(_, _ string, rule ...string) (bool, error) {
	return slices.ContainsFunc(c.rules, func(r []string) bool { return reflect.DeepEqual(r, rule) }), nil
}

// TestHoldsRules checks only a chain with all of the rules and no other counts as filled.
func TestHoldsRules(t *testing.T) {
	want := restrictRules("127.0.0.0/8")
	other := append(slices.Clone(want[1:]), []string{"-j", "ACCEPT"})
	for _, tc := range []struct {
		name  string
		rules [][]string
		want  bool
	}{
		{"all", want, true}, {"none", nil, false}, {"one missing", want[1:], false},
		{"one more", append(slices.Clone(want), []string{"-j", "ACCEPT"}), false}, {"one replaced", other, false},
	} {
		if got, err := holdsRules(listedChain{tc.rules}, filterTable, restrictChain, want); err != nil || got != tc.want {
			t.Errorf("%s: %v, %v, want %v", tc.name, got, err, tc.want)
		}
	}
}
