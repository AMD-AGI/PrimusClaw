// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/coreos/go-iptables/iptables"
	"golang.org/x/net/dns/dnsmessage"

	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

const (
	resolvConf = "/etc/resolv.conf"
	// resolverChain holds the DNS settings of the Pod, one per rule, in the
	// comments. Nothing jumps to it.
	resolverChain = "AGENT_SANDBOX_RESOLVER"
	// settingsEnd is the last rule of a complete resolverChain.
	settingsEnd = "end="

	dnsQueryTimeout = 2 * time.Second
	dnsRounds       = 2
	maxNameservers  = 3
	maxNdots        = 15
)

var (
	settingComment = regexp.MustCompile(`--comment "?([a-z]+=[A-Za-z0-9.:_-]*)"?`)
	domainName     = regexp.MustCompile(`^[A-Za-z0-9._-]{1,200}$`)
)

// NameResolver looks names up at the nameservers of the Pod. It uses the
// settings that resolv.conf had when the sidecar of the Pod first started, and
// no hosts file, since the containers of a Pod share both files.
type NameResolver struct {
	servers []string
	search  []string
	ndots   int
	dial    func(ctx context.Context, network, addr string) (net.Conn, error)
}

// NewNameResolver returns the resolver of this Pod. Its sockets carry mark. The
// first call in a network namespace records the settings of resolv.conf in
// iptables, which needs NET_ADMIN to change, and a later one reads that record.
// With a record that is not complete the resolver has no nameserver.
func NewNameResolver(mark int) (*NameResolver, error) {
	ipt, err := newIPTables(iptables.ProtocolIPv4)
	if err != nil {
		return nil, fmt.Errorf("init iptables: %w", err)
	}
	recorded, err := ipt.ChainExists(filterTable, resolverChain)
	if err != nil {
		return nil, fmt.Errorf("check chain %s: %w", resolverChain, err)
	}
	var settings []string
	if recorded {
		rules, err := ipt.List(filterTable, resolverChain)
		if err != nil {
			return nil, fmt.Errorf("list chain %s: %w", resolverChain, err)
		}
		if settings = settingsOf(rules); settings == nil {
			log.Error("egress: the record of the dns settings is not complete, no host is resolved")
		}
	} else {
		conf, err := os.ReadFile(resolvConf)
		if err != nil {
			return nil, fmt.Errorf("dns settings: %w", err)
		}
		settings = readSettings(string(conf))
		if err := recordSettings(ipt, settings); err != nil {
			log.Warn("egress: dns settings are not recorded, a restarted sidecar resolves no host", "error", err)
		}
	}
	r := newNameResolver(settings, markedDialContext(mark))
	log.Info("egress: dns settings", "nameservers", r.servers, "search", r.search, "ndots", r.ndots)
	return r, nil
}

// newNameResolver returns a resolver with settings, as readSettings returns them.
func newNameResolver(settings []string, dial func(ctx context.Context, network, addr string) (net.Conn, error)) *NameResolver {
	r := &NameResolver{ndots: 1, dial: dial}
	for _, s := range settings {
		key, value, _ := strings.Cut(s, "=")
		switch key {
		case "nameserver":
			r.servers = append(r.servers, net.JoinHostPort(value, "53"))
		case "search":
			r.search = append(r.search, value)
		case "ndots":
			r.ndots, _ = strconv.Atoi(value)
		}
	}
	return r
}

// readSettings returns the nameservers, the search domains and ndots of a
// resolv.conf, each as key=value. Values that are not valid are left out.
func readSettings(conf string) []string {
	var servers, search []string
	ndots := 1
	for line := range strings.Lines(conf) {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		switch fields[0] {
		case "nameserver":
			if ip := net.ParseIP(fields[1]); ip != nil && len(servers) < maxNameservers {
				servers = append(servers, "nameserver="+ip.String())
			}
		case "search", "domain":
			search = nil
			for _, d := range fields[1:] {
				if d = strings.Trim(d, "."); domainName.MatchString(d) {
					search = append(search, "search="+d)
				}
			}
		case "options":
			for _, o := range fields[1:] {
				if v, ok := strings.CutPrefix(o, "ndots:"); ok {
					if n, err := strconv.Atoi(v); err == nil {
						ndots = min(max(n, 0), maxNdots)
					}
				}
			}
		}
	}
	return append(append(servers, search...), "ndots="+strconv.Itoa(ndots))
}

// recordSettings creates resolverChain with settings.
func recordSettings(ipt *iptables.IPTables, settings []string) error {
	if err := ensureChain(ipt, filterTable, resolverChain); err != nil {
		return err
	}
	for _, s := range append(slices.Clone(settings), settingsEnd) {
		if err := ipt.Append(filterTable, resolverChain, "-m", "comment", "--comment", s); err != nil {
			return fmt.Errorf("record dns settings: %w", err)
		}
	}
	return nil
}

// settingsOf returns the settings in the comments of rules, or nil when the
// last one is missing.
func settingsOf(rules []string) []string {
	var settings []string
	for _, rule := range rules {
		m := settingComment.FindStringSubmatch(rule)
		if m == nil {
			continue
		}
		if m[1] == settingsEnd {
			return settings
		}
		settings = append(settings, m[1])
	}
	return nil
}

// LookupIPAddr returns the addresses of host, IPv4 first. The search domains
// apply as in the C library.
func (r *NameResolver) LookupIPAddr(ctx context.Context, host string) ([]net.IPAddr, error) {
	var failure error
	for _, name := range r.candidates(host) {
		addrs, err := r.addresses(ctx, name)
		if len(addrs) > 0 {
			return addrs, nil
		}
		if err != nil {
			failure = err
		}
	}
	if failure != nil {
		return nil, failure
	}
	return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
}

