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
	"iter"
	"math/rand/v2"
	"net"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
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

	errRefused      = errors.New("the policy refuses the name")
	errNoNameserver = errors.New("no nameserver")
	errNoSuchName   = errors.New("no such name")
)

// NameResolver looks names up at the nameservers of the Pod. It uses the
// settings that resolv.conf had when the sidecar of the Pod first started, and
// no hosts file, since the containers of a Pod share both files.
type NameResolver struct {
	servers []string
	search  []string
	ndots   int
	dial    func(ctx context.Context, network, addr string) (net.Conn, error)
	names   NameFilter
	timeout time.Duration // for one question to one nameserver
	// last is the index of the nameserver that answered last. It is asked first.
	last atomic.Int32
	// sending is held for reading while a message is sent, and for writing while
	// the policy changes.
	sending sync.RWMutex
}

// NewNameResolver returns the resolver of this Pod. It sends only what names
// lets through at that moment, and its sockets carry mark. The first call in a
// network namespace records the settings of resolv.conf in iptables, which
// needs NET_ADMIN to change, and a later one reads that record. With a record
// that is not complete the resolver has no nameserver.
func NewNameResolver(names NameFilter, mark int) (*NameResolver, error) {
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
		// The chain alone is enough for a restarted sidecar to read no file.
		if err := ensureChain(ipt, filterTable, resolverChain); err != nil {
			return nil, fmt.Errorf("record dns settings: %w", err)
		}
		if err := recordSettings(ipt, settings); err != nil {
			log.Warn("egress: dns settings are not recorded, a restarted sidecar resolves no host", "error", err)
		}
	}
	r := newNameResolver(settings, names, markedDialContext(mark))
	log.Info("egress: dns settings", "nameservers", r.servers, "search", r.search, "ndots", r.ndots)
	return r, nil
}

