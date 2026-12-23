// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

// fakeSwitcher records egress switches and answers with a fixed error.
type fakeSwitcher struct {
	sets []string
	err  error
	// failures is how many switches answer err before they succeed; 0 with err set fails every one.
	failures int
	// applied is the mode of each sandbox that was switched.
	applied map[string]string
	// claims is the policy a sandbox reports although none is recorded for it.
	claims string
	// unconfigured makes the deployment unable to switch a sandbox.
	unconfigured bool
	// onSet runs at the start of every switch.
	onSet func(id string)
}

func (f *fakeSwitcher) SwitchesTo(string) bool { return !f.unconfigured }

func (f *fakeSwitcher) QueryEgress(_ context.Context, id string) (EgressState, error) {
	if mode := f.applied[id]; mode != "" {
		return EgressState{Policy: mode, Version: 2, Supported: true, Applied: true}, nil
	}
	if f.claims != "" {
		return EgressState{Policy: f.claims, Version: 9, Supported: true}, nil
	}
	return EgressState{Policy: EgressDefault, Version: 1, Supported: true}, nil
}

func (f *fakeSwitcher) SetEgress(_ context.Context, id, mode string) (EgressState, error) {
	if f.onSet != nil {
		f.onSet(id)
	}
	f.sets = append(f.sets, id+"="+mode)
	if f.err != nil {
		err := f.err
		if f.failures > 0 {
			if f.failures--; f.failures == 0 {
				f.err = nil
			}
		}
		return EgressState{}, err
	}
	if f.applied == nil {
		f.applied = map[string]string{}
	}
	f.applied[id] = mode
	return EgressState{Policy: mode, Version: 2, Supported: true}, nil
}

// egressPlane is keyPlane with sw as its egress switcher and the template
// llm-tpl of u-2 for lab, which has storage off and egressControl.
func egressPlane(t *testing.T, sw EgressSwitcher) (*Service, *fakeRunner, client.Client) {
	t.Helper()
	plane, runner, cl, _, _ := keyPlane(t, nil)
	plane.egress = sw
	plane.egressWait, plane.egressPoll = 100*time.Millisecond, time.Millisecond
	putEgressTemplate(t, cl)
	return plane, runner, cl
}

// putEgressTemplate stores the user template llm-tpl of u-2 for lab, with storage off and egressControl.
func putEgressTemplate(t *testing.T, cl client.Client) {
	t.Helper()
	putStorageTemplate(t, cl, "llm-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
	var tpl runtimev1alpha1.CodeInterpreter
	if err := cl.Get(context.Background(), types.NamespacedName{Name: "llm-tpl", Namespace: "agent-sandbox-system"}, &tpl); err != nil {
		t.Fatal(err)
	}
	tpl.Spec.Template.EgressControl = true
	if err := cl.Update(context.Background(), &tpl); err != nil {
		t.Fatal(err)
	}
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
		"llm-only":    {body: `{"workspace":"lab","egressPolicy":"llm-only"}`, policy: EgressLLMOnly, sets: []string{EgressLLMOnly, EgressLLMOnly}},
		"not limited": {body: `{"workspace":"lab"}`, sets: []string{EgressLLMOnly, EgressDefault}},
	} {
		t.Run(name, func(t *testing.T) {
			sw := &fakeSwitcher{}
			plane, _, _ := egressPlane(t, sw)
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
			sandbox, _, err := plane.Create(context.Background(), key.Key, CreateBody{TemplateID: "llm-tpl"})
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
	plane, _, cl := egressPlane(t, sw)
	key := issueKey(t, plane, KeyBody{EgressPolicy: EgressLLMOnly})
	sandbox, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "llm-tpl"})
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
	if want := []string{sandbox.SandboxID + "=" + EgressLLMOnly}; !slices.Equal(sw.sets, want) {
		t.Fatalf("sets=%v, want %v, the one of the create", sw.sets, want)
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
	plane, runner, cl := egressPlane(t, &fakeSwitcher{})
	key := issueKey(t, plane, KeyBody{EgressPolicy: EgressLLMOnly})
	var tpl runtimev1alpha1.CodeInterpreter
	if err := cl.Get(ctx, types.NamespacedName{Name: "llm-tpl", Namespace: "agent-sandbox-system"}, &tpl); err != nil {
		t.Fatal(err)
	}
	tpl.Labels[grant.TemplatePublicLabel] = "true"
	if err := cl.Update(ctx, &tpl); err != nil {
		t.Fatal(err)
	}
	if _, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "llm-tpl"}); err != nil {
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
	_, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "llm-tpl"})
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

