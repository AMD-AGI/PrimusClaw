// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strings"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

const (
	dnsPort = 18053
	// dnsUDPSize is the longest answer over UDP. A client reads the rest over TCP.
	dnsUDPSize = 512
	// dnsAnswerTTL is how long a client may keep an address, in seconds.
	dnsAnswerTTL = 30
	// dnsMaxQuestions is how many questions over UDP are answered at a time, and
	// dnsMaxConns how many connections over TCP are open.
	dnsMaxQuestions = 64
	dnsMaxConns     = 64
	dnsConnTimeout  = 10 * time.Second
	// dnsRetryDelay is the pause after a listener failed, doubled up to dnsMaxRetryDelay.
	dnsRetryDelay    = 5 * time.Millisecond
	dnsMaxRetryDelay = time.Second
)

// NameFilter are optional PolicyEvaluator methods: a name it refuses is not
// looked up, since a query carries its name out of the sandbox.
type NameFilter interface {
	MayResolve(domain string) bool
	// RestrictsNames reports whether MayResolve refuses any name.
	RestrictsNames() bool
}

// DNSFilterAddr is the address the restrict rules redirect DNS to.
func DNSFilterAddr() string {
	return fmt.Sprintf("127.0.0.1:%d", dnsPort)
}

// DNSFilter answers the DNS questions of a restricted sandbox. It looks up the
// addresses of the names its NameFilter lets through, and answers NXDOMAIN for
// every other name. It forwards no byte of a question but such a name. While
// the policy restricts no name it forwards every question as it is, for the
// sockets that the sandbox opened under a policy that did.
type DNSFilter struct {
	names   NameFilter
	lookup  func(ctx context.Context, host string, typ dnsmessage.Type) ([]net.IPAddr, error)
	forward func(ctx context.Context, network string, message []byte) ([]byte, error)
	udp     net.PacketConn
	tcp     net.Listener
}

// NewDNSFilter listens on addr over UDP and TCP and asks resolver.
func NewDNSFilter(addr string, names NameFilter, resolver *NameResolver) (*DNSFilter, error) {
	tcp, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("dns filter: %w", err)
	}
	udp, err := net.ListenPacket("udp", tcp.Addr().String())
	if err != nil {
		_ = tcp.Close()
		return nil, fmt.Errorf("dns filter: %w", err)
	}
	return &DNSFilter{names: names, lookup: resolver.LookupType, forward: resolver.Forward, udp: udp, tcp: tcp}, nil
}

// Addr returns the address the filter listens on.
func (f *DNSFilter) Addr() string {
	return f.tcp.Addr().String()
}

// Run answers questions until ctx is cancelled or a listener is closed.
func (f *DNSFilter) Run(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(ctx, func() {
		_ = f.udp.Close()
		_ = f.tcp.Close()
	})
	defer stop()
	log.Info("egress: dns filter listening", "addr", f.Addr())

	errCh := make(chan error, 2)
	go func() { errCh <- f.serveUDP(ctx) }()
	go func() { errCh <- f.serveTCP(ctx) }()
	err := <-errCh
	if ctx.Err() != nil {
		return nil
	}
	return fmt.Errorf("dns filter: %w", err)
}

// serveUDP answers one question per packet.
func (f *DNSFilter) serveUDP(ctx context.Context) error {
	slots := make(chan struct{}, dnsMaxQuestions)
	buf := make([]byte, 65535)
	var delay time.Duration
	for {
		n, client, err := f.udp.ReadFrom(buf)
		if err != nil {
			if delay, err = pause(ctx, delay, err); err != nil {
				return err
			}
			continue
		}
		delay = 0
		question := append([]byte(nil), buf[:n]...)
		slots <- struct{}{}
		go func() {
			defer func() { <-slots }()
			if answer := f.answer(ctx, "udp", question); answer != nil {
				_, _ = f.udp.WriteTo(answer, client)
			}
		}()
	}
}

// serveTCP answers the questions of each connection in turn. It accepts no
// connection beyond dnsMaxConns until one ends.
func (f *DNSFilter) serveTCP(ctx context.Context) error {
	slots := make(chan struct{}, dnsMaxConns)
	var delay time.Duration
	for {
		slots <- struct{}{}
		conn, err := f.tcp.Accept()
		if err != nil {
			<-slots
			if delay, err = pause(ctx, delay, err); err != nil {
				return err
			}
			continue
		}
		delay = 0
		go func() {
			defer func() { <-slots }()
			f.serveConn(ctx, conn)
		}()
	}
}