// newNameResolver returns a resolver with settings, as readSettings returns them.
func newNameResolver(settings []string, names NameFilter, dial func(ctx context.Context, network, addr string) (net.Conn, error)) *NameResolver {
	r := &NameResolver{ndots: 1, names: names, dial: dial, timeout: dnsQueryTimeout}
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

// recordSettings adds settings to the empty resolverChain.
func recordSettings(ipt *iptables.IPTables, settings []string) error {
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

// WhilePaused runs change, which may change what the policy lets through, while
// no message is being sent. After it only what the policy lets through then is
// sent, also for lookups that began before.
func (r *NameResolver) WhilePaused(change func()) {
	r.sending.Lock()
	defer r.sending.Unlock()
	change()
}

// Allows reports whether an absolute name in lower case may be looked up: a
// listed host, with or without the dot at its end, or a listed host with one of
// the search domains, which a client tries for a host with few dots.
func (r *NameResolver) Allows(name string) bool {
	host := strings.TrimSuffix(name, ".")
	if r.names.MayResolve(name) || r.names.MayResolve(host) {
		return true
	}
	return slices.ContainsFunc(r.search, func(d string) bool {
		short, ok := strings.CutSuffix(host, "."+strings.ToLower(d))
		return ok && r.names.MayResolve(short)
	})
}

// LookupName returns the addresses of one type, TypeA or TypeAAAA, of an
// absolute name in lower case. It tries no other name. A name that exists
// without such an address has none, and one that does not exist is an error.
func (r *NameResolver) LookupName(ctx context.Context, name string, typ dnsmessage.Type) ([]net.IPAddr, error) {
	addrs, err := r.query(ctx, name, typ, func() bool { return r.Allows(name) })
	if errors.Is(err, errNoSuchName) {
		return nil, &net.DNSError{Err: "no such host", Name: name, IsNotFound: true}
	}
	return addrs, err
}

// LookupIPAddr returns the addresses of host, IPv4 first. The search domains
// and ndots apply as in the C library, so host is what it is for the programs
// of the Pod. An IP address is its own address.
func (r *NameResolver) LookupIPAddr(ctx context.Context, host string) ([]net.IPAddr, error) {
	if ip := net.ParseIP(host); ip != nil {
		return []net.IPAddr{{IP: ip}}, nil
	}
	host = strings.ToLower(host)
	may := func() bool { return r.names.MayResolve(host) }
	var failure error
	for _, name := range r.candidates(host) {
		addrs, err := r.addresses(ctx, name, may)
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

// addresses returns the IPv4 and then the IPv6 addresses of an absolute name,
// none when it has none.
func (r *NameResolver) addresses(ctx context.Context, name string, may func() bool) ([]net.IPAddr, error) {
	types := []dnsmessage.Type{dnsmessage.TypeA, dnsmessage.TypeAAAA}
	found := make([][]net.IPAddr, len(types))
	errs := make([]error, len(types))
	var wg sync.WaitGroup
	for i, typ := range types {
		wg.Go(func() {
			if found[i], errs[i] = r.query(ctx, name, typ, may); errors.Is(errs[i], errNoSuchName) {
				errs[i] = nil
			}
		})
	}
	wg.Wait()
	return slices.Concat(found...), errors.Join(errs...)
}

// query asks the nameservers in turn until one answers the question.
func (r *NameResolver) query(ctx context.Context, name string, typ dnsmessage.Type, may func() bool) ([]net.IPAddr, error) {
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
	failure := errNoNameserver
	for range dnsRounds {
		for i := range r.order() {
			addrs, err := r.askServer(ctx, r.servers[i], question, may)
			if err == nil || errors.Is(err, errNoSuchName) {
				r.last.Store(int32(i))
				return addrs, err
			}
			failure = fmt.Errorf("nameserver %s: %w", r.servers[i], err)
			if ctx.Err() != nil || errors.Is(err, errRefused) {
				return nil, failure
			}
		}
	}
	return nil, failure
}

// order yields the indexes of the nameservers, from the one that answered last.
func (r *NameResolver) order() iter.Seq[int] {
	first := int(r.last.Load())
	return func(yield func(int) bool) {
		for i := range r.servers {
			if !yield((first + i) % len(r.servers)) {
				return
			}
		}
	}
}

// askServer returns the addresses in the answer of server, or errNoSuchName.
func (r *NameResolver) askServer(ctx context.Context, server string, question []byte, may func() bool) ([]net.IPAddr, error) {
	answer, err := r.exchange(ctx, "udp", server, question, may)
	if err == nil && len(answer) > 2 && answer[2]&0x02 != 0 { // TC: the answer was cut.
		answer, err = r.exchange(ctx, "tcp", server, question, may)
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
		return nil, errNoSuchName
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
// returns the first answer as it is. An answer that says that the nameserver
// failed or refused is returned only when no other one does better. It sends
// nothing while the policy restricts names.
func (r *NameResolver) Forward(ctx context.Context, network string, message []byte) ([]byte, error) {
	may := func() bool { return !r.names.RestrictsNames() }
	var failed []byte
	failure := errNoNameserver
	for i := range r.order() {
		answer, err := r.exchange(ctx, network, r.servers[i], message, may)
		if err != nil {
			failure = fmt.Errorf("nameserver %s: %w", r.servers[i], err)
			if errors.Is(err, errRefused) {
				return nil, failure
			}
			continue
		}
		switch dnsmessage.RCode(answer[3] & 0x0f) {
		case dnsmessage.RCodeServerFailure, dnsmessage.RCodeNotImplemented, dnsmessage.RCodeRefused:
			failed = answer
		default:
			r.last.Store(int32(i))
			return answer, nil
		}
	}
	if failed != nil {
		return failed, nil
	}
	return nil, failure
}

// send writes a packed message to conn when may allows it at this moment.
func (r *NameResolver) send(conn net.Conn, network string, message []byte, may func() bool) error {
	r.sending.RLock()
	defer r.sending.RUnlock()
	if !may() {
		return errRefused
	}
	if network == "tcp" {
		return writeTCPMessage(conn, message)
	}
	_, err := conn.Write(message)
	return err
}

// exchange sends a packed message to server and returns the answer to it, which
// has at least a header.
func (r *NameResolver) exchange(ctx context.Context, network, server string, message []byte, may func() bool) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, r.timeout)
	defer cancel()
	conn, err := r.dial(ctx, network, server)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	_ = conn.SetDeadline(deadline)
	if err := r.send(conn, network, message, may); err != nil {
		return nil, err
	}
	if network == "tcp" {
		answer, err := readTCPMessage(conn)
		if err == nil && len(answer) < 12 {
			err = io.ErrUnexpectedEOF
		}
		return answer, err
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
