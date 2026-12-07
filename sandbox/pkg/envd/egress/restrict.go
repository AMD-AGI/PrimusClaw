// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"bufio"
	"fmt"
	"net"
	"os"
	"strings"

	"github.com/coreos/go-iptables/iptables"

	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

const (
	restrictChain = "AGENT_SANDBOX_RESTRICT"
	resolvConf    = "/etc/resolv.conf"
)

// RestrictEgress sends user TCP to the transparent proxy and rejects every
// other packet a user process originates, except DNS to the nameservers and
// replies on inbound connections. Connections already open are cut.
func RestrictEgress() error {
	if err := SetupIPTables(); err != nil {
		return err
	}
	gid := fmt.Sprintf("%d", EnvDProxyGID)
	v4, v6 := readNameservers(resolvConf)
	ipt, err := newIPTables(iptables.ProtocolIPv4)
	if err != nil {
		return fmt.Errorf("init iptables: %w", err)
	}
	if err := installRestrictChain(ipt, restrictRules("127.0.0.0/8", gid, v4)); err != nil {
		return err
	}
	ipt6, err := newIPTables(iptables.ProtocolIPv6)
	if err == nil {
		err = installRestrictChain(ipt6, restrictRules("::1/128", gid, v6))
	}
	if err != nil {
		log.Warn("egress: ip6tables restrict failed (non-fatal, IPv6 may not be available)", "error", err)
	}
	log.Info("egress: outbound traffic restricted")
	return nil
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
	}
	CleanupIPTables()
	ipt, err := newIPTables(iptables.ProtocolIPv4)
	if err != nil {
		return fmt.Errorf("init iptables: %w", err)
	}
	if exists, err := ipt.ChainExists(filterTable, restrictChain); err != nil || exists {
		return fmt.Errorf("remove chain %s: exists=%v err=%v", restrictChain, exists, err)
	}
	log.Info("egress: outbound traffic opened")
	return nil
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

// installRestrictChain fills the restrict chain with rules and jumps to it
// first from OUTPUT.
func installRestrictChain(ipt *iptables.IPTables, rules [][]string) error {
	if err := ensureChain(ipt, filterTable, restrictChain); err != nil {
		return err
	}
	if err := ipt.ClearChain(filterTable, restrictChain); err != nil {
		return fmt.Errorf("clear chain %s: %w", restrictChain, err)
	}
	for _, rule := range rules {
		if err := ipt.Append(filterTable, restrictChain, rule...); err != nil {
			return fmt.Errorf("restrict rule %v: %w", rule, err)
		}
	}
	exists, err := ipt.Exists(filterTable, outputChain, "-j", restrictChain)
	if err != nil {
		return fmt.Errorf("check output jump: %w", err)
	}
	if !exists {
		if err := ipt.Insert(filterTable, outputChain, 1, "-j", restrictChain); err != nil {
			return fmt.Errorf("output jump: %w", err)
		}
	}
	return nil
}

// restrictRules returns the restrict chain rules for one address family.
func restrictRules(loopback, gid string, nameservers []string) [][]string {
	rules := [][]string{
		{"-d", loopback, "-j", "RETURN"},
		{"-m", "owner", "--gid-owner", gid, "--suppl-groups", "-j", "RETURN"},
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