// pause waits after a listener failed with err, longer than the last delay, and
// returns the wait. It returns err when the listener is closed.
func pause(ctx context.Context, last time.Duration, err error) (time.Duration, error) {
	if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
		return 0, err
	}
	delay := min(max(2*last, dnsRetryDelay), dnsMaxRetryDelay)
	log.Warn("egress: dns filter listener failed, trying again", "error", err, "delay", delay)
	select {
	case <-ctx.Done():
	case <-time.After(delay):
	}
	return delay, nil
}

// serveConn answers the questions of one connection, each with its length in front.
func (f *DNSFilter) serveConn(ctx context.Context, conn net.Conn) {
	defer conn.Close()
	for {
		_ = conn.SetDeadline(time.Now().Add(dnsConnTimeout))
		question, err := readTCPMessage(conn)
		if err != nil {
			return
		}
		answer := f.answer(ctx, "tcp", question)
		if answer == nil || writeTCPMessage(conn, answer) != nil {
			return
		}
	}
}

// answer returns the packed answer to a packed question that came over network,
// or nil for bytes that are no question. An answer over UDP longer than
// dnsUDPSize is cut to its header and question.
func (f *DNSFilter) answer(ctx context.Context, network string, packed []byte) []byte {
	if !f.names.RestrictsNames() {
		answer, err := f.forward(ctx, network, packed)
		if err != nil {
			log.Warn("egress: dns question not forwarded", "error", err)
		}
		return answer
	}
	var p dnsmessage.Parser
	h, err := p.Start(packed)
	if err != nil || h.Response {
		return nil
	}
	q, err := p.Question()
	if err != nil {
		return nil
	}
	m := dnsmessage.Message{
		Header: dnsmessage.Header{
			ID: h.ID, OpCode: h.OpCode, Response: true, RecursionDesired: h.RecursionDesired, RecursionAvailable: true,
		},
		Questions: []dnsmessage.Question{q},
	}
	if h.OpCode != 0 || q.Class != dnsmessage.ClassINET {
		m.RCode = dnsmessage.RCodeNotImplemented
	} else {
		m.RCode, m.Answers = f.resolve(ctx, q)
	}
	out, err := m.Pack()
	if err == nil && network == "udp" && len(out) > dnsUDPSize {
		m.Truncated, m.Answers = true, nil
		out, err = m.Pack()
	}
	if err != nil {
		return nil
	}
	return out
}

// resolve returns the code and the records that answer q.
func (f *DNSFilter) resolve(ctx context.Context, q dnsmessage.Question) (dnsmessage.RCode, []dnsmessage.Resource) {
	// A host may be listed as an absolute name, with the dot at its end.
	name := strings.ToLower(q.Name.String())
	if !f.names.MayResolve(name) {
		if name = strings.TrimSuffix(name, "."); !f.names.MayResolve(name) {
			log.Debug("egress: name not resolved", "domain", name)
			return dnsmessage.RCodeNameError, nil
		}
	}
	if q.Type != dnsmessage.TypeA && q.Type != dnsmessage.TypeAAAA {
		return dnsmessage.RCodeSuccess, nil
	}
	ctx, cancel := context.WithTimeout(ctx, defaultDNSTimeout)
	defer cancel()
	addrs, err := f.lookup(ctx, name, q.Type)
	if err != nil {
		var dnsErr *net.DNSError
		if errors.As(err, &dnsErr) && dnsErr.IsNotFound {
			return dnsmessage.RCodeSuccess, nil
		}
		log.Warn("egress: dns lookup failed", "domain", name, "error", err)
		return dnsmessage.RCodeServerFailure, nil
	}
	h := dnsmessage.ResourceHeader{Name: q.Name, Type: q.Type, Class: q.Class, TTL: dnsAnswerTTL}
	var records []dnsmessage.Resource
	for _, addr := range addrs {
		v4 := addr.IP.To4()
		switch {
		case v4 != nil && q.Type == dnsmessage.TypeA:
			records = append(records, dnsmessage.Resource{Header: h, Body: &dnsmessage.AResource{A: [4]byte(v4)}})
		case v4 == nil && q.Type == dnsmessage.TypeAAAA:
			records = append(records, dnsmessage.Resource{Header: h, Body: &dnsmessage.AAAAResource{AAAA: [16]byte(addr.IP.To16())}})
		}
	}
	return dnsmessage.RCodeSuccess, records
}
