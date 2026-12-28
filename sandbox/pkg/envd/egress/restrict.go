// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"bufio"
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"

	"github.com/coreos/go-iptables/iptables"

	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

const (
	// ProxyMark is the SO_MARK the on-demand proxy sets on its upstream
	// sockets. Setting a mark needs CAP_NET_ADMIN, so only the proxy carries it.
	ProxyMark = 0x5eb0

	restrictNatChain = "AGENT_SANDBOX_RESTRICT_NAT"
	restrictChain    = "AGENT_SANDBOX_RESTRICT"
	resolvConf       = "/etc/resolv.conf"
)

// RestrictEgress sends TCP without ProxyMark to the transparent proxy and
// rejects every other outbound packet without it, except packets to the
// sandbox's own addresses, DNS to the nameservers and replies on inbound
// connections. Connections already open are cut.
func RestrictEgress() error {
	v4, v6 := readNameservers(resolvConf)
	ipt, err := newIPTables(iptables.ProtocolIPv4)
	if err != nil {
		return fmt.Errorf("init iptables: %w", err)
	}
	if err := installChain(ipt, natTable, restrictNatChain, restrictNatRules(), "-p", "tcp", "-j", restrictNatChain); err != nil {
		return err
	}
	if err := installChain(ipt, filterTable, restrictChain, restrictRules("127.0.0.0/8", v4), "-j", restrictChain); err != nil {
		return err
	}
	if err := restrictIPv6(v6); err != nil {
		return err
	}
	log.Info("egress: outbound traffic restricted")
	return nil
}

// restrictIPv6 installs the IPv6 filter chain. A Pod with a global IPv6 address
// fails when ip6tables cannot be initialised or the chain cannot be installed;
// otherwise the error is logged and the IPv4 restriction stands alone.
func restrictIPv6(nameservers []string) error {
	ipt6, err := newIPTables(iptables.ProtocolIPv6)
	if err == nil {
		err = installChain(ipt6, filterTable, restrictChain, restrictRules("::1/128", nameservers), "-j", restrictChain)
	}
	if err == nil {
		return nil
	}
	if hasGlobalIPv6() {
		return fmt.Errorf("restrict IPv6 egress: %w", err)
	}
	log.Warn("egress: ip6tables restrict failed (non-fatal, IPv6 may not be available)", "error", err)
	return nil
}

// hasGlobalIPv6 reports whether this network namespace has a global unicast IPv6 address.
func hasGlobalIPv6() bool {
	ifaces, err := net.Interfaces()
	if err != nil {
		return false
	}
	var ips []net.IP
	for _, iface := range ifaces {
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ips = append(ips, ipNet.IP)
		}
	}
	return hasGlobalIPv6Among(ips)
}

// hasGlobalIPv6Among reports whether any of ips is a global unicast IPv6 address.
func hasGlobalIPv6Among(ips []net.IP) bool {
	for _, ip := range ips {
		if ip != nil && ip.To4() == nil && ip.IsGlobalUnicast() {
			return true
		}
	}
	return false
}

// OpenEgress removes the rules RestrictEgress installed.
func OpenEgress() error {
	for _, proto := range []iptables.Protocol{iptables.ProtocolIPv4, iptables.ProtocolIPv6} {
		ipt, err := newIPTables(proto)
		if err != nil {
			continue
		}
		_ = ipt.Delete(filterTable, outputChain, "-j", restrictChain)
		_ = ipt.ClearAndDeleteChain(filterTable, restrictChain)
		if proto == iptables.ProtocolIPv4 {
			_ = ipt.Delete(natTable, outputChain, "-p", "tcp", "-j", restrictNatChain)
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
	log.Info("egress: outbound traffic opened")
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
// OUTPUT with jump.
func installChain(ipt *iptables.IPTables, table, chain string, rules [][]string, jump ...string) error {
	if err := ensureChain(ipt, table, chain); err != nil {
		return err
	}
	if err := ipt.ClearChain(table, chain); err != nil {
		return fmt.Errorf("clear chain %s: %w", chain, err)
	}
	for _, rule := range rules {
		if err := ipt.Append(table, chain, rule...); err != nil {
			return fmt.Errorf("%s rule %v: %w", chain, rule, err)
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

// localRule matches packets to an address of the sandbox's own network
// namespace, its pod IP among them; they never leave the sandbox.
func localRule() []string {
	return []string{"-m", "addrtype", "--dst-type", "LOCAL"}
}

// markRule matches packets of sockets that carry ProxyMark.
func markRule() []string {
	return []string{"-m", "mark", "--mark", fmt.Sprintf("0x%x", ProxyMark)}
}

// restrictNatRules returns the nat rules that redirect unmarked TCP to the proxy.
func restrictNatRules() [][]string {
	return [][]string{
		{"-d", "127.0.0.0/8", "-j", "RETURN"},
		append(localRule(), "-j", "RETURN"),
		append(markRule(), "-j", "RETURN"),
		{"-p", "tcp", "--dport", "53", "-j", "RETURN"},
		{"-p", "tcp", "-j", "REDIRECT", "--to-ports", strconv.Itoa(proxyPort)},
	}
}

// restrictRules returns the filter rules for one address family.
func restrictRules(loopback string, nameservers []string) [][]string {
	rules := [][]string{
		{"-d", loopback, "-j", "RETURN"},
		append(localRule(), "-j", "RETURN"),
		append(markRule(), "-j", "RETURN"),
		{"-m", "conntrack", "--ctdir", "REPLY", "-j", "RETURN"},
	}
	for _, ns := range nameservers {
		rules = append(rules,
			[]string{"-d", ns, "-p", "udp", "--dport", "53", "-j", "RETURN"},
			[]string{"-d", ns, "-p", "tcp", "--dport", "53", "-j", "RETURN"})
	}
	return append(rules,
		[]string{"-p", "tcp", "-j", "REJECT", "--reject-with", "tcp-reset"},
		[]string{"-j", "REJECT"})
}

// readNameservers returns the IPv4 and IPv6 nameservers listed in a
// resolv.conf file.
func readNameservers(path string) (v4, v6 []string) {
	f, err := os.Open(path)
	if err != nil {
		return nil, nil
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 2 || fields[0] != "nameserver" {
			continue
		}
		ip := net.ParseIP(fields[1])
		switch {
		case ip == nil:
		case ip.To4() != nil:
			v4 = append(v4, ip.String())
		default:
			v6 = append(v6, ip.String())
		}
	}
	return v4, v6
}
