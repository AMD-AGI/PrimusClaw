// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"sigs.k8s.io/agent-sandbox/pkg/policy"
)

// recordedLookup answers a lookup with fixed addresses and records the names asked.
type recordedLookup struct {
	mu    sync.Mutex
	asked []string
	addrs []net.IPAddr
	err   error
}

func (r *recordedLookup) lookup(_ context.Context, name string) ([]net.IPAddr, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.asked = append(r.asked, name)
	return r.addrs, r.err
}

func (r *recordedLookup) names() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.asked...)
}

// filterUnder starts a DNS filter with the policy cfg on a free port and returns its address.
func filterUnder(t *testing.T, cfg *policy.PolicyConfig, r *recordedLookup) string {
	t.Helper()
	f, err := NewDNSFilter("127.0.0.1:0", NewPolicyEngineAdapter(policy.New(cfg)), 0)
	if err != nil {
		t.Fatal(err)
	}
	f.lookup = r.lookup
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- f.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Errorf("filter ended with %v", err)
		}
	})
	return f.Addr()
}

// ask sends one question over network and returns the answer.
func ask(t *testing.T, network, addr, name string, typ dnsmessage.Type) dnsmessage.Message {
	t.Helper()
	q := dnsmessage.Message{
		Header:    dnsmessage.Header{ID: 4711, RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: dnsmessage.MustNewName(name), Type: typ, Class: dnsmessage.ClassINET}},
	}
	packed, err := q.Pack()
	if err != nil {
		t.Fatal(err)
	}
	conn, err := net.Dial(network, addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	buf := make([]byte, 65535)
	var n int
	if network == "tcp" {
		_, _ = conn.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(packed))), packed...))
		var size [2]byte
		if _, err = io.ReadFull(conn, size[:]); err == nil {
			n, err = io.ReadFull(conn, buf[:binary.BigEndian.Uint16(size[:])])
		}
	} else {
		_, _ = conn.Write(packed)
		n, err = conn.Read(buf)
	}
	if err != nil {
		t.Fatalf("%s %s: no answer: %v", network, name, err)
	}
	var m dnsmessage.Message
	if err := m.Unpack(buf[:n]); err != nil {
		t.Fatal(err)
	}
	if m.ID != 4711 || !m.Response || len(m.Questions) != 1 || m.Questions[0].Name.String() != name {
		t.Fatalf("%s %s: not the answer to the question: %+v", network, name, m)
	}
	return m
}

func llmOnly(hosts ...string) *policy.PolicyConfig {
	return &policy.PolicyConfig{RuntimePolicy: policy.PresetLLMOnly, Mode: "enforce", AllowedEgressHosts: hosts}
}

// TestDNSFilterResolvesOnlyListedHosts checks llm-only resolves a listed host, and answers any other name
// without looking it up, since a query carries its name out of the sandbox.
func TestDNSFilterResolvesOnlyListedHosts(t *testing.T) {
	r := &recordedLookup{addrs: []net.IPAddr{{IP: net.ParseIP("10.0.0.7")}, {IP: net.ParseIP("2001:db8::7")}}}
	addr := filterUnder(t, llmOnly("llm.example.com"), r)
	for _, network := range []string{"udp", "tcp"} {
		m := ask(t, network, addr, "LLM.example.com.", dnsmessage.TypeA)
		if m.RCode != dnsmessage.RCodeSuccess || len(m.Answers) != 1 {
			t.Fatalf("%s: listed host: %+v", network, m)
		}
		if a, ok := m.Answers[0].Body.(*dnsmessage.AResource); !ok || net.IP(a.A[:]).String() != "10.0.0.7" {
			t.Fatalf("%s: listed host: %+v", network, m.Answers[0])
		}
		for _, name := range []string{
			"c2VjcmV0.evil.example.", "llm.example.com.default.svc.cluster.local.", "x.llm.example.com.", "github.com.",
		} {
			if m := ask(t, network, addr, name, dnsmessage.TypeA); m.RCode != dnsmessage.RCodeNameError || len(m.Answers) != 0 {
				t.Errorf("%s: %s: %+v, want NXDOMAIN", network, name, m)
			}
		}
	}
	if got, want := r.names(), []string{"llm.example.com.", "llm.example.com."}; !reflect.DeepEqual(got, want) {
		t.Fatalf("looked up %v, want %v", got, want)
	}
}

