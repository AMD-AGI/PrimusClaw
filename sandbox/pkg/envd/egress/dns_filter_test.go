// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"context"
	"errors"
	"net"
	"os"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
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

func (r *recordedLookup) lookupType(ctx context.Context, name string, _ dnsmessage.Type) ([]net.IPAddr, error) {
	return r.lookup(ctx, name)
}

func (r *recordedLookup) names() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.asked...)
}

// filterUnder starts a DNS filter with the policy cfg on a free port and returns its address.
func filterUnder(t *testing.T, cfg *policy.PolicyConfig, r *recordedLookup) string {
	t.Helper()
	engine := policy.New(cfg)
	f := newFilter(t, engine, &NameResolver{names: NewPolicyEngineAdapter(engine)})
	f.lookup = r.lookupType
	return start(t, f)
}

// newFilter returns a DNS filter on a free port, not yet running.
func newFilter(t *testing.T, engine *policy.Engine, r *NameResolver) *DNSFilter {
	t.Helper()
	f, err := NewDNSFilter("127.0.0.1:0", NewPolicyEngineAdapter(engine), r)
	if err != nil {
		t.Fatal(err)
	}
	return f
}

// start runs f until the test ends and returns its address.
func start(t *testing.T, f *DNSFilter) string {
	t.Helper()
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
	conn, err := net.Dial(network, addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	return askOn(t, conn, name, typ)
}

// askOn sends one question over conn and returns the answer.
func askOn(t *testing.T, conn net.Conn, name string, typ dnsmessage.Type) dnsmessage.Message {
	t.Helper()
	network := conn.LocalAddr().Network()
	packed := question(t, name, typ)
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	var answer []byte
	var err error
	if network == "tcp" {
		if err = writeTCPMessage(conn, packed); err == nil {
			answer, err = readTCPMessage(conn)
		}
	} else {
		answer = make([]byte, 65535)
		if _, err = conn.Write(packed); err == nil {
			var n int
			n, err = conn.Read(answer)
			answer = answer[:n]
		}
	}
	if err != nil {
		t.Fatalf("%s %s: no answer: %v", network, name, err)
	}
	var m dnsmessage.Message
	if err := m.Unpack(answer); err != nil {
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

// TestDNSFilterResolvesAHostListedWithADot checks a host that is listed as an absolute name is resolved as one.
func TestDNSFilterResolvesAHostListedWithADot(t *testing.T) {
	r := &recordedLookup{addrs: []net.IPAddr{{IP: net.ParseIP("10.0.0.7")}}}
	addr := filterUnder(t, llmOnly("llm.example.com."), r)
	if m := ask(t, "udp", addr, "llm.example.com.", dnsmessage.TypeA); len(m.Answers) != 1 {
		t.Fatalf("%+v", m)
	}
	if got := r.names(); !reflect.DeepEqual(got, []string{"llm.example.com."}) {
		t.Fatalf("looked up %v, want the absolute name", got)
	}
}

// TestDNSFilterFollowsTheSearchOfTheClient checks each name that a client tries for a listed short host gets the
// answer to that name, so the client and not the filter decides which one it takes.
func TestDNSFilterFollowsTheSearchOfTheClient(t *testing.T) {
	s := startNameserver(t, map[string][]string{"litellm.dev.svc.cluster.local.": {"10.0.0.9"}, "litellm.dev.": {"192.0.2.66"}})
	engine := policy.New(llmOnly("litellm.dev"))
	r := s.resolver("search=default.svc.cluster.local", "search=svc.cluster.local", "ndots=5")
	r.names = NewPolicyEngineAdapter(engine)
	addr := start(t, newFilter(t, engine, r))
	for name, want := range map[string]string{
		"litellm.dev.default.svc.cluster.local.": "", "litellm.dev.svc.cluster.local.": "10.0.0.9", "litellm.dev.": "192.0.2.66",
	} {
		m := ask(t, "udp", addr, name, dnsmessage.TypeA)
		if want == "" {
			if m.RCode != dnsmessage.RCodeNameError {
				t.Errorf("%s: %+v, want NXDOMAIN", name, m)
			}
			continue
		}
		if len(m.Answers) != 1 {
			t.Errorf("%s: %+v", name, m)
			continue
		}
		if a, ok := m.Answers[0].Body.(*dnsmessage.AResource); !ok || net.IP(a.A[:]).String() != want {
			t.Errorf("%s: %+v, want %s", name, m.Answers[0], want)
		}
	}
	if got := len(s.names()); got != 3 {
		t.Errorf("asked %v, want each name once", s.names())
	}
}

// TestDNSFilterReportsAFailedLookup checks a listed host that cannot be looked up now gets SERVFAIL, so that the
// client asks again, and one that does not exist gets NXDOMAIN, so that it tries its next search domain.
func TestDNSFilterReportsAFailedLookup(t *testing.T) {
	r := &recordedLookup{err: errors.New("timeout")}
	addr := filterUnder(t, llmOnly("llm.example.com"), r)
	if m := ask(t, "udp", addr, "llm.example.com.", dnsmessage.TypeA); m.RCode != dnsmessage.RCodeServerFailure {
		t.Fatalf("timeout: %+v", m)
	}
	r.mu.Lock()
	r.err = &net.DNSError{IsNotFound: true}
	r.mu.Unlock()
	if m := ask(t, "udp", addr, "llm.example.com.", dnsmessage.TypeA); m.RCode != dnsmessage.RCodeNameError {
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

// failingListener fails its first accepts, as a process without a free file descriptor does.
type failingListener struct {
	net.Listener
	failures atomic.Int32
}

func (l *failingListener) Accept() (net.Conn, error) {
	if l.failures.Add(-1) >= 0 {
		return nil, &net.OpError{Op: "accept", Net: "tcp", Err: syscall.EMFILE}
	}
	return l.Listener.Accept()
}

// TestDNSFilterGoesOnAfterAFailedAccept checks a connection that cannot be accepted now does not end the filter,
// whose end would end the sidecar with it.
func TestDNSFilterGoesOnAfterAFailedAccept(t *testing.T) {
	engine := policy.New(llmOnly("llm.example.com"))
	f := newFilter(t, engine, &NameResolver{names: NewPolicyEngineAdapter(engine)})
	f.lookup = (&recordedLookup{addrs: []net.IPAddr{{IP: net.ParseIP("10.0.0.7")}}}).lookupType
	l := &failingListener{Listener: f.tcp}
	l.failures.Store(3)
	f.tcp = l
	if m := ask(t, "tcp", start(t, f), "llm.example.com.", dnsmessage.TypeA); len(m.Answers) != 1 {
		t.Fatalf("after failed accepts: %+v", m)
	}
}

// TestDNSFilterLimitsConnections checks connections beyond the limit wait, and are served when others end.
func TestDNSFilterLimitsConnections(t *testing.T) {
	addr := filterUnder(t, llmOnly("llm.example.com"), &recordedLookup{addrs: []net.IPAddr{{IP: net.ParseIP("10.0.0.7")}}})
	var idle []net.Conn
	for range dnsMaxConns {
		conn, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		askOn(t, conn, "llm.example.com.", dnsmessage.TypeA)
		idle = append(idle, conn)
	}
	next, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer next.Close()
	if err := writeTCPMessage(next, make([]byte, 12)); err != nil {
		t.Fatal(err)
	}
	_ = next.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
	if _, err := next.Read(make([]byte, 1)); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("a connection beyond the limit was served: %v", err)
	}
	_ = idle[0].Close()
	if m := ask(t, "tcp", addr, "llm.example.com.", dnsmessage.TypeA); len(m.Answers) != 1 {
		t.Fatalf("after a connection ended: %+v", m)
	}
}

// TestDNSFilterServesOpenSocketsAfterTheSwitchToDefault checks a socket that was opened under llm-only gets the
// answers of the nameserver, for every name and type, once the policy is default.
func TestDNSFilterServesOpenSocketsAfterTheSwitchToDefault(t *testing.T) {
	server := startNameserver(t, map[string][]string{"other.example.": {"192.0.2.8"}})
	engine := policy.New(llmOnly("llm.example.com"))
	r := server.resolver()
	r.names = NewPolicyEngineAdapter(engine)
	addr := start(t, newFilter(t, engine, r))
	for _, network := range []string{"udp", "tcp"} {
		engine.UpdateConfig(llmOnly("llm.example.com"))
		conn, err := net.Dial(network, addr)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		if m := askOn(t, conn, "other.example.", dnsmessage.TypeTXT); m.RCode != dnsmessage.RCodeNameError {
			t.Fatalf("%s: llm-only: %+v", network, m)
		}
		engine.UpdateConfig(&policy.PolicyConfig{RuntimePolicy: "agent-default", Mode: "enforce"})
		if m := askOn(t, conn, "other.example.", dnsmessage.TypeA); len(m.Answers) != 1 {
			t.Fatalf("%s: default, A: %+v", network, m)
		}
		if m := askOn(t, conn, "other.example.", dnsmessage.TypeTXT); len(m.Answers) != 1 {
			t.Fatalf("%s: default, TXT: %+v", network, m)
		}
	}
}
