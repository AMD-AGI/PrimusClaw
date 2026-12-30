// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"context"
	"errors"
	"net"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"sigs.k8s.io/agent-sandbox/pkg/policy"
)

// nameserver answers from a table of absolute names, over UDP and TCP on one port.
type nameserver struct {
	addr  string
	table map[string][]string

	mu    sync.Mutex
	rcode dnsmessage.RCode
	asked []string
	types []dnsmessage.Type
}

// startNameserver runs a nameserver until the test ends.
func startNameserver(t *testing.T, table map[string][]string) *nameserver {
	t.Helper()
	tcp, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	udp, err := net.ListenPacket("udp", tcp.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = tcp.Close(), udp.Close() })
	s := &nameserver{addr: tcp.Addr().String(), table: table}
	go func() {
		buf := make([]byte, 65535)
		for {
			n, client, err := udp.ReadFrom(buf)
			if err != nil {
				return
			}
			_, _ = udp.WriteTo(s.answer(buf[:n], 512), client)
		}
	}()
	go func() {
		for {
			conn, err := tcp.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				for {
					question, err := readTCPMessage(conn)
					if err != nil || writeTCPMessage(conn, s.answer(question, 65535)) != nil {
						return
					}
				}
			}()
		}
	}()
	return s
}

// answer returns the answer to a packed question, marked as cut when it is longer than size.
func (s *nameserver) answer(question []byte, size int) []byte {
	var m dnsmessage.Message
	if err := m.Unpack(question); err != nil {
		return nil
	}
	q := m.Questions[0]
	name := q.Name.String()
	s.mu.Lock()
	s.asked = append(s.asked, name)
	s.types = append(s.types, q.Type)
	m.Response, m.RCode = true, s.rcode
	s.mu.Unlock()
	addrs, ok := s.table[name]
	if !ok && m.RCode == dnsmessage.RCodeSuccess {
		m.RCode = dnsmessage.RCodeNameError
	}
	h := dnsmessage.ResourceHeader{Name: q.Name, Type: q.Type, Class: q.Class, TTL: 60}
	if ok && q.Type == dnsmessage.TypeTXT {
		m.Answers = append(m.Answers, dnsmessage.Resource{Header: h, Body: &dnsmessage.TXTResource{TXT: []string{"hi"}}})
	}
	for _, a := range addrs {
		ip := net.ParseIP(a)
		switch v4 := ip.To4(); {
		case v4 != nil && q.Type == dnsmessage.TypeA:
			m.Answers = append(m.Answers, dnsmessage.Resource{Header: h, Body: &dnsmessage.AResource{A: [4]byte(v4)}})
		case v4 == nil && q.Type == dnsmessage.TypeAAAA:
			m.Answers = append(m.Answers, dnsmessage.Resource{Header: h, Body: &dnsmessage.AAAAResource{AAAA: [16]byte(ip)}})
		}
	}
	out, _ := m.Pack()
	if len(out) > size {
		m.Truncated, m.Answers = true, nil
		out, _ = m.Pack()
	}
	return out
}

// names returns the names asked, each once.
func (s *nameserver) names() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Compact(slices.Sorted(slices.Values(s.asked)))
}

// resolver returns a resolver that asks s, with settings besides its nameserver.
func (s *nameserver) resolver(settings ...string) *NameResolver {
	r := newNameResolver(settings, openPolicy(), (&net.Dialer{}).DialContext)
	r.servers = []string{s.addr}
	return r
}

// openPolicy returns a policy that restricts no name.
func openPolicy() *PolicyEngineAdapter {
	return NewPolicyEngineAdapter(policy.New(&policy.PolicyConfig{RuntimePolicy: "agent-default", Mode: "enforce"}))
}

// startSilentNameserver takes messages until the test ends and answers none. It
// returns its address and a channel that is closed at the first message.
func startSilentNameserver(t *testing.T) (string, <-chan struct{}) {
	t.Helper()
	udp, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = udp.Close() })
	asked := make(chan struct{})
	go func() {
		var once sync.Once
		buf := make([]byte, 65535)
		for {
			if _, _, err := udp.ReadFrom(buf); err != nil {
				return
			}
			once.Do(func() { close(asked) })
		}
	}()
	return udp.LocalAddr().String(), asked
}

