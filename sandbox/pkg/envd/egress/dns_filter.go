// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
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
	// dnsMaxQuestions is how many questions over UDP are answered at a time.
	dnsMaxQuestions = 64
	dnsConnTimeout  = 10 * time.Second
)

// NameFilter is an optional PolicyEvaluator method: a name it refuses is not
// looked up, since a query carries its name out of the sandbox.
type NameFilter interface {
	MayResolve(domain string) bool
}

// DNSFilterAddr is the address the restrict rules redirect DNS to.
func DNSFilterAddr() string {
	return fmt.Sprintf("127.0.0.1:%d", dnsPort)
}

// DNSFilter answers the DNS questions of a restricted sandbox. It looks up the
// addresses of the names its NameFilter lets through, and answers NXDOMAIN for
// every other name. It forwards no byte of a question but such a name.
type DNSFilter struct {
	names  NameFilter
	lookup func(ctx context.Context, host string) ([]net.IPAddr, error)
	udp    net.PacketConn
	tcp    net.Listener
}

// NewDNSFilter listens on addr over UDP and TCP. Its own queries carry mark; 0 sets none.
func NewDNSFilter(addr string, names NameFilter, mark int) (*DNSFilter, error) {
	tcp, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("dns filter: %w", err)
	}
	udp, err := net.ListenPacket("udp", tcp.Addr().String())
	if err != nil {
		_ = tcp.Close()
		return nil, fmt.Errorf("dns filter: %w", err)
	}
	return &DNSFilter{names: names, lookup: markedResolver(mark).LookupIPAddr, udp: udp, tcp: tcp}, nil
}

// Addr returns the address the filter listens on.
func (f *DNSFilter) Addr() string {
	return f.tcp.Addr().String()
}

// Run answers questions until ctx is cancelled or a listener fails.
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
	for {
		n, client, err := f.udp.ReadFrom(buf)
		if err != nil {
			return err
		}
		question := append([]byte(nil), buf[:n]...)
		slots <- struct{}{}
		go func() {
			defer func() { <-slots }()
			if answer := f.answer(ctx, question, dnsUDPSize); answer != nil {
				_, _ = f.udp.WriteTo(answer, client)
			}
		}()
	}
}

// serveTCP answers the questions of each connection in turn.
func (f *DNSFilter) serveTCP(ctx context.Context) error {
	for {
		conn, err := f.tcp.Accept()
		if err != nil {
			return err
		}
		go f.serveConn(ctx, conn)
	}
}

// serveConn answers the questions of one connection, each with its length in front.
func (f *DNSFilter) serveConn(ctx context.Context, conn net.Conn) {
	defer conn.Close()
	for {
		_ = conn.SetDeadline(time.Now().Add(dnsConnTimeout))
		var size [2]byte
		if _, err := io.ReadFull(conn, size[:]); err != nil {
			return
		}
		question := make([]byte, binary.BigEndian.Uint16(size[:]))
		if _, err := io.ReadFull(conn, question); err != nil {
			return
		}
		answer := f.answer(ctx, question, 65535)
		if answer == nil {
			return
		}
		if _, err := conn.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(answer))), answer...)); err != nil {
			return
		}
	}
}

// answer returns the packed answer to a packed question, cut to its header and
// question when it is longer than size, or nil for bytes that are no question.
func (f *DNSFilter) answer(ctx context.Context, packed []byte, size int) []byte {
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
	if err == nil && len(out) > size {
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
	name := strings.ToLower(q.Name.String())
	if !f.names.MayResolve(strings.TrimSuffix(name, ".")) {
		log.Debug("egress: name not resolved", "domain", name)
		return dnsmessage.RCodeNameError, nil
	}
	if q.Type != dnsmessage.TypeA && q.Type != dnsmessage.TypeAAAA {
		return dnsmessage.RCodeSuccess, nil
	}
	ctx, cancel := context.WithTimeout(ctx, defaultDNSTimeout)
	defer cancel()
	addrs, err := f.lookup(ctx, name)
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

// markedResolver returns a resolver whose queries carry mark, so the restrict
// rules let them reach the nameservers; 0 returns the default resolver.
func markedResolver(mark int) *net.Resolver {
	if mark == 0 {
		return net.DefaultResolver
	}
	return &net.Resolver{PreferGo: true, Dial: markedDialContext(mark)}
}
