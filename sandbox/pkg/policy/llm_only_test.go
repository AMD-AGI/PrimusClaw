// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package policy

import (
	"context"
	"testing"
)

// TestEvaluateLLMOnly checks llm-only allows only its hosts, on a public or a
// private address, and denies every other connection.
func TestEvaluateLLMOnly(t *testing.T) {
	e := New(&PolicyConfig{
		RuntimePolicy:      PresetLLMOnly,
		Mode:               "enforce",
		AllowedEgressHosts: []string{"llm.example.com", "*.models.example.com"},
	})
	for _, tc := range []struct {
		name string
		req  EgressRequest
		want string
	}{
		{"host on a private address", EgressRequest{OriginalIP: "10.255.36.101", OriginalPort: 443, Domain: "llm.example.com", ResolvedIP: "10.255.36.101"}, "allow"},
		{"host on a public address", EgressRequest{OriginalIP: "93.184.216.34", OriginalPort: 443, Domain: "LLM.example.com", ResolvedIP: "93.184.216.34"}, "allow"},
		{"wildcard host", EgressRequest{OriginalIP: "93.184.216.34", OriginalPort: 443, Domain: "a.models.example.com", ResolvedIP: "93.184.216.34"}, "allow"},
		{"other host", EgressRequest{OriginalIP: "93.184.216.34", OriginalPort: 443, Domain: "example.org", ResolvedIP: "93.184.216.34"}, "deny"},
		{"no host", EgressRequest{OriginalIP: "93.184.216.34", OriginalPort: 22, ResolvedIP: "93.184.216.34"}, "deny"},
		{"private address without a host", EgressRequest{OriginalIP: "10.255.36.101", OriginalPort: 443, ResolvedIP: "10.255.36.101"}, "deny"},
	} {
		if d := e.Evaluate(context.Background(), tc.req); d.Action != tc.want {
			t.Errorf("%s: action=%s reason=%q, want %s", tc.name, d.Action, d.Reason, tc.want)
		}
	}
}

// TestTrustsDomainOnlyUnderLLMOnly checks a host is trusted for a private
// address only while llm-only is the policy.
func TestTrustsDomainOnlyUnderLLMOnly(t *testing.T) {
	hosts := []string{"llm.example.com"}
	e := New(&PolicyConfig{RuntimePolicy: PresetLLMOnly, AllowedEgressHosts: hosts})
	if !e.TrustsDomain("llm.example.com") || e.TrustsDomain("example.org") || e.TrustsDomain("") {
		t.Fatal("llm-only trusts the wrong hosts")
	}
	e.UpdateConfig(&PolicyConfig{RuntimePolicy: "agent-restricted", AllowedEgressHosts: hosts})
	if e.TrustsDomain("llm.example.com") {
		t.Fatal("agent-restricted trusts a host for a private address")
	}
}