// question returns a packed question.
func question(t *testing.T, name string, typ dnsmessage.Type) []byte {
	t.Helper()
	m := dnsmessage.Message{
		Header:    dnsmessage.Header{ID: 4711, RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: dnsmessage.MustNewName(name), Type: typ, Class: dnsmessage.ClassINET}},
	}
	packed, err := m.Pack()
	if err != nil {
		t.Fatal(err)
	}
	return packed
}

// lookup returns the addresses of host as text.
func lookup(t *testing.T, r *NameResolver, host string) ([]string, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	addrs, err := r.LookupIPAddr(ctx, host)
	var out []string
	for _, a := range addrs {
		out = append(out, a.String())
	}
	return out, err
}

// TestResolverAppliesTheSearchDomains checks a host is looked up in the order of the C library: the search domains
// come first for a host with fewer dots than ndots, also when the host exists outside of the cluster, and last for
// one with more.
func TestResolverAppliesTheSearchDomains(t *testing.T) {
	s := startNameserver(t, map[string][]string{
		"litellm.dev.svc.cluster.local.": {"10.0.0.9"}, "litellm.dev.": {"192.0.2.66"}, "a.b.example.": {"192.0.2.1"},
	})
	r := s.resolver("search=default.svc.cluster.local", "search=svc.cluster.local", "ndots=2")
	if got, err := lookup(t, r, "litellm.dev"); err != nil || !reflect.DeepEqual(got, []string{"10.0.0.9"}) {
		t.Fatalf("short name: %v, %v", got, err)
	}
	s.mu.Lock()
	s.asked = nil
	s.mu.Unlock()
	if got, err := lookup(t, r, "a.b.example"); err != nil || !reflect.DeepEqual(got, []string{"192.0.2.1"}) {
		t.Fatalf("long name: %v, %v", got, err)
	}
	if got := s.names(); !reflect.DeepEqual(got, []string{"a.b.example."}) {
		t.Fatalf("asked %v, want the name alone", got)
	}
	var notFound *net.DNSError
	if _, err := lookup(t, r, "nothing.here.example."); !errors.As(err, &notFound) || !notFound.IsNotFound {
		t.Fatalf("missing name: %v", err)
	}
}

// TestLookupNameAsksForOneName checks an absolute name is looked up as it is, for one type, and that a name without
// such an address is told from one that does not exist.
func TestLookupNameAsksForOneName(t *testing.T) {
	s := startNameserver(t, map[string][]string{"a.example.": {"192.0.2.1"}})
	r := s.resolver("search=svc.cluster.local", "ndots=5")
	addrs, err := r.LookupName(context.Background(), "a.example.", dnsmessage.TypeA)
	if err != nil || len(addrs) != 1 || addrs[0].String() != "192.0.2.1" {
		t.Fatalf("%v, %v", addrs, err)
	}
	s.mu.Lock()
	if !reflect.DeepEqual(s.types, []dnsmessage.Type{dnsmessage.TypeA}) || !reflect.DeepEqual(s.asked, []string{"a.example."}) {
		t.Errorf("asked for %v of %v", s.types, s.asked)
	}
	s.mu.Unlock()
	if addrs, err := r.LookupName(context.Background(), "a.example.", dnsmessage.TypeAAAA); err != nil || len(addrs) != 0 {
		t.Fatalf("no address of the type: %v, %v", addrs, err)
	}
	var notFound *net.DNSError
	if _, err := r.LookupName(context.Background(), "b.example.", dnsmessage.TypeA); !errors.As(err, &notFound) || !notFound.IsNotFound {
		t.Fatalf("missing name: %v", err)
	}
}

// TestAllows checks which absolute names a listed host lets through.
func TestAllows(t *testing.T) {
	names := NewPolicyEngineAdapter(policy.New(llmOnly("litellm.gateway", "llm.example.com.", "*.models.example")))
	r := newNameResolver([]string{"nameserver=192.0.2.53", "search=svc.cluster.local", "search=cluster.local"}, names, nil)
	for name, want := range map[string]bool{
		"litellm.gateway.": true, "litellm.gateway.svc.cluster.local.": true, "litellm.gateway.cluster.local.": true,
		"llm.example.com.": true, "a.models.example.": true,
		"litellm.gateway.evil.example.": false, "x.litellm.gateway.svc.cluster.local.": false, "svc.cluster.local.": false,
		"other.gateway.svc.cluster.local.": false, "a.b.models.example.": false, "evil.example.": false, ".": false,
	} {
		if got := r.Allows(name); got != want {
			t.Errorf("%s: %v, want %v", name, got, want)
		}
	}
}

