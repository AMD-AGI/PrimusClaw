// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package envd

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"github.com/golang-jwt/jwt/v5"

	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/policy"
)

// fakeCommander records the rule operations it is asked for.
type fakeCommander struct {
	ops  []string
	fail error
}

func (f *fakeCommander) Do(op string) error {
	f.ops = append(f.ops, op)
	return f.fail
}

var llmOnly = func(version int64) e2b.EgressPolicy {
	return e2b.EgressPolicy{Mode: e2b.EgressLLMOnly, Hosts: []string{"llm.example.com"}, Version: version}
}

// TestEgressSwitchAppliesOnlyNewerVersions checks llm-only installs the rules
// and sets the engine, default removes them, and a policy whose version is not
// newer than the applied one changes nothing.
func TestEgressSwitchAppliesOnlyNewerVersions(t *testing.T) {
	engine := policy.New(nil)
	rules := &fakeCommander{}
	sw := newEgressSwitch(engine, rules)

	if err := sw.apply(llmOnly(2)); err != nil {
		t.Fatal(err)
	}
	if cfg := engine.GetConfig(); cfg.RuntimePolicy != policy.PresetLLMOnly || !reflect.DeepEqual(cfg.AllowedEgressHosts, []string{"llm.example.com"}) {
		t.Fatalf("engine=%+v", cfg)
	}
	if err := sw.apply(e2b.EgressPolicy{Mode: e2b.EgressDefault, Version: 1}); err != nil {
		t.Fatal(err)
	}
	if err := sw.apply(e2b.EgressPolicy{}); err != nil {
		t.Fatal(err)
	}
	if err := sw.apply(e2b.EgressPolicy{Mode: e2b.EgressDefault, Version: 3}); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(rules.ops, []string{egressOpRestrict, egressOpOpen}) {
		t.Fatalf("ops=%v", rules.ops)
	}
	if got := sw.status(); got != (egressStatus{Supported: true, Mode: e2b.EgressDefault, Version: 3}) {
		t.Fatalf("status=%+v", got)
	}
	if engine.GetConfig().RuntimePolicy == policy.PresetLLMOnly {
		t.Fatal("engine still llm-only after default")
	}
}

// TestEgressSwitchFailsClosed checks a rule failure leaves the applied version
// unchanged, and llm-only without rule control is an error.
func TestEgressSwitchFailsClosed(t *testing.T) {
	rules := &fakeCommander{fail: errors.New("xtables lock")}
	sw := newEgressSwitch(policy.New(nil), rules)
	if err := sw.apply(llmOnly(1)); err == nil {
		t.Fatal("apply succeeded with failing rules")
	}
	if got := sw.status(); got.Version != 0 || got.Mode != e2b.EgressDefault {
		t.Fatalf("status=%+v", got)
	}

	unsupported := newEgressSwitch(policy.New(nil), nil)
	if err := unsupported.apply(llmOnly(1)); !errors.Is(err, errEgressUnsupported) {
		t.Fatalf("err=%v", err)
	}
	if err := unsupported.apply(e2b.EgressPolicy{Mode: e2b.EgressDefault, Version: 2}); err != nil {
		t.Fatal(err)
	}
	if got := unsupported.status(); got != (egressStatus{Mode: e2b.EgressDefault, Version: 2}) {
		t.Fatalf("status=%+v", got)
	}
	if err := unsupported.apply(e2b.EgressPolicy{Mode: "open-all", Version: 3}); err == nil {
		t.Fatal("unknown mode accepted")
	}
}

// TestPolicyFromClaimsReadsEgress checks the egress policy is read from a
// verified token, sealed or not.
func TestPolicyFromClaimsReadsEgress(t *testing.T) {
	got := policyFromClaims(jwt.MapClaims{
		"egress": "llm-only", "egress_hosts": []any{"llm.example.com"}, "egress_version": float64(4),
	})
	if want := llmOnly(4); !reflect.DeepEqual(got.Egress, want) || got.Sealed {
		t.Fatalf("policy=%+v", got)
	}
	if got := policyFromClaims(jwt.MapClaims{"sealed": true}); got.Egress.Version != 0 || !got.Sealed {
		t.Fatalf("policy=%+v", got)
	}
}

// TestEgressMiddlewareRefusesUnappliedPolicy checks a request whose token
// carries a policy envd cannot apply is refused, and /egress reports state.
func TestEgressMiddlewareRefusesUnappliedPolicy(t *testing.T) {
	s := &Server{egress: newEgressSwitch(policy.New(nil), nil)}
	handler := s.egressMiddleware(http.HandlerFunc(s.handleEgress))

	serve := func(p e2b.EgressPolicy) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/egress", nil)
		req = req.WithContext(e2b.WithRequestPolicy(req.Context(), e2b.RequestPolicy{Egress: p}))
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w
	}
	if w := serve(llmOnly(1)); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("llm-only on an unsupported sandbox: status=%d", w.Code)
	}
	w := serve(e2b.EgressPolicy{Mode: e2b.EgressDefault, Version: 2})
	var got egressStatus
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	if got != (egressStatus{Mode: e2b.EgressDefault, Version: 2}) {
		t.Fatalf("got %+v", got)
	}
}
