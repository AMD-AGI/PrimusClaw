// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"context"
	"net"
	"testing"
	"time"

	"sigs.k8s.io/agent-sandbox/pkg/policy"
)

// proxyDialing builds a proxy whose original destination, DNS answer and
// upstream dial are fixed by the test, and returns the address it dials.
func proxyDialing(t *testing.T, cfg *policy.PolicyConfig, dst net.IP, answer net.IP) (*TransparentProxy, <-chan string) {
	t.Helper()
	p, err := NewTransparentProxy(DefaultProxyConfig(), NewPolicyEngineAdapter(policy.New(cfg)))
	if err != nil {
		t.Fatal(err)
	}
	p.origDst = func(net.Conn) (net.IP, int, error) { return dst, 443, nil }
	p.resolver.lookup = func(context.Context, string) ([]net.IPAddr, error) {
		return []net.IPAddr{{IP: answer}}, nil
	}
	dialed := make(chan string, 1)
	p.dial = func(_, addr string, _ time.Duration) (net.Conn, error) {
		dialed <- addr
		upstream, peer := net.Pipe()
		go func() { _ = peer.Close() }()
		return upstream, nil
	}
	return p, dialed
}

// connectWithSNI runs one client connection that sends a ClientHello for sni
// through the proxy and returns the address dialed, or "" when none was.
func connectWithSNI(t *testing.T, p *TransparentProxy, dialed <-chan string, sni string) string {
	t.Helper()
	client, server := net.Pipe()
	done := make(chan struct{})
	go func() {
		p.handleConn(context.Background(), server)
		close(done)
	}()
	go func() { _, _ = client.Write(buildClientHello(sni)) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("connection was not handled")
	}
	_ = client.Close()
	select {
	case addr := <-dialed:
		return addr
	default:
		return ""
	}
}

// TestLLMHostOnPrivateAddressIsDialed checks llm-only reaches a listed host on
// a private address at the address the proxy resolved itself.
func TestLLMHostOnPrivateAddressIsDialed(t *testing.T) {
	gateway := net.ParseIP("10.255.36.101")
	p, dialed := proxyDialing(t, &policy.PolicyConfig{
		RuntimePolicy: policy.PresetLLMOnly, Mode: "enforce", AllowedEgressHosts: []string{"llm.example.com"},
	}, gateway, gateway)
	if got := connectWithSNI(t, p, dialed, "llm.example.com"); got != "10.255.36.101:443" {
		t.Fatalf("dialed %q, want 10.255.36.101:443", got)
	}
}

// TestUnlistedHostOnPrivateAddressIsRefused checks llm-only refuses a private
// address whose host is not listed, and another policy refuses a listed one.
func TestUnlistedHostOnPrivateAddressIsRefused(t *testing.T) {
	gateway := net.ParseIP("10.255.36.101")
	for _, tc := range []struct {
		name string
		cfg  *policy.PolicyConfig
		sni  string
	}{
		{"unlisted host", &policy.PolicyConfig{RuntimePolicy: policy.PresetLLMOnly, AllowedEgressHosts: []string{"llm.example.com"}}, "other.example.com"},
		{"agent-restricted", &policy.PolicyConfig{RuntimePolicy: "agent-restricted", AllowedEgressHosts: []string{"llm.example.com"}}, "llm.example.com"},
	} {
		p, dialed := proxyDialing(t, tc.cfg, gateway, gateway)
		if got := connectWithSNI(t, p, dialed, tc.sni); got != "" {
			t.Errorf("%s: dialed %q, want no dial", tc.name, got)
		}
	}
}

// TestLLMHostResolvingToLoopbackIsRefused checks a listed host still cannot
// reach an always-blocked address such as loopback.
func TestLLMHostResolvingToLoopbackIsRefused(t *testing.T) {
	p, dialed := proxyDialing(t, &policy.PolicyConfig{
		RuntimePolicy: policy.PresetLLMOnly, AllowedEgressHosts: []string{"llm.example.com"},
	}, net.ParseIP("10.255.36.101"), net.ParseIP("127.0.0.1"))
	if got := connectWithSNI(t, p, dialed, "llm.example.com"); got != "" {
		t.Fatalf("dialed %q, want no dial", got)
	}
}

// TestUnlistedHostIsNotLookedUp checks llm-only refuses a connection by its host name before a lookup: the query
// would carry a name that the sandbox chose to a server outside.
func TestUnlistedHostIsNotLookedUp(t *testing.T) {
	p, dialed := proxyDialing(t, &policy.PolicyConfig{
		RuntimePolicy: policy.PresetLLMOnly, Mode: "enforce", AllowedEgressHosts: []string{"llm.example.com"},
	}, net.ParseIP("203.0.113.9"), nil)
	r := &recordedLookup{addrs: []net.IPAddr{{IP: net.ParseIP("203.0.113.9")}}}
	p.resolver.lookup = r.lookup
	if got := connectWithSNI(t, p, dialed, "c2VjcmV0.evil.example"); got != "" {
		t.Fatalf("dialed %q, want no dial", got)
	}
	if got := r.names(); len(got) != 0 {
		t.Fatalf("looked up %v, want no lookup", got)
	}
}

// changingPolicy refuses to resolve a name and then allows the connection, as a policy does that gets its hosts
// between the two questions.
type changingPolicy struct{ DefaultPolicyEvaluator }

func (changingPolicy) MayResolve(string) bool { return false }
func (changingPolicy) RestrictsNames() bool   { return true }

// TestARefusedNameEndsTheConnection checks a connection whose name is not resolved is never dialed at the address
// that the client chose, whatever the policy says a moment later.
func TestARefusedNameEndsTheConnection(t *testing.T) {
	p, dialed := proxyDialing(t, llmOnly("llm.example.com"), net.ParseIP("203.0.113.9"), nil)
	p.policy = &changingPolicy{}
	if got := connectWithSNI(t, p, dialed, "llm.example.com"); got != "" {
		t.Fatalf("dialed %q, want no dial", got)
	}
}