// TestSandboxKeyEgressPolicyAppliesBeforeTheSandboxRuns checks that a sandbox
// of a key issued with egressPolicy llm-only is switched while it is pending,
// that its access token, which an async create answers at once, reaches it only
// once it is switched, and that a sandbox of a key without it is not switched.
func TestSandboxKeyEgressPolicyAppliesBeforeTheSandboxRuns(t *testing.T) {
	ctx := context.Background()
	switching, release := make(chan struct{}), make(chan struct{})
	sw := &fakeSwitcher{onSet: func(string) { close(switching); <-release }}
	plane, _, cl := egressPlane(t, sw)
	key := issueKey(t, plane, KeyBody{EgressPolicy: EgressLLMOnly})
	created, status, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "llm-tpl", Metadata: map[string]string{grant.AsyncMetadataKey: "true"}})
	if err != nil || status != http.StatusAccepted {
		t.Fatalf("create = %d, %v", status, err)
	}
	select {
	case <-switching:
	case <-time.After(10 * time.Second):
		t.Fatal("the sandbox was not switched")
	}
	if ref := keySandbox(t, cl); ref.State != runtimev1alpha1.SandboxPending {
		t.Fatalf("state while the policy is applied = %q, want pending", ref.State)
	}
	_, err = plane.grants.LookupAccess(ctx, created.SandboxID, created.EnvdAccessToken)
	wantOp(t, err, http.StatusBadGateway, "sandbox_unavailable")
	placed, _ := plane.placements.Load(created.SandboxID)
	close(release)
	<-placed.(placement).done
	if ref := keySandbox(t, cl); ref.State != runtimev1alpha1.SandboxRunning || sw.applied[created.SandboxID] != EgressLLMOnly {
		t.Fatalf("state = %q, applied = %v, want running with llm-only", ref.State, sw.applied)
	}
	if _, err := plane.grants.LookupAccess(ctx, created.SandboxID, created.EnvdAccessToken); err != nil {
		t.Fatalf("access once the policy is applied: %v", err)
	}

	open := issueKey(t, plane, KeyBody{})
	other, _, err := plane.Create(ctx, open.Key, CreateBody{TemplateID: "llm-tpl"})
	if err != nil || len(sw.sets) != 1 {
		t.Fatalf("create with a key without egressPolicy: %v, sets = %v", err, sw.sets)
	}
	if got := other.Metadata[grant.EgressMetadataKey]; got != "" {
		t.Fatalf("a sandbox of a key without egressPolicy carries %q", got)
	}
}

// TestSandboxKeyEgressPolicyThatIsNotApplied checks a create whose sandbox does
// not take the egress policy of its key: one that cannot restrict its egress is
// 409 at once and one whose Workload is gone 500, any other failure is asked
// again and is 503 when it lasts, and a refused sandbox is ended with its
// Workload deleted. A policy a sandbox only claims is still recorded.
func TestSandboxKeyEgressPolicyThatIsNotApplied(t *testing.T) {
	once, again := func(n int) bool { return n == 1 }, func(n int) bool { return n > 1 }
	for name, tc := range map[string]struct {
		sw     *fakeSwitcher
		status int
		reason string
		sets   func(int) bool
	}{
		"unsupported":           {&fakeSwitcher{err: ErrEgressUnsupported}, http.StatusConflict, "egress_unsupported", once},
		"workload gone":         {&fakeSwitcher{err: store.ErrNotFound}, http.StatusInternalServerError, "sandbox_create_failed", once},
		"never answers":         {&fakeSwitcher{err: ErrEgressUnavailable}, http.StatusServiceUnavailable, "sandbox_unavailable", again},
		"out of time":           {&fakeSwitcher{err: context.DeadlineExceeded}, http.StatusServiceUnavailable, "sandbox_unavailable", again},
		"answers the third":     {&fakeSwitcher{err: ErrEgressUnavailable, failures: 2}, 0, "", func(n int) bool { return n == 3 }},
		"recovers from another": {&fakeSwitcher{err: errors.New("conflict"), failures: 1}, 0, "", func(n int) bool { return n == 2 }},
		"claims the policy":     {&fakeSwitcher{claims: EgressLLMOnly}, 0, "", once},
	} {
		t.Run(name, func(t *testing.T) {
			plane, runner, cl := egressPlane(t, tc.sw)
			key := issueKey(t, plane, KeyBody{EgressPolicy: EgressLLMOnly})
			_, _, err := plane.Create(context.Background(), key.Key, CreateBody{TemplateID: "llm-tpl"})
			if !tc.sets(len(tc.sw.sets)) {
				t.Fatalf("switches = %v", tc.sw.sets)
			}
			ref := keySandbox(t, cl)
			if tc.status == 0 {
				if err != nil || ref.State != runtimev1alpha1.SandboxRunning || len(runner.deleted) != 0 {
					t.Fatalf("create = %v, state %q, deleted %v, want a running sandbox", err, ref.State, runner.deleted)
				}
				return
			}
			wantOp(t, err, tc.status, tc.reason)
			if ref.State != runtimev1alpha1.SandboxEnded || !strings.Contains(ref.EndReason, tc.reason) || !slices.Contains(runner.deleted, ref.ID) {
				t.Fatalf("state %q, reason %q, deleted %v, want an ended and deleted sandbox", ref.State, ref.EndReason, runner.deleted)
			}
		})
	}
}

