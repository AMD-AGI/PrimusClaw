// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"fmt"
	"net"
	"slices"
	"strconv"

	"github.com/coreos/go-iptables/iptables"

	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

const (
	// ProxyMark is the SO_MARK the on-demand proxy sets on its upstream
	// sockets. Setting a mark needs CAP_NET_ADMIN, so only the proxy carries it.
	ProxyMark = 0x5eb0

	restrictNatChain = "AGENT_SANDBOX_RESTRICT_NAT"
	restrictChain    = "AGENT_SANDBOX_RESTRICT"
)

// RestrictEgress sends DNS without ProxyMark to the DNS filter and other TCP
// without it to the transparent proxy, and rejects every other outbound packet
// without it, except packets to the sandbox's own addresses and replies on
// inbound connections. Connections already open are cut. Over IPv6 nothing is
// redirected, so DNS to an IPv6 nameserver is rejected.
func RestrictEgress() error {
	own4, own6, err := ownAddresses()
	if err != nil {
		return err
	}
	ipt, err := newIPTables(iptables.ProtocolIPv4)
	if err != nil {
		return fmt.Errorf("init iptables: %w", err)
	}
	if err := installChain(ipt, natTable, restrictNatChain, restrictNatRules(own4), "-j", restrictNatChain); err != nil {
		return err
	}
	if err := installChain(ipt, filterTable, restrictChain, restrictRules(own4), "-j", restrictChain); err != nil {
		return err
	}
	if err := restrictIPv6(own6); err != nil {
		return err
	}
	log.Info("egress: outbound traffic restricted")
	return nil
}

// restrictIPv6 installs the IPv6 filter chain, with own the sandbox's own IPv6
// addresses. When ip6tables cannot be initialised or the chain cannot be
// installed, a Pod with a global IPv6 address fails, and in any other routing
// refuses IPv6 instead.
func restrictIPv6(own []string) error {
	ipt6, err := newIPTables(iptables.ProtocolIPv6)
	if err == nil {
		err = installChain(ipt6, filterTable, restrictChain, restrictRules(own), "-j", restrictChain)
	}
	if err == nil {
		// The chain takes over from routing that refused IPv6 until now.
		return acceptIPv6()
	}
	if len(own) > 1 {
		return fmt.Errorf("restrict IPv6 egress: %w", err)
	}
	if rerr := rejectIPv6(); rerr != nil {
		return fmt.Errorf("restrict IPv6 egress: %w; %w", err, rerr)
	}
	log.Warn("egress: no ip6tables, routing refuses IPv6 instead", "error", err)
	return nil
}

// ownAddresses returns the addresses whose traffic stays in the sandbox: 127.0.0.1
// or ::1, then the global unicast addresses of this network namespace, the pod IP
// among them. Other loopback and link-local addresses can be those of services
// of the node, so they do not count.
func ownAddresses() (v4, v6 []string, err error) {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil, nil, fmt.Errorf("list addresses: %w", err)
	}
	ips := make([]net.IP, 0, len(addrs))
	for _, a := range addrs {
		if ipNet, ok := a.(*net.IPNet); ok {
			ips = append(ips, ipNet.IP)
		}
	}
	v4, v6 = ownAddressesAmong(ips)
	return v4, v6, nil
}

// ownAddressesAmong returns 127.0.0.1 and ::1, each followed by the global
// unicast addresses of its family among ips.
func ownAddressesAmong(ips []net.IP) (v4, v6 []string) {
	v4, v6 = []string{"127.0.0.1"}, []string{"::1"}
	for _, ip := range ips {
		if ip == nil || !ip.IsGlobalUnicast() {
			continue
		}
		own := &v6
		if ip.To4() != nil {
			own = &v4
		}
		if !slices.Contains(*own, ip.String()) {
			*own = append(*own, ip.String())
		}
	}
	return v4, v6
}

// OpenEgress removes the rules RestrictEgress installed.
func OpenEgress() error {
	if err := openIPv6(removeChains); err != nil {
		return fmt.Errorf("open egress: %w", err)
	}
	log.Info("egress: outbound traffic opened")
	return nil
}

// removeChains removes the chains RestrictEgress installed.
func removeChains() error {
	for _, proto := range []iptables.Protocol{iptables.ProtocolIPv4, iptables.ProtocolIPv6} {
		ipt, err := newIPTables(proto)
		if err != nil {
			continue
		}
		_ = ipt.Delete(filterTable, outputChain, "-j", restrictChain)
		_ = ipt.ClearAndDeleteChain(filterTable, restrictChain)
		if proto == iptables.ProtocolIPv4 {
			_ = ipt.Delete(natTable, outputChain, "-j", restrictNatChain)
			_ = ipt.ClearAndDeleteChain(natTable, restrictNatChain)
		}
	}
	ipt, err := newIPTables(iptables.ProtocolIPv4)
	if err != nil {
		return fmt.Errorf("init iptables: %w", err)
	}
	for _, c := range []struct{ table, chain string }{{filterTable, restrictChain}, {natTable, restrictNatChain}} {
		if exists, err := ipt.ChainExists(c.table, c.chain); err != nil || exists {
			return fmt.Errorf("remove chain %s: exists=%v err=%v", c.chain, exists, err)
		}
	}
	return nil
}