// candidates returns the absolute names that host may mean, in the order to try.
func (r *NameResolver) candidates(host string) []string {
	if strings.HasSuffix(host, ".") {
		return []string{host}
	}
	var names []string
	for _, d := range r.search {
		names = append(names, host+"."+d+".")
	}
	if strings.Count(host, ".") >= r.ndots {
		return append([]string{host + "."}, names...)
	}
	return append(names, host+".")
}

// addresses returns the addresses of an absolute name, none when it has none.
func (r *NameResolver) addresses(ctx context.Context, name string) ([]net.IPAddr, error) {
	var v6 []net.IPAddr
	var err6 error
	done := make(chan struct{})
	go func() {
		defer close(done)
		v6, err6 = r.query(ctx, name, dnsmessage.TypeAAAA)
	}()
	v4, err4 := r.query(ctx, name, dnsmessage.TypeA)
	<-done
	return append(v4, v6...), errors.Join(err4, err6)
}

// query asks the nameservers in turn until one answers the question.
func (r *NameResolver) query(ctx context.Context, name string, typ dnsmessage.Type) ([]net.IPAddr, error) {
	n, err := dnsmessage.NewName(name)
	if err != nil {
		return nil, fmt.Errorf("dns name %q: %w", name, err)
	}
	m := dnsmessage.Message{
		Header:    dnsmessage.Header{ID: uint16(rand.Uint32()), RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: n, Type: typ, Class: dnsmessage.ClassINET}},
	}
	question, err := m.Pack()
	if err != nil {
		return nil, fmt.Errorf("dns name %q: %w", name, err)
	}
	failure := errors.New("no nameserver")
	for range dnsRounds {
		for _, server := range r.servers {
			addrs, err := r.askServer(ctx, server, question)
			if err == nil {
				return addrs, nil
			}
			failure = fmt.Errorf("nameserver %s: %w", server, err)
			if ctx.Err() != nil {
				return nil, failure
			}
		}
	}
	return nil, failure
}

// askServer returns the addresses in the answer of server, none for a name
// that does not exist.
func (r *NameResolver) askServer(ctx context.Context, server string, question []byte) ([]net.IPAddr, error) {
	answer, err := r.exchange(ctx, "udp", server, question)
	if err == nil && len(answer) > 2 && answer[2]&0x02 != 0 { // TC: the answer was cut.
		answer, err = r.exchange(ctx, "tcp", server, question)
	}
	if err != nil {
		return nil, err
	}
	var p dnsmessage.Parser
	h, err := p.Start(answer)
	if err != nil {
		return nil, err
	}
	switch h.RCode {
	case dnsmessage.RCodeSuccess:
	case dnsmessage.RCodeNameError:
		return nil, nil
	default:
		return nil, fmt.Errorf("answered %s", h.RCode)
	}
	if err := p.SkipAllQuestions(); err != nil {
		return nil, err
	}
	var addrs []net.IPAddr
	for {
		rh, err := p.AnswerHeader()
		if errors.Is(err, dnsmessage.ErrSectionDone) {
			return addrs, nil
		}
		if err != nil {
			return nil, err
		}
		switch rh.Type {
		case dnsmessage.TypeA:
			a, err := p.AResource()
			if err != nil {
				return nil, err
			}
			addrs = append(addrs, net.IPAddr{IP: a.A[:]})
		case dnsmessage.TypeAAAA:
			a, err := p.AAAAResource()
			if err != nil {
				return nil, err
			}
			addrs = append(addrs, net.IPAddr{IP: a.AAAA[:]})
		default:
			if err := p.SkipAnswer(); err != nil {
				return nil, err
			}
		}
	}
}

// Forward sends a packed message to the nameservers in turn, as it is, and
// returns the first answer as it is.
func (r *NameResolver) Forward(ctx context.Context, network string, message []byte) ([]byte, error) {
	failure := errors.New("no nameserver")
	for _, server := range r.servers {
		answer, err := r.exchange(ctx, network, server, message)
		if err == nil {
			return answer, nil
		}
		failure = fmt.Errorf("nameserver %s: %w", server, err)
	}
	return nil, failure
}

// exchange sends a packed message to server and returns the answer to it.
func (r *NameResolver) exchange(ctx context.Context, network, server string, message []byte) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, dnsQueryTimeout)
	defer cancel()
	conn, err := r.dial(ctx, network, server)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	_ = conn.SetDeadline(deadline)
	if network == "tcp" {
		if err := writeTCPMessage(conn, message); err != nil {
			return nil, err
		}
		return readTCPMessage(conn)
	}
	if _, err := conn.Write(message); err != nil {
		return nil, err
	}
	buf := make([]byte, 65535)
	for {
		n, err := conn.Read(buf)
		if err != nil {
			return nil, err
		}
		if n >= 12 && len(message) >= 2 && bytes.Equal(buf[:2], message[:2]) && buf[2]&0x80 != 0 {
			return buf[:n], nil
		}
	}
}

// readTCPMessage reads a DNS message with its length in front.
func readTCPMessage(r io.Reader) ([]byte, error) {
	var size [2]byte
	if _, err := io.ReadFull(r, size[:]); err != nil {
		return nil, err
	}
	message := make([]byte, binary.BigEndian.Uint16(size[:]))
	_, err := io.ReadFull(r, message)
	return message, err
}

// writeTCPMessage writes a DNS message with its length in front.
func writeTCPMessage(w io.Writer, message []byte) error {
	_, err := w.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(message))), message...))
	return err
}
