// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8sruntime "k8s.io/apimachinery/pkg/runtime"
	ctrlfake "sigs.k8s.io/controller-runtime/pkg/client/fake"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

// TestWorkloadRecordsEgressModeWithRisingVersion checks each recorded mode
// takes the next version and a finished Workload records nothing.
func TestWorkloadRecordsEgressModeWithRisingVersion(t *testing.T) {
	ctx := context.Background()
	c := NewSafeWorkloadCreator(workloadStoreClient(
		e2bWorkload(e2bWorkloadID, "Running", e2bLabels()),
		e2bWorkload("sbx-finished1", "Succeeded", e2bLabels()),
	), nil)

	if mode, version, err := c.EgressPolicy(ctx, e2bWorkloadID); err != nil || mode != "" || version != 0 {
		t.Fatalf("initial mode=%q version=%d err=%v", mode, version, err)
	}
	for i, mode := range []string{e2b.EgressLLMOnly, e2b.EgressDefault} {
		version, err := c.SetEgressMode(ctx, e2bWorkloadID, mode)
		if err != nil || version != int64(i+1) {
			t.Fatalf("set %s: version=%d err=%v", mode, version, err)
		}
		gotMode, gotVersion, err := c.EgressPolicy(ctx, e2bWorkloadID)
		if err != nil || gotMode != mode || gotVersion != version {
			t.Fatalf("read after %s: mode=%q version=%d err=%v", mode, gotMode, gotVersion, err)
		}
	}
	if _, err := c.SetEgressMode(ctx, "sbx-finished1", e2b.EgressLLMOnly); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("finished workload: err=%v", err)
	}
}

// fakeEgressSwitcher records egress switches.
type fakeEgressSwitcher struct{ sets []string }

func (f *fakeEgressSwitcher) SwitchesTo(string) bool { return true }

func (f *fakeEgressSwitcher) QueryEgress(context.Context, string) (e2b.EgressState, error) {
	return e2b.EgressState{Policy: e2b.EgressLLMOnly, Version: 4, Supported: true}, nil
}

func (f *fakeEgressSwitcher) SetEgress(_ context.Context, id, mode string) (e2b.EgressState, error) {
	f.sets = append(f.sets, id+"="+mode)
	return e2b.EgressState{Policy: mode, Version: 5, Supported: true}, nil
}