// TestResolverReadsNoHostsFile checks a name of the hosts file is looked up at the nameserver.
func TestResolverReadsNoHostsFile(t *testing.T) {
	s := startNameserver(t, map[string][]string{"localhost.": {"192.0.2.7", "2001:db8::7"}})
	if got, err := lookup(t, s.resolver(), "localhost"); err != nil || !reflect.DeepEqual(got, []string{"192.0.2.7", "2001:db8::7"}) {
		t.Fatalf("localhost: %v, %v", got, err)
	}
}

// TestResolverReadsALongAnswerOverTCP checks an answer that was cut over UDP is read over TCP.
func TestResolverReadsALongAnswerOverTCP(t *testing.T) {
	var addrs []string
	for i := range 60 {
		addrs = append(addrs, net.IPv4(10, 0, 1, byte(i)).String())
	}
	s := startNameserver(t, map[string][]string{"many.example.": addrs})
	if got, err := lookup(t, s.resolver(), "many.example"); err != nil || len(got) != 60 {
		t.Fatalf("%d addresses, %v", len(got), err)
	}
}

// TestResolverAsksTheNextNameserver checks a nameserver that fails is passed over, and an error is returned when
// none answers.
func TestResolverAsksTheNextNameserver(t *testing.T) {
	bad := startNameserver(t, nil)
	bad.mu.Lock()
	bad.rcode = dnsmessage.RCodeServerFailure
	bad.mu.Unlock()
	good := startNameserver(t, map[string][]string{"a.example.": {"192.0.2.1"}})
	r := good.resolver()
	r.servers = []string{bad.addr, good.addr}
	if got, err := lookup(t, r, "a.example"); err != nil || len(got) != 1 {
		t.Fatalf("second nameserver: %v, %v", got, err)
	}
	r.servers = []string{bad.addr}
	var notFound *net.DNSError
	if _, err := lookup(t, r, "a.example"); err == nil || errors.As(err, &notFound) {
		t.Fatalf("no nameserver that answers: %v", err)
	}
}

// TestSettingsOfResolvConf checks what is read of a resolv.conf, and that the record of it is read back only when
// it is complete.
func TestSettingsOfResolvConf(t *testing.T) {
	conf := strings.Join([]string{
		"# nameserver 1.1.1.1", "domain old.example", "search svc.cluster.local cluster.local. bad;name",
		"nameserver 10.96.0.10", "nameserver not-an-ip", "nameserver fd00::a", "options timeout:2 ndots:99",
	}, "\n")
	want := []string{"nameserver=10.96.0.10", "nameserver=fd00::a", "search=svc.cluster.local", "search=cluster.local", "ndots=15"}
	settings := readSettings(conf)
	if !reflect.DeepEqual(settings, want) {
		t.Fatalf("settings %q, want %q", settings, want)
	}
	rules := []string{"-N " + resolverChain}
	for _, s := range settings {
		rules = append(rules, `-A `+resolverChain+` -m comment --comment "`+s+`"`)
	}
	if got := settingsOf(rules); got != nil {
		t.Fatalf("incomplete record: %q", got)
	}
	if got := settingsOf(append(rules, `-A `+resolverChain+` -m comment --comment "`+settingsEnd+`"`)); !reflect.DeepEqual(got, want) {
		t.Fatalf("record %q, want %q", got, want)
	}
	r := newNameResolver(want, openPolicy(), nil)
	if !reflect.DeepEqual(r.servers, []string{"10.96.0.10:53", "[fd00::a]:53"}) || len(r.search) != 2 || r.ndots != 15 {
		t.Fatalf("resolver %+v", r)
	}
}

