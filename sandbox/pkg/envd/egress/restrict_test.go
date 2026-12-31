// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"errors"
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
		{"-d", "127.0.0.1", "-m", "addrtype", "--dst-type", "LOCAL", "-j", "RETURN"},
		{"-d", "10.0.0.5", "-m", "addrtype", "--dst-type", "LOCAL", "-j", "RETURN"},
		{"-m", "mark", "--mark", "0x5eb0", "-j", "RETURN"},
		{"-p", "udp", "--dport", "53", "-j", "REDIRECT", "--to-ports", "18053"},
		{"-p", "tcp", "--dport", "53", "-j", "REDIRECT", "--to-ports", "18053"},
		{"-p", "tcp", "-j", "REDIRECT", "--to-ports", "18080"},
	}
	if got := restrictNatRules([]string{"127.0.0.1", "10.0.0.5"}); !reflect.DeepEqual(got, want) {
		t.Fatalf("rules:\n%v\nwant:\n%v", got, want)
	}
}

// TestRestrictRulesKeepRepliesAndRejectTheRest checks the filter chain lets
// through the sandbox's own addresses, the marked proxy and replies to inbound
// connections, and rejects every other outbound packet, DNS to a nameserver
// among them.
func TestRestrictRulesKeepRepliesAndRejectTheRest(t *testing.T) {
	got := restrictRules([]string{"127.0.0.1", "10.0.0.5"})
	want := [][]string{
		{"-d", "127.0.0.1", "-m", "addrtype", "--dst-type", "LOCAL", "-j", "RETURN"},
		{"-d", "10.0.0.5", "-m", "addrtype", "--dst-type", "LOCAL", "-j", "RETURN"},
		{"-m", "mark", "--mark", "0x5eb0", "-j", "RETURN"},
		{"-m", "conntrack", "--ctdir", "REPLY", "-j", "RETURN"},
		{"-p", "tcp", "-j", "REJECT", "--reject-with", "tcp-reset"},
		{"-j", "REJECT"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("rules:\n%v\nwant:\n%v", got, want)
	}
}

// TestOwnAddressesAmong checks the sandbox's own addresses are 127.0.0.1, ::1
// and the global unicast ones, each once and in its family. Other loopback and
// link-local addresses are not.
func TestOwnAddressesAmong(t *testing.T) {
	var ips []net.IP
	for _, s := range []string{"127.0.0.1", "127.0.0.11", "169.254.25.10", "10.0.0.5", "10.0.0.5", "::1", "fe80::1", "2001:db8::5"} {
		ips = append(ips, net.ParseIP(s))
	}
	v4, v6 := ownAddressesAmong(append(ips, nil))
	if want := []string{"127.0.0.1", "10.0.0.5"}; !reflect.DeepEqual(v4, want) {
		t.Errorf("IPv4 %v, want %v", v4, want)
	}
	if want := []string{"::1", "2001:db8::5"}; !reflect.DeepEqual(v6, want) {
		t.Errorf("IPv6 %v, want %v", v6, want)
	}
	if v4, v6 = ownAddressesAmong(nil); len(v4) != 1 || len(v6) != 1 {
		t.Errorf("without an interface: %v, %v", v4, v6)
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
	want := restrictRules([]string{"127.0.0.1"})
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

// editedChain is a chain that replaceRules changes. It fails the test when a
// step leaves it without the rule that rejects, and fails the step number failAt.
type editedChain struct {
	listedChain
	t             *testing.T
	steps, failAt int
}

func (c *editedChain) step(rules [][]string) error {
	if c.steps++; c.steps == c.failAt {
		return errors.New("step failed")
	}
	if !slices.ContainsFunc(rules, func(r []string) bool { return reflect.DeepEqual(r, []string{"-j", "REJECT"}) }) {
		c.t.Errorf("step %d leaves the chain open: %v", c.steps, rules)
	}
	c.rules = rules
	return nil
}

func (c *editedChain) Insert(_, _ string, pos int, rule ...string) error {
	return c.step(slices.Insert(slices.Clone(c.rules), pos-1, rule))
}

func (c *editedChain) DeleteById(_, _ string, id int) error {
	return c.step(slices.Delete(slices.Clone(c.rules), id-1, id))
}

// TestReplaceRulesKeepsTheChainInForce checks a chain in use rejects other
// packets at each step to new rules, and after a step that fails.
func TestReplaceRulesKeepsTheChainInForce(t *testing.T) {
	old, want := restrictRules([]string{"127.0.0.1", "10.0.0.5"}), restrictRules([]string{"127.0.0.1", "10.0.0.6", "10.0.0.7"})
	c := &editedChain{listedChain: listedChain{old}, t: t}
	if err := replaceRules(c, filterTable, restrictChain, want); err != nil || !reflect.DeepEqual(c.rules, want) {
		t.Fatalf("%v, rules:\n%v\nwant:\n%v", err, c.rules, want)
	}
	for failAt := 1; failAt <= c.steps; failAt++ {
		failed := &editedChain{listedChain: listedChain{old}, t: t, failAt: failAt}
		if err := replaceRules(failed, filterTable, restrictChain, want); err == nil {
			t.Errorf("step %d failed without an error", failAt)
		}
		if err := replaceRules(failed, filterTable, restrictChain, want); err != nil || !reflect.DeepEqual(failed.rules, want) {
			t.Errorf("again after step %d: %v, %v", failAt, err, failed.rules)
		}
	}
}