// TestRuntimePolicyIsSetByOwnerOrSystemAdmin checks only the Workload owner
// and a system-admin switch egress, and the request must carry it alone.
func TestRuntimePolicyIsSetByOwnerOrSystemAdmin(t *testing.T) {
	s := newOwnerPolicyServer(t, true)
	sw := &fakeEgressSwitcher{}
	owners := map[string]string{"claw-1-sandbox-mine": "u-user", "claw-1-sandbox-other": "u-other"}
	s.WithEgress(sw, func(_ context.Context, name string) (string, string, string, error) {
		owner, ok := owners[name]
		if !ok {
			return "", "", "", store.ErrNotFound
		}
		return "cluster-a", "ws-a", owner, nil
	})
	patch := func(id, token, body string) int {
		return serveOwnerPolicy(s, http.MethodPatch, "/v1/sandbox/sessions/"+id+"/policy", token, body, nil).Code
	}
	for _, tc := range []struct {
		id, token, body string
		want            int
	}{
		{"claw-1-sandbox-mine", "user", `{"runtimePolicy":"llm-only"}`, http.StatusOK},
		{"claw-1-sandbox-other", "user", `{"runtimePolicy":"llm-only"}`, http.StatusForbidden},
		{"claw-1-sandbox-other", "admin", `{"runtimePolicy":"default"}`, http.StatusOK},
		{"claw-1-sandbox-mine", "user", `{"runtimePolicy":"open-all"}`, http.StatusBadRequest},
		{"claw-1-sandbox-mine", "user", `{"runtimePolicy":"llm-only","policyMode":"audit"}`, http.StatusBadRequest},
		{"claw-1-sandbox-none", "admin", `{"runtimePolicy":"llm-only"}`, http.StatusNotFound},
	} {
		if got := patch(tc.id, tc.token, tc.body); got != tc.want {
			t.Errorf("%s by %s %s: status=%d want %d", tc.id, tc.token, tc.body, got, tc.want)
		}
	}
	if strings.Join(sw.sets, ",") != "claw-1-sandbox-mine=llm-only,claw-1-sandbox-other=default" {
		t.Fatalf("sets=%v", sw.sets)
	}

	w := serveOwnerPolicy(s, http.MethodGet, "/v1/sandbox/sessions/claw-1-sandbox-mine/policy", "user", "", nil)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"runtimePolicy":"llm-only"`) {
		t.Fatalf("get=%d %s", w.Code, w.Body.String())
	}
	if w := serveOwnerPolicy(s, http.MethodGet, "/v1/sandbox/sessions/claw-1-sandbox-other/policy", "user", "", nil); w.Code != http.StatusForbidden {
		t.Fatalf("get other=%d %s", w.Code, w.Body.String())
	}
}

// TestPolicyRoutesHideASandboxOfASandboxKey checks that the policy routes
// answer 404 for a sandbox a sandbox key record holds to the account that
// owns it and to a read-only system-admin, read and switch alike, that a
// system-admin is served, and that the account keeps the policy of a sandbox
// of its own record.
func TestPolicyRoutesHideASandboxOfASandboxKey(t *testing.T) {
	const namespace = "agent-sandbox-system"
	s := newOwnerPolicyServer(t, true)
	sw := &fakeEgressSwitcher{}
	s.WithEgress(sw, func(context.Context, string) (string, string, string, error) {
		return "cluster-a", "ws-a", "u-user", nil
	})
	scheme := k8sruntime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	cl := ctrlfake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&runtimev1alpha1.SandboxGrant{}).Build()
	for name, key := range map[string]*runtimev1alpha1.GrantSandboxKey{"key-1": {}, "owner-1": nil} {
		g := &runtimev1alpha1.SandboxGrant{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: namespace},
			Spec:       runtimev1alpha1.SandboxGrantSpec{Owner: runtimev1alpha1.GrantOwner{UserID: "u-user"}, SandboxKey: key},
		}
		if err := cl.Create(context.Background(), g); err != nil {
			t.Fatal(err)
		}
		g.Status.Sandboxes = []runtimev1alpha1.GrantSandboxRef{{ID: "sbx-of-" + name, SessionID: "sbx-of-" + name, State: runtimev1alpha1.SandboxRunning}}
		if err := cl.Status().Update(context.Background(), g); err != nil {
			t.Fatal(err)
		}
	}
	s.WithGrants(grant.New(grant.Options{Client: cl, Namespace: namespace}))

	for _, tc := range []struct {
		id, token, method string
		want              int
	}{
		{"sbx-of-key-1", "user", http.MethodGet, http.StatusNotFound},
		{"sbx-of-key-1", "user", http.MethodPatch, http.StatusNotFound},
		{"sbx-of-key-1", "readonly", http.MethodGet, http.StatusNotFound},
		{"sbx-of-key-1", "admin", http.MethodGet, http.StatusOK},
		{"sbx-of-key-1", "admin", http.MethodPatch, http.StatusOK},
		{"sbx-of-owner-1", "user", http.MethodGet, http.StatusOK},
		{"sbx-of-owner-1", "user", http.MethodPatch, http.StatusOK},
	} {
		body := ""
		if tc.method == http.MethodPatch {
			body = `{"runtimePolicy":"default"}`
		}
		if w := serveOwnerPolicy(s, tc.method, "/v1/sandbox/sessions/"+tc.id+"/policy", tc.token, body, nil); w.Code != tc.want {
			t.Errorf("%s %s by %s: status=%d want %d: %s", tc.method, tc.id, tc.token, w.Code, tc.want, w.Body.String())
		}
	}
	if strings.Join(sw.sets, ",") != "sbx-of-key-1=default,sbx-of-owner-1=default" {
		t.Fatalf("sets=%v", sw.sets)
	}
}