// TestAPolicyChangeStopsWhatIsOnItsWay checks a question and a lookup that began under default are not sent to the
// next nameserver once llm-only refuses the name.
func TestAPolicyChangeStopsWhatIsOnItsWay(t *testing.T) {
	for _, tc := range []struct {
		name string
		run  func(ctx context.Context, r *NameResolver) error
	}{
		{"forward", func(ctx context.Context, r *NameResolver) error {
			_, err := r.Forward(ctx, "udp", question(t, "other.example.", dnsmessage.TypeTXT))
			return err
		}},
		{"lookup", func(ctx context.Context, r *NameResolver) error {
			_, err := r.LookupIPAddr(ctx, "other.example")
			return err
		}},
	} {
		silent, asked := startSilentNameserver(t)
		next := startNameserver(t, map[string][]string{"other.example.": {"192.0.2.8"}})
		engine := policy.New(&policy.PolicyConfig{RuntimePolicy: "agent-default", Mode: "enforce"})
		r := newNameResolver(nil, NewPolicyEngineAdapter(engine), (&net.Dialer{}).DialContext)
		r.servers, r.timeout = []string{silent, next.addr}, 300*time.Millisecond
		done := make(chan error, 1)
		go func() { done <- tc.run(context.Background(), r) }()
		<-asked
		r.WhilePaused(func() { engine.UpdateConfig(llmOnly("llm.example.com")) })
		if err := <-done; !errors.Is(err, errRefused) {
			t.Errorf("%s: %v, want a refusal", tc.name, err)
		}
		if got := next.names(); len(got) != 0 {
			t.Errorf("%s: %v went out after the change", tc.name, got)
		}
	}
}

// TestASilentNameserverIsPassedOverOnce checks the search domains do not each wait for a nameserver that does not
// answer.
func TestASilentNameserverIsPassedOverOnce(t *testing.T) {
	silent, _ := startSilentNameserver(t)
	good := startNameserver(t, map[string][]string{"llm.gateway.cluster.local.": {"192.0.2.1"}})
	r := good.resolver("search=a.svc.cluster.local", "search=svc.cluster.local", "search=cluster.local", "ndots=5")
	r.servers, r.timeout = []string{silent, good.addr}, 400*time.Millisecond
	begin := time.Now()
	if got, err := lookup(t, r, "llm.gateway"); err != nil || len(got) != 1 {
		t.Fatalf("%v, %v", got, err)
	}
	if d := time.Since(begin); d > 2*r.timeout {
		t.Fatalf("took %s, more than one wait of %s", d, r.timeout)
	}
}

// TestTheSpellingOfAHostStaysInside checks the upper and lower case of a host, which the client chooses, is not sent.
func TestTheSpellingOfAHostStaysInside(t *testing.T) {
	s := startNameserver(t, map[string][]string{"llm.example.com.": {"192.0.2.1"}})
	if got, err := lookup(t, s.resolver(), "lLm.ExAmPle.cOm"); err != nil || len(got) != 1 {
		t.Fatalf("%v, %v", got, err)
	}
	if got := s.names(); !reflect.DeepEqual(got, []string{"llm.example.com."}) {
		t.Fatalf("asked %v", got)
	}
}

// TestAnAddressIsNotLookedUp checks a host that is an IP address is returned as it is.
func TestAnAddressIsNotLookedUp(t *testing.T) {
	s := startNameserver(t, nil)
	for _, host := range []string{"10.0.0.7", "2001:db8::7"} {
		if got, err := lookup(t, s.resolver(), host); err != nil || !reflect.DeepEqual(got, []string{host}) {
			t.Errorf("%s: %v, %v", host, got, err)
		}
	}
	if got := s.names(); len(got) != 0 {
		t.Fatalf("asked %v", got)
	}
}

// TestForwardPassesOverAFailedAnswer checks a question goes on to the next nameserver when one says that it failed,
// and that this answer is returned when there is no better one.
func TestForwardPassesOverAFailedAnswer(t *testing.T) {
	bad := startNameserver(t, nil)
	bad.mu.Lock()
	bad.rcode = dnsmessage.RCodeServerFailure
	bad.mu.Unlock()
	good := startNameserver(t, map[string][]string{"a.example.": {"192.0.2.1"}})
	r := good.resolver()
	for _, network := range []string{"udp", "tcp"} {
		for _, tc := range []struct {
			servers []string
			want    dnsmessage.RCode
		}{
			{[]string{bad.addr, good.addr}, dnsmessage.RCodeSuccess},
			{[]string{bad.addr}, dnsmessage.RCodeServerFailure},
		} {
			r.servers = tc.servers
			r.last.Store(0)
			answer, err := r.Forward(context.Background(), network, question(t, "a.example.", dnsmessage.TypeTXT))
			if err != nil {
				t.Fatal(err)
			}
			if got := dnsmessage.RCode(answer[3] & 0x0f); got != tc.want {
				t.Errorf("%s, %d nameservers: %s, want %s", network, len(tc.servers), got, tc.want)
			}
		}
	}
}