// EgressRestricted reports whether the rules RestrictEgress installs are present.
func EgressRestricted() (bool, error) {
	ipt, err := newIPTables(iptables.ProtocolIPv4)
	if err != nil {
		return false, fmt.Errorf("init iptables: %w", err)
	}
	return ipt.ChainExists(filterTable, restrictChain)
}

// ProbeEgressControl reports whether this process can manage iptables rules.
func ProbeEgressControl() error {
	ipt, err := newIPTables(iptables.ProtocolIPv4)
	if err != nil {
		return fmt.Errorf("init iptables: %w", err)
	}
	if _, err := ipt.ListChains(filterTable); err != nil {
		return fmt.Errorf("list chains: %w", err)
	}
	return nil
}

// installChain fills chain in table with rules and jumps to it first from
// OUTPUT with jump. A chain that holds the rules already is left as it is, so
// that they stay in force.
func installChain(ipt *iptables.IPTables, table, chain string, rules [][]string, jump ...string) error {
	if err := ensureChain(ipt, table, chain); err != nil {
		return err
	}
	filled, err := holdsRules(ipt, table, chain, rules)
	if err != nil {
		return err
	}
	if !filled {
		if err := replaceRules(ipt, table, chain, rules); err != nil {
			return err
		}
	}
	exists, err := ipt.Exists(table, outputChain, jump...)
	if err != nil {
		return fmt.Errorf("check output jump: %w", err)
	}
	if !exists {
		if err := ipt.Insert(table, outputChain, 1, jump...); err != nil {
			return fmt.Errorf("output jump: %w", err)
		}
	}
	return nil
}

// ruleEditor is what replaceRules needs of iptables.
type ruleEditor interface {
	List(table, chain string) ([]string, error)
	Insert(table, chain string, pos int, rule ...string) error
	DeleteById(table, chain string, id int) error
}

// replaceRules puts rules in front of the ones chain in table holds, then
// removes those. The chain is in force at each step, also when one fails.
func replaceRules(ipt ruleEditor, table, chain string, rules [][]string) error {
	for i, rule := range rules {
		if err := ipt.Insert(table, chain, i+1, rule...); err != nil {
			return fmt.Errorf("%s rule %v: %w", chain, rule, err)
		}
	}
	listed, err := ipt.List(table, chain)
	if err != nil {
		return fmt.Errorf("list chain %s: %w", chain, err)
	}
	// The first line of the list is the chain itself.
	for id := len(listed) - 1; id > len(rules); id-- {
		if err := ipt.DeleteById(table, chain, id); err != nil {
			return fmt.Errorf("remove %s rule %d: %w", chain, id, err)
		}
	}
	return nil
}

// ruleLister is what holdsRules asks of iptables.
type ruleLister interface {
	List(table, chain string) ([]string, error)
	Exists(table, chain string, rule ...string) (bool, error)
}

// holdsRules reports whether chain in table holds each of rules and no other.
func holdsRules(ipt ruleLister, table, chain string, rules [][]string) (bool, error) {
	listed, err := ipt.List(table, chain)
	if err != nil {
		return false, fmt.Errorf("list chain %s: %w", chain, err)
	}
	// The first line of the list is the chain itself.
	if len(listed) != len(rules)+1 {
		return false, nil
	}
	for _, rule := range rules {
		exists, err := ipt.Exists(table, chain, rule...)
		if err != nil {
			return false, fmt.Errorf("check %s rule %v: %w", chain, rule, err)
		}
		if !exists {
			return false, nil
		}
	}
	return true, nil
}

// ownRules let packets to the sandbox's own addresses through, each as long as
// this network namespace has it.
func ownRules(own []string) [][]string {
	rules := make([][]string, 0, len(own))
	for _, ip := range own {
		rules = append(rules, []string{"-d", ip, "-m", "addrtype", "--dst-type", "LOCAL", "-j", "RETURN"})
	}
	return rules
}

// markRule matches packets of sockets that carry ProxyMark.
func markRule() []string {
	return []string{"-m", "mark", "--mark", fmt.Sprintf("0x%x", ProxyMark)}
}

// restrictNatRules returns the nat rules that redirect unmarked DNS to the
// filter and other unmarked TCP to the proxy, except to the addresses own.
func restrictNatRules(own []string) [][]string {
	return append(ownRules(own), [][]string{
		append(markRule(), "-j", "RETURN"),
		{"-p", "udp", "--dport", "53", "-j", "REDIRECT", "--to-ports", strconv.Itoa(dnsPort)},
		{"-p", "tcp", "--dport", "53", "-j", "REDIRECT", "--to-ports", strconv.Itoa(dnsPort)},
		{"-p", "tcp", "-j", "REDIRECT", "--to-ports", strconv.Itoa(proxyPort)},
	}...)
}

// restrictRules returns the filter rules for one address family, with own the
// sandbox's own addresses of it.
func restrictRules(own []string) [][]string {
	return append(ownRules(own), [][]string{
		append(markRule(), "-j", "RETURN"),
		{"-m", "conntrack", "--ctdir", "REPLY", "-j", "RETURN"},
		{"-p", "tcp", "-j", "REJECT", "--reject-with", "tcp-reset"},
		{"-j", "REJECT"},
	}...)
}