// TestSandboxKeyEgressPolicyWithinThePendingTimeout checks that the pending
// timeout of a create also ends the wait for the egress policy.
func TestSandboxKeyEgressPolicyWithinThePendingTimeout(t *testing.T) {
	plane, runner, cl := egressPlane(t, &fakeSwitcher{err: ErrEgressUnavailable})
	plane.egressWait = time.Minute
	key := issueKey(t, plane, KeyBody{EgressPolicy: EgressLLMOnly})
	_, _, err := plane.Create(context.Background(), key.Key, CreateBody{TemplateID: "llm-tpl", Metadata: map[string]string{pendingTimeoutMetadata: "1"}})
	wantOp(t, err, http.StatusServiceUnavailable, "pending_timeout")
	if ref := keySandbox(t, cl); ref.State != runtimev1alpha1.SandboxEnded || !slices.Contains(runner.deleted, ref.ID) {
		t.Fatalf("state %q, deleted %v, want an ended and deleted sandbox", ref.State, runner.deleted)
	}
}

// TestSandboxKeyEgressPolicyConfirmedByAnotherReplica checks that a create
// whose own confirmation fails keeps a sandbox another replica marked running.
func TestSandboxKeyEgressPolicyConfirmedByAnotherReplica(t *testing.T) {
	ctx := context.Background()
	sw := &fakeSwitcher{err: ErrEgressUnavailable}
	plane, runner, cl := egressPlane(t, sw)
	key := issueKey(t, plane, KeyBody{EgressPolicy: EgressLLMOnly})
	sw.onSet = func(id string) {
		if err := plane.grants.MarkRunning(ctx, key.ID, id, grant.RunningUpdate{SandboxName: "pod-" + id}); err != nil {
			t.Error(err)
		}
	}
	created, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "llm-tpl"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if ref := keySandbox(t, cl); ref.ID != created.SandboxID || ref.State != runtimev1alpha1.SandboxRunning || len(runner.deleted) != 0 {
		t.Fatalf("sandbox %+v, deleted %v, want it running", ref, runner.deleted)
	}
}

// TestSandboxKeyEgressPolicyNeedsEgressControl checks that a key issued with
// egressPolicy places nothing on a template without egressControl, nor on a
// control plane without egress control or without LLM hosts, and that a caller
// cannot set the metadata key of the policy.
func TestSandboxKeyEgressPolicyNeedsEgressControl(t *testing.T) {
	ctx := context.Background()
	plane, runner, _ := egressPlane(t, &fakeSwitcher{})
	key := issueKey(t, plane, KeyBody{EgressPolicy: EgressLLMOnly})
	_, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
	wantOp(t, err, http.StatusForbidden, "template_not_allowed")
	_, _, err = plane.Create(ctx, key.Key, CreateBody{TemplateID: "llm-tpl", Metadata: map[string]string{grant.EgressMetadataKey: EgressDefault}})
	wantOp(t, err, http.StatusForbidden, "metadata_reserved")
	for _, sw := range []EgressSwitcher{nil, &fakeSwitcher{unconfigured: true}} {
		plane.egress = sw
		_, _, err = plane.Create(ctx, key.Key, CreateBody{TemplateID: "llm-tpl"})
		wantOp(t, err, http.StatusNotImplemented, "egress_unavailable")
	}
	if len(runner.created) != 0 {
		t.Fatalf("refused creates placed %d sandboxes", len(runner.created))
	}
}

