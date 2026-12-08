// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"sigs.k8s.io/agent-sandbox/pkg/e2b"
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