// TestDNSFilterRecordTypes checks an AAAA question gets the IPv6 addresses, and a type that is no address gets an
// empty answer without a lookup.
func TestDNSFilterRecordTypes(t *testing.T) {
	r := &recordedLookup{addrs: []net.IPAddr{{IP: net.ParseIP("10.0.0.7")}, {IP: net.ParseIP("2001:db8::7")}}}
	addr := filterUnder(t, llmOnly("llm.example.com"), r)
	m := ask(t, "udp", addr, "llm.example.com.", dnsmessage.TypeAAAA)
	if len(m.Answers) != 1 {
		t.Fatalf("AAAA: %+v", m)
	}
	if a, ok := m.Answers[0].Body.(*dnsmessage.AAAAResource); !ok || net.IP(a.AAAA[:]).String() != "2001:db8::7" {
		t.Fatalf("AAAA: %+v", m.Answers[0])
	}
	if m := ask(t, "udp", addr, "llm.example.com.", dnsmessage.TypeTXT); m.RCode != dnsmessage.RCodeSuccess || len(m.Answers) != 0 {
		t.Fatalf("TXT: %+v", m)
	}
	if got := r.names(); len(got) != 1 {
		t.Fatalf("looked up %v, want one lookup", got)
	}
}

// TestDNSFilterReportsAFailedLookup checks a listed host that cannot be looked up now gets SERVFAIL, so that the
// client asks again, and one without an address gets an empty answer.
func TestDNSFilterReportsAFailedLookup(t *testing.T) {
	r := &recordedLookup{err: errors.New("timeout")}
	addr := filterUnder(t, llmOnly("llm.example.com"), r)
	if m := ask(t, "udp", addr, "llm.example.com.", dnsmessage.TypeA); m.RCode != dnsmessage.RCodeServerFailure {
		t.Fatalf("timeout: %+v", m)
	}
	r.mu.Lock()
	r.err = &net.DNSError{IsNotFound: true}
	r.mu.Unlock()
	if m := ask(t, "udp", addr, "llm.example.com.", dnsmessage.TypeA); m.RCode != dnsmessage.RCodeSuccess || len(m.Answers) != 0 {
		t.Fatalf("not found: %+v", m)
	}
}

// TestDNSFilterSendsALongAnswerOverTCP checks an answer over the size of a UDP message is marked as cut there and
// complete over TCP.
func TestDNSFilterSendsALongAnswerOverTCP(t *testing.T) {
	r := &recordedLookup{}
	for i := range 60 {
		r.addrs = append(r.addrs, net.IPAddr{IP: net.IPv4(10, 0, 1, byte(i))})
	}
	addr := filterUnder(t, llmOnly("llm.example.com"), r)
	if m := ask(t, "udp", addr, "llm.example.com.", dnsmessage.TypeA); !m.Truncated {
		t.Fatalf("udp: %d answers, not marked as cut", len(m.Answers))
	}
	if m := ask(t, "tcp", addr, "llm.example.com.", dnsmessage.TypeA); m.Truncated || len(m.Answers) != 60 {
		t.Fatalf("tcp: %d answers", len(m.Answers))
	}
}

// TestDNSFilterSurvivesAMessageThatIsNoQuestion checks bytes that are no DNS question get no answer and do not end
// the filter.
func TestDNSFilterSurvivesAMessageThatIsNoQuestion(t *testing.T) {
	addr := filterUnder(t, llmOnly("llm.example.com"), &recordedLookup{addrs: []net.IPAddr{{IP: net.ParseIP("10.0.0.7")}}})
	conn, err := net.Dial("udp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	for _, junk := range []string{"x", strings.Repeat("\xff", 40), strings.Repeat("\x00", 12)} {
		_, _ = conn.Write([]byte(junk))
	}
	if m := ask(t, "udp", addr, "llm.example.com.", dnsmessage.TypeA); len(m.Answers) != 1 {
		t.Fatalf("after junk: %+v", m)
	}
}