// TestSandboxKeyEgressPolicyAppliesWithoutItsField checks that a sandbox is
// switched when only the annotation of the key record holds the egress policy.
func TestSandboxKeyEgressPolicyAppliesWithoutItsField(t *testing.T) {
	ctx := context.Background()
	sw := &fakeSwitcher{}
	plane, _, cl := egressPlane(t, sw)
	key := issueKey(t, plane, KeyBody{EgressPolicy: EgressLLMOnly})
	var g runtimev1alpha1.SandboxGrant
	if err := cl.Get(ctx, types.NamespacedName{Name: key.ID, Namespace: "agent-sandbox-system"}, &g); err != nil {
		t.Fatal(err)
	}
	g.Spec.SandboxKey.EgressPolicy = ""
	if err := cl.Update(ctx, &g); err != nil {
		t.Fatal(err)
	}
	created, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "llm-tpl"})
	if err != nil || sw.applied[created.SandboxID] != EgressLLMOnly {
		t.Fatalf("create = %v, applied = %v, want llm-only", err, sw.applied)
	}
}

// TestAdoptedSandboxTakesItsEgressPolicy checks that a replica that adopts a
// pending sandbox does not wait for it, asks it once at a time, marks it running
// only once it took the egress policy of its key, and ends one that cannot
// restrict its egress or does not answer in time. The replica that places a
// sandbox does not adopt it.
func TestAdoptedSandboxTakesItsEgressPolicy(t *testing.T) {
	ctx := context.Background()
	for name, tc := range map[string]struct {
		sw    *fakeSwitcher
		state string
	}{
		"answers late":  {&fakeSwitcher{err: ErrEgressUnavailable, failures: 2}, runtimev1alpha1.SandboxRunning},
		"unsupported":   {&fakeSwitcher{err: ErrEgressUnsupported}, runtimev1alpha1.SandboxEnded},
		"never answers": {&fakeSwitcher{err: ErrEgressUnavailable}, runtimev1alpha1.SandboxEnded},
	} {
		t.Run(name, func(t *testing.T) {
			own := &fakeSwitcher{}
			plane, runner, cl := egressPlane(t, own)
			runner.started, runner.hold = make(chan struct{}), make(chan struct{})
			key := issueKey(t, plane, KeyBody{EgressPolicy: EgressLLMOnly})
			done := make(chan error, 1)
			go func() {
				_, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "llm-tpl"})
				done <- err
			}()
			awaitStarted(t, runner.started, done)
			defer func() { close(runner.hold); <-done }()
			pending := keySandbox(t, cl)

			observed := &fakeRunner{observed: WorkloadRunning}
			other := New(Options{Grants: plane.grants, Runner: observed, Namespace: "agent-sandbox-system", Egress: tc.sw})
			other.egressWait, other.egressPoll = 100*time.Millisecond, time.Millisecond
			asked, release := make(chan struct{}), make(chan struct{})
			var first sync.Once
			tc.sw.onSet = func(string) { first.Do(func() { close(asked); <-release }) }

			if err := plane.PromotePending(ctx, key.ID, pending); err != nil || len(own.sets) != 0 {
				t.Fatalf("adoption by the placing replica = %v, switches %v", err, own.sets)
			}
			for range 2 {
				if err := other.PromotePending(ctx, key.ID, pending); err != nil {
					t.Fatal(err)
				}
			}
			<-asked
			if ref := keySandbox(t, cl); ref.State != runtimev1alpha1.SandboxPending || len(observed.adopted) != 1 {
				t.Fatalf("state = %q, adoptions = %d, want one pending adoption", ref.State, len(observed.adopted))
			}
			close(release)
			for other.confirmsEgress(pending.ID) {
				time.Sleep(time.Millisecond)
			}
			ref := keySandbox(t, cl)
			running := tc.state == runtimev1alpha1.SandboxRunning
			if ref.State != tc.state || (tc.sw.applied[ref.ID] == EgressLLMOnly) != running || slices.Contains(observed.deleted, ref.ID) == running {
				t.Fatalf("state = %q, applied = %v, deleted = %v, want %s", ref.State, tc.sw.applied, observed.deleted, tc.state)
			}
		})
	}
}

