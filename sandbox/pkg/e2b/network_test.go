// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"k8s.io/apimachinery/pkg/types"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
)

// fakeSwitcher records egress switches and answers with a fixed error.
type fakeSwitcher struct {
	sets []string
	err  error
}

func (f *fakeSwitcher) QueryEgress(_ context.Context, id string) (EgressState, error) {
	return EgressState{Policy: EgressDefault, Version: 1, Supported: true}, f.err
}

func (f *fakeSwitcher) SetEgress(_ context.Context, id, mode string) (EgressState, error) {
	f.sets = append(f.sets, id+"="+mode)
	return EgressState{Policy: mode, Version: 2, Supported: true}, f.err
}

// networkRig serves the E2B routes with one running sandbox owned by the
// measurement role.
func networkRig(t *testing.T, sw EgressSwitcher) (do func(method, key, body string) *httptest.ResponseRecorder, keys map[string]string, sandboxID string) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	svc, _, keys := testPlane(t, 600, []int32{1}, 2)
	svc.egress = sw
	r := gin.New()
	NewHandler(svc).Mount(r)
	send := func(method, path, key, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-API-KEY", key)
		r.ServeHTTP(w, req)
		return w
	}
	w := send(http.MethodPost, "/v2/sandboxes", keys["measurement"], `{"templateID":"ar-01ja-runner-g1","timeout":30}`)
	var created struct {
		SandboxID string `json:"sandboxID"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil || created.SandboxID == "" {
		t.Fatalf("create=%d %s", w.Code, w.Body.String())
	}
	return func(method, key, body string) *httptest.ResponseRecorder {
		return send(method, "/ext/v1/sandboxes/"+created.SandboxID+"/network", key, body)
	}, keys, created.SandboxID
}

// TestNetworkSwitchIsLimitedToTheOwningRole checks the owning role reads and
// switches egress, and another role of the grant cannot see the sandbox.
func TestNetworkSwitchIsLimitedToTheOwningRole(t *testing.T) {
	sw := &fakeSwitcher{}
	do, keys, id := networkRig(t, sw)

	if w := do(http.MethodGet, keys["measurement"], ""); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"policy":"default"`) {
		t.Fatalf("get=%d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodPut, keys["measurement"], `{"policy":"llm-only"}`); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"policy":"llm-only"`) {
		t.Fatalf("put=%d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodPut, keys["dev"], `{"policy":"default"}`); w.Code != http.StatusNotFound {
		t.Fatalf("other role put=%d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodPut, keys["measurement"], `{"policy":"open-all"}`); w.Code != http.StatusBadRequest {
		t.Fatalf("bad policy=%d %s", w.Code, w.Body.String())
	}
	if len(sw.sets) != 1 || sw.sets[0] != id+"=llm-only" {
		t.Fatalf("sets=%v", sw.sets)
	}
}

// TestSandboxKeyEgressPolicyRefusesDefault checks that a sandbox key issued
// with egressPolicy llm-only reads the egress policy of its sandbox and sets
// llm-only, that default is 403 egress_policy_not_allowed and does not reach
// the switcher, and that a key issued without it sets both. The issue and the
// list of keys answer the egressPolicy of the key.
func TestSandboxKeyEgressPolicyRefusesDefault(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for name, tc := range map[string]struct {
		body, policy string
		sets         []string
	}{
		"llm-only":    {body: `{"workspace":"lab","egressPolicy":"llm-only"}`, policy: EgressLLMOnly, sets: []string{EgressLLMOnly}},
		"not limited": {body: `{"workspace":"lab"}`, sets: []string{EgressLLMOnly, EgressDefault}},
	} {
		t.Run(name, func(t *testing.T) {
			sw := &fakeSwitcher{}
			plane, _, _, _, _ := keyPlane(t, nil)
			plane.egress = sw
			r := gin.New()
			NewHandler(plane).Mount(r)
			do := func(method, path, key, body string) *httptest.ResponseRecorder {
				w := httptest.NewRecorder()
				req := httptest.NewRequest(method, path, strings.NewReader(body))
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("X-API-KEY", key)
				r.ServeHTTP(w, req)
				return w
			}
			var key KeyResponse
			w := do(http.MethodPost, "/ext/v1/keys", "ak-bob", tc.body)
			if err := json.Unmarshal(w.Body.Bytes(), &key); err != nil || w.Code != http.StatusCreated || key.EgressPolicy != tc.policy {
				t.Fatalf("issue=%d %s (%v), want egressPolicy %q", w.Code, w.Body.String(), err, tc.policy)
			}
			var listed []KeyResponse
			w = do(http.MethodGet, "/ext/v1/keys", "ak-bob", "")
			if err := json.Unmarshal(w.Body.Bytes(), &listed); err != nil || len(listed) != 1 || listed[0].EgressPolicy != tc.policy {
				t.Fatalf("list=%d %s (%v), want egressPolicy %q", w.Code, w.Body.String(), err, tc.policy)
			}
			sandbox, _, err := plane.Create(context.Background(), key.Key, CreateBody{TemplateID: "off-tpl"})
			if err != nil {
				t.Fatalf("create: %v", err)
			}
			path := "/ext/v1/sandboxes/" + sandbox.SandboxID + "/network"
			if w := do(http.MethodGet, path, key.Key, ""); w.Code != http.StatusOK {
				t.Fatalf("get=%d %s", w.Code, w.Body.String())
			}
			if w := do(http.MethodPut, path, key.Key, `{"policy":"llm-only"}`); w.Code != http.StatusOK {
				t.Fatalf("put llm-only=%d %s", w.Code, w.Body.String())
			}
			w = do(http.MethodPut, path, key.Key, `{"policy":"default"}`)
			refused := w.Code == http.StatusForbidden && strings.Contains(w.Body.String(), `"reason":"egress_policy_not_allowed"`)
			if limited := tc.policy != ""; refused != limited || (!limited && w.Code != http.StatusOK) {
				t.Fatalf("put default=%d %s", w.Code, w.Body.String())
			}
			var want []string
			for _, mode := range tc.sets {
				want = append(want, sandbox.SandboxID+"="+mode)
			}
			if !slices.Equal(sw.sets, want) {
				t.Fatalf("sets=%v, want %v", sw.sets, want)
			}
		})
	}
}

// TestSandboxKeyEgressPolicyOutlivesItsField checks that a sandbox key issued
// with egressPolicy llm-only is still refused default, and still listed with
// llm-only, after its record lost the field, as it does when a CRD without the
// field is applied again, and that it is refused default after its record lost
// spec.sandboxKey.
func TestSandboxKeyEgressPolicyOutlivesItsField(t *testing.T) {
	ctx := context.Background()
	sw := &fakeSwitcher{}
	plane, _, cl, _, _ := keyPlane(t, nil)
	plane.egress = sw
	key := issueKey(t, plane, KeyBody{EgressPolicy: EgressLLMOnly})
	sandbox, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	prune := func(change func(*runtimev1alpha1.SandboxGrantSpec)) {
		t.Helper()
		var g runtimev1alpha1.SandboxGrant
		if err := cl.Get(ctx, types.NamespacedName{Name: key.ID, Namespace: "agent-sandbox-system"}, &g); err != nil {
			t.Fatal(err)
		}
		change(&g.Spec)
		if err := cl.Update(ctx, &g); err != nil {
			t.Fatal(err)
		}
	}
	prune(func(spec *runtimev1alpha1.SandboxGrantSpec) { spec.SandboxKey.EgressPolicy = "" })
	_, err = plane.SetNetwork(ctx, key.Key, sandbox.SandboxID, EgressDefault)
	wantOp(t, err, http.StatusForbidden, "egress_policy_not_allowed")
	if listed, err := plane.ListKeys(ctx, "ak-bob"); err != nil || len(listed) != 1 || listed[0].EgressPolicy != EgressLLMOnly {
		t.Fatalf("list = %+v, %v, want egressPolicy llm-only", listed, err)
	}
	prune(func(spec *runtimev1alpha1.SandboxGrantSpec) { spec.SandboxKey = nil })
	_, err = plane.SetNetwork(ctx, key.Key, sandbox.SandboxID, EgressDefault)
	wantOp(t, err, http.StatusForbidden, "egress_policy_not_allowed")
	if len(sw.sets) != 0 {
		t.Fatalf("sets=%v, want none", sw.sets)
	}
	if _, err := plane.SetNetwork(ctx, key.Key, sandbox.SandboxID, EgressLLMOnly); err != nil {
		t.Fatalf("set llm-only: %v", err)
	}
}

// TestSandboxKeyCreateAfterItsLimitsAreDropped checks that a sandbox key whose
// record lost spec.sandboxKey, and keeps the annotation of its egressPolicy,
// creates no sandbox on a public template with storage off.
func TestSandboxKeyCreateAfterItsLimitsAreDropped(t *testing.T) {
	ctx := context.Background()
	plane, runner, cl, _, _ := keyPlane(t, nil)
	key := issueKey(t, plane, KeyBody{EgressPolicy: EgressLLMOnly})
	var tpl runtimev1alpha1.CodeInterpreter
	if err := cl.Get(ctx, types.NamespacedName{Name: "off-tpl", Namespace: "agent-sandbox-system"}, &tpl); err != nil {
		t.Fatal(err)
	}
	tpl.Labels[grant.TemplatePublicLabel] = "true"
	if err := cl.Update(ctx, &tpl); err != nil {
		t.Fatal(err)
	}
	if _, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"}); err != nil {
		t.Fatalf("create with the limits of the key: %v", err)
	}
	var g runtimev1alpha1.SandboxGrant
	if err := cl.Get(ctx, types.NamespacedName{Name: key.ID, Namespace: "agent-sandbox-system"}, &g); err != nil {
		t.Fatal(err)
	}
	g.Spec.SandboxKey = nil
	if err := cl.Update(ctx, &g); err != nil {
		t.Fatal(err)
	}
	_, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
	wantOp(t, err, http.StatusForbidden, "template_not_allowed")
	if len(runner.created) != 1 {
		t.Fatalf("sandboxes created = %d, want 1", len(runner.created))
	}
}

// TestNetworkSwitchErrors checks an unsupported sandbox is 409, an
// unconfirmed switch is 503, and a plane without a switcher is 501.
func TestNetworkSwitchErrors(t *testing.T) {
	for _, tc := range []struct {
		sw   EgressSwitcher
		want int
	}{
		{&fakeSwitcher{err: ErrEgressUnsupported}, http.StatusConflict},
		{&fakeSwitcher{err: ErrEgressUnavailable}, http.StatusServiceUnavailable},
		{nil, http.StatusNotImplemented},
	} {
		do, keys, _ := networkRig(t, tc.sw)
		if w := do(http.MethodPut, keys["measurement"], `{"policy":"llm-only"}`); w.Code != tc.want {
			t.Errorf("switcher %T: status=%d want %d %s", tc.sw, w.Code, tc.want, w.Body.String())
		}
	}
}