// TestSandboxKeyEgressPolicyWhoseRecordIsNotWritten checks that a create that
// cannot end its sandbox in the grant record deletes no Workload, since another
// replica may have marked the sandbox running.
func TestSandboxKeyEgressPolicyWhoseRecordIsNotWritten(t *testing.T) {
	ctx := context.Background()
	var failing atomic.Bool
	first, second, runner, cl := keyReplicas(t, nil, func(cl client.WithWatch) client.Client {
		return interceptor.NewClient(cl, interceptor.Funcs{
			SubResourceUpdate: func(ctx context.Context, c client.Client, sub string, obj client.Object, opts ...client.SubResourceUpdateOption) error {
				if failing.Load() {
					return errors.New("status update failed")
				}
				return c.SubResource(sub).Update(ctx, obj, opts...)
			},
		})
	})
	putEgressTemplate(t, cl)
	sw := &fakeSwitcher{err: ErrEgressUnsupported}
	second.egress = sw
	key := issueKey(t, first, KeyBody{EgressPolicy: EgressLLMOnly})
	for name, running := range map[string]bool{"pending": false, "running on another replica": true} {
		t.Run(name, func(t *testing.T) {
			var id string
			sw.onSet = func(sandboxID string) {
				id = sandboxID
				if running {
					if err := first.grants.MarkRunning(ctx, key.ID, id, grant.RunningUpdate{SandboxName: "pod-" + id}); err != nil {
						t.Error(err)
					}
				}
				failing.Store(true)
			}
			_, _, err := second.Create(ctx, key.Key, CreateBody{TemplateID: "llm-tpl"})
			failing.Store(false)
			if err == nil && !running || len(runner.deleted) != 0 {
				t.Fatalf("create = %v, deleted %v, want no Workload deleted", err, runner.deleted)
			}
			want := runtimev1alpha1.SandboxPending
			if running {
				want = runtimev1alpha1.SandboxRunning
			}
			ref, err := first.grants.Sandbox(ctx, key.ID, first.grants.OwnerRole(), id)
			if err != nil || ref.State != want {
				t.Fatalf("sandbox = %q, %v, want %s", ref.State, err, want)
			}
			if err := first.grants.EndSandbox(ctx, key.ID, id, "killed"); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// TestAdoptedSandboxPastItsPendingTimeout checks that an adopted sandbox whose
// pending timeout ends before or while its egress policy is confirmed is ended
// as pending_timeout and is not marked running, and that one another replica
// marked running is kept.
func TestAdoptedSandboxPastItsPendingTimeout(t *testing.T) {
	ctx := context.Background()
	for name, tc := range map[string]struct {
		sw      *fakeSwitcher
		left    time.Duration
		running bool
	}{
		"passed before the adoption": {sw: &fakeSwitcher{}, left: -time.Minute},
		"passes while it is asked":   {sw: &fakeSwitcher{err: ErrEgressUnavailable}, left: 50 * time.Millisecond},
		"running elsewhere":          {sw: &fakeSwitcher{}, left: -time.Minute, running: true},
	} {
		t.Run(name, func(t *testing.T) {
			plane, runner, cl := egressPlane(t, &fakeSwitcher{})
			runner.started, runner.hold = make(chan struct{}), make(chan struct{})
			key := issueKey(t, plane, KeyBody{EgressPolicy: EgressLLMOnly})
			done := make(chan error, 1)
			go func() {
				_, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "llm-tpl"})
				done <- err
			}()
			awaitStarted(t, runner.started, done)
			defer func() { close(runner.hold); <-done }()
			pending := keySandbox(t, cl)
			pending.PendingTimeoutSec = 60
			pending.StartedAt = metav1.NewTime(time.Now().Add(tc.left - time.Minute))
			if tc.running {
				if err := plane.grants.MarkRunning(ctx, key.ID, pending.ID, grant.RunningUpdate{SandboxName: "pod-" + pending.ID}); err != nil {
					t.Fatal(err)
				}
			}

			observed := &fakeRunner{observed: WorkloadRunning}
			other := New(Options{Grants: plane.grants, Runner: observed, Namespace: "agent-sandbox-system", Egress: tc.sw})
			other.egressWait, other.egressPoll = time.Minute, time.Millisecond
			if err := other.PromotePending(ctx, key.ID, pending); err != nil {
				t.Fatal(err)
			}
			for other.confirmsEgress(pending.ID) {
				time.Sleep(time.Millisecond)
			}
			ref := keySandbox(t, cl)
			if tc.running {
				if ref.State != runtimev1alpha1.SandboxRunning || len(observed.deleted) != 0 {
					t.Fatalf("state = %q, deleted = %v, want it running", ref.State, observed.deleted)
				}
				return
			}
			if ref.State != runtimev1alpha1.SandboxEnded || !strings.HasPrefix(ref.EndReason, "pending_timeout") || !slices.Contains(observed.deleted, ref.ID) {
				t.Fatalf("state = %q, reason %q, deleted = %v, want pending_timeout", ref.State, ref.EndReason, observed.deleted)
			}
		})
	}
}
